import { isDeepStrictEqual } from 'node:util';
import { CredentialDocumentStore } from '@myagentroam/server-core/credential-document-store';
import { NetworkProxyAccess } from './network-proxy-access.js';
import { planOrganizationTransfer, moveOrganizationAssets } from './organization-transfer.js';
import type { MiniAppAccessChanges } from '@myagentroam/server-core/mini-apps';
import {
  emitAuditAfterCommit,
  emitAudit,
  commitMysqlAudits,
  discardMysqlAudits
} from '@myagentroam/server-core/audit';

import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import { lockOrganizationReference, withOrganizationReference } from './organization-reference.js';
import { revokeOutOfScopeResourceGrants } from './resource-grant-scope.js';
import type { AuthorizationProvider, AuthorizationConnection } from '../product/product-policy.js';

export class OrganizationService {
  constructor(
    private readonly database: MysqlServerDatabase,
    private readonly authorization: AuthorizationProvider,
    private readonly now: () => number = Date.now,
    private readonly miniApps?: MiniAppAccessChanges
  ) {}

  async list(actorUserId: number): Promise<readonly object[]> {
    const ids = await this.authorization.managedOrganizationIds(actorUserId);
    if (ids.length === 0) throw new Error('RBAC_DENIED');
    const [rows] = await this.database.raw.query<RowDataPacket[]>(
      `SELECT id,name,parent_organization_id,created_at,updated_at
       FROM organizations WHERE id IN (?) ORDER BY id`,
      [ids]
    );
    return rows.map(publicOrganization);
  }

  async create(actorUserId: number, name: string, parentOrganizationId: number): Promise<object> {
    const id = await withOrganizationReference(
      this.database.raw,
      1,
      async (connection) => {
        await requirePermission(
          this.authorization,
          actorUserId,
          'ORG_MANAGE',
          parentOrganizationId,
          false,
          connection
        );
        const timestamp = this.now();
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO organizations (name,parent_organization_id,created_at,updated_at)
         SELECT ?,id,?,? FROM organizations WHERE id=?`,
          [name, timestamp, timestamp, parentOrganizationId]
        );
        if (result.affectedRows !== 1) throw new Error('ORGANIZATION_PARENT_NOT_FOUND');
        return result.insertId;
      },
      true
    );
    emitAudit(this.database, {
      eventType: 'organization.created',
      actorUserId,
      targetType: 'ORGANIZATION',
      targetId: String(id),
      targetName: name,
      organizationId: id,
      metadata: JSON.stringify({ parentOrganizationId })
    });
    return this.get(id);
  }

  async rename(actorUserId: number, organizationId: number, name: string): Promise<object> {
    await withOrganizationReference(
      this.database.raw,
      1,
      async (connection) => {
        await requirePermission(
          this.authorization,
          actorUserId,
          'ORG_MANAGE',
          organizationId,
          false,
          connection
        );
        const [before] = await connection.execute<RowDataPacket[]>(
          'SELECT name FROM organizations WHERE id=?',
          [organizationId]
        );
        const [result] = await connection.execute<ResultSetHeader>(
          'UPDATE organizations SET name=?,updated_at=? WHERE id=?',
          [name, this.now(), organizationId]
        );
        if (result.affectedRows !== 1) throw new Error('ORGANIZATION_NOT_FOUND');
        emitAuditAfterCommit(this.database, connection, {
          eventType: 'organization.renamed',
          actorUserId,
          targetType: 'ORGANIZATION',
          targetId: String(organizationId),
          targetName: name,
          organizationId,
          metadata: JSON.stringify({ before: { name: before[0]?.['name'] }, after: { name } })
        });
      },
      true
    );
    return this.get(organizationId);
  }

  async move(
    actorUserId: number,
    organizationId: number,
    parentOrganizationId: number
  ): Promise<object> {
    if (organizationId === 1) throw new Error('ROOT_ORGANIZATION_PROTECTED');
    await requirePermission(this.authorization, actorUserId, 'ORG_MANAGE', organizationId, true);
    await requirePermission(this.authorization, actorUserId, 'ORG_MANAGE', parentOrganizationId);
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      await lockOrganizationReference(connection, 1, true);
      await requirePermission(
        this.authorization,
        actorUserId,
        'ORG_MANAGE',
        organizationId,
        true,
        connection
      );
      await requirePermission(
        this.authorization,
        actorUserId,
        'ORG_MANAGE',
        parentOrganizationId,
        false,
        connection
      );
      const [before] = await connection.execute<RowDataPacket[]>(
        'SELECT name,parent_organization_id FROM organizations WHERE id=?',
        [organizationId]
      );
      const [cycleRows] = await connection.execute<RowDataPacket[]>(
        `WITH RECURSIVE subtree AS (
          SELECT id FROM organizations WHERE id=?
          UNION ALL SELECT child.id FROM organizations child
          JOIN subtree parent ON child.parent_organization_id=parent.id
        ) SELECT id FROM subtree WHERE id=?`,
        [organizationId, parentOrganizationId]
      );
      if (cycleRows.length > 0) throw new Error('ORGANIZATION_CYCLE');
      const reconcile = await this.miniApps?.(connection, {});
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE organizations SET parent_organization_id=?,updated_at=?
         WHERE id=? AND parent_organization_id IS NOT NULL`,
        [parentOrganizationId, this.now(), organizationId]
      );
      if (result.affectedRows !== 1) throw new Error('ORGANIZATION_NOT_FOUND');
      emitAuditAfterCommit(this.database, connection, {
        eventType: 'organization.moved',
        actorUserId,
        targetType: 'ORGANIZATION',
        targetId: String(organizationId),
        targetName: String(before[0]?.['name'] ?? organizationId),
        organizationId,
        metadata: JSON.stringify({
          before: { parentOrganizationId: before[0]?.['parent_organization_id'] },
          after: { parentOrganizationId }
        })
      });
      await validateAllWorkspacePlacements(connection);
      await revokeOutOfScopeResourceGrants(connection);
      const notify = await reconcile?.();
      await connection.commit();
      commitMysqlAudits(connection);
      notify?.();
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    return this.get(organizationId);
  }

  async deletionSummary(actorUserId: number, organizationId: number) {
    return this.transfer(actorUserId, organizationId, { preview: true });
  }

  async remove(actorUserId: number, organizationId: number, confirmation?: unknown): Promise<void> {
    await this.transfer(actorUserId, organizationId, { preview: false, confirmation });
  }

  private async transfer(
    actorUserId: number,
    organizationId: number,
    operation: { preview: true } | { preview: false; confirmation: unknown }
  ) {
    if (organizationId === 1) throw new Error('ROOT_ORGANIZATION_PROTECTED');
    const connection = await this.database.raw.getConnection();
    let notify: (() => void) | undefined;
    try {
      await connection.beginTransaction();
      await lockOrganizationReference(connection, 1, true);
      await requirePermission(
        this.authorization,
        actorUserId,
        'ORG_MANAGE',
        organizationId,
        true,
        connection
      );
      // Acquire the parent lock before any snapshot reads of its dependants.
      await connection.execute('SELECT id FROM organizations WHERE id=? FOR UPDATE', [
        organizationId
      ]);
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT name,parent_organization_id,
          (SELECT COUNT(*) FROM organizations WHERE parent_organization_id=?) AS child_count,
          (SELECT COUNT(*) FROM users WHERE organization_id=?) AS member_count,
          (SELECT COUNT(*) FROM oauth_providers WHERE default_organization_id=?) AS provider_count
         FROM organizations WHERE id=? FOR UPDATE`,
        [organizationId, organizationId, organizationId, organizationId]
      );
      const organization = rows[0];
      if (organization === undefined) throw new Error('ORGANIZATION_NOT_FOUND');
      const parentId = Number(organization['parent_organization_id']);
      const now = this.now();
      const [apps] = await connection.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS app_count FROM mini_apps WHERE organization_id=? AND deleted_at IS NULL FOR UPDATE',
        [organizationId]
      );
      const [tokens] = await connection.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS token_count,MAX(expires_at) AS latest_expiry FROM node_registration_tokens WHERE owner_organization_id=? AND used_at IS NULL AND expires_at>? FOR UPDATE',
        [organizationId, now]
      );
      const blockers = {
        children: Number(organization['child_count']),
        members: Number(organization['member_count']),
        providers: Number(organization['provider_count']),
        apps: Number(apps[0]?.['app_count'] ?? 0),
        tokens: Number(tokens[0]?.['token_count'] ?? 0),
        latestExpiry: Number(tokens[0]?.['latest_expiry'] ?? 0)
      };
      if (
        blockers.children ||
        blockers.members ||
        blockers.providers ||
        blockers.apps ||
        blockers.tokens
      ) {
        if (!operation.preview) throw new Error('ORGANIZATION_NOT_EMPTY');
        await connection.rollback();
        return { organizationId, name: String(organization['name']), blockers };
      }
      const [parents] = await connection.execute<RowDataPacket[]>(
        'SELECT name FROM organizations WHERE id=? FOR UPDATE',
        [parentId]
      );
      if (!parents[0]) throw new Error('ORGANIZATION_PARENT_NOT_FOUND');
      // Membership reconciliation locks users before transfer locks the credential document.
      const reconcile = operation.preview ? undefined : await this.miniApps?.(connection, {});
      const store = new CredentialDocumentStore(this.database.raw, this.now);
      const document = operation.preview
        ? await store.readWithConnection(connection)
        : await store.lockForUpdate(connection);
      const { counts, sensitive, templates, credentials } = await planOrganizationTransfer(
        connection,
        organizationId,
        parentId,
        document,
        new NetworkProxyAccess(this.database, this.authorization),
        !operation.preview
      );
      const canInspect =
        templates.length > 0 &&
        (await this.authorization.actorContext(actorUserId, connection))?.role === 'ADMIN';
      const summary = {
        organizationId,
        name: String(organization['name']),
        parentId,
        parentName: String(parents[0]['name']),
        counts,
        sensitive,
        templates: canInspect ? templates : []
      };
      if (operation.preview) {
        await connection.rollback();
        return summary;
      }
      if (!isDeepStrictEqual(operation.confirmation, summary))
        throw new Error('ORGANIZATION_TRANSFER_CHANGED');

      await moveOrganizationAssets(connection, organizationId, parentId, now);
      for (const credential of credentials) {
        credential.ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: parentId };
        credential.revision++;
        credential.updatedAt = now;
      }
      if (credentials.length) await store.writeLocked(connection, document);
      await revokeOutOfScopeResourceGrants(connection);
      const publish = await reconcile?.();
      emitAuditAfterCommit(this.database, connection, {
        eventType: 'organization.deleted',
        actorUserId,
        targetType: 'ORGANIZATION',
        targetId: String(organizationId),
        targetName: String(rows[0]?.['name'] ?? organizationId),
        organizationId,
        metadata: JSON.stringify({ parentOrganizationId: parentId, counts })
      });
      await connection.execute('DELETE FROM organizations WHERE id=?', [organizationId]);
      await connection.commit();
      commitMysqlAudits(connection);
      notify = publish;
      return summary;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
        throw new Error('ORGANIZATION_TRANSFER_CONFLICT');
      throw error;
    } finally {
      connection.release();
      // Notifications are projections. Never roll back or retry an already committed transfer.
      try {
        notify?.();
      } catch {
        console.warn('Organization transfer committed; Mini App notification failed');
      }
    }
  }

  private async get(organizationId: number): Promise<object> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT id,name,parent_organization_id,created_at,updated_at
       FROM organizations WHERE id=?`,
      [organizationId]
    );
    if (rows[0] === undefined) throw new Error('ORGANIZATION_NOT_FOUND');
    return publicOrganization(rows[0]);
  }
}

async function validateAllWorkspacePlacements(
  connection: Pick<PoolConnection, 'execute'>
): Promise<void> {
  const [organizationRows] = await connection.execute<RowDataPacket[]>(
    'SELECT id,parent_organization_id FROM organizations'
  );
  const parents = new Map<number, number | null>(
    organizationRows.map((row) => [
      Number(row['id']),
      row['parent_organization_id'] === null ? null : Number(row['parent_organization_id'])
    ])
  );
  const [workspaceRows] = await connection.execute<RowDataPacket[]>(
    `SELECT workspace.owner_organization_id AS workspace_organization_id,
            node.owner_organization_id AS node_organization_id
     FROM workspaces workspace JOIN nodes node ON node.id=workspace.node_id
     WHERE workspace.owner_type='ORGANIZATION' AND node.owner_type='ORGANIZATION'`
  );
  for (const row of workspaceRows) {
    const workspaceOrganizationId = Number(row['workspace_organization_id']);
    const nodeOrganizationId = Number(row['node_organization_id']);
    let current: number | null | undefined = workspaceOrganizationId;
    while (current !== null && current !== undefined && current !== nodeOrganizationId)
      current = parents.get(current);
    if (current !== nodeOrganizationId)
      throw new Error('ORGANIZATION_MOVE_RESOURCE_PLACEMENT_INVALID');
  }
}

async function requirePermission(
  authorization: AuthorizationProvider,
  actorUserId: number,
  permissionId: string,
  organizationId: number,
  strictDescendant = false,
  connection?: AuthorizationConnection
): Promise<void> {
  const result = await authorization.authorize(
    actorUserId,
    permissionId,
    {
      ownerType: 'ORGANIZATION',
      organizationId,
      strictDescendant
    },
    connection
  );
  if (!result.allowed) throw new Error(result.reason ?? 'RBAC_DENIED');
}

function publicOrganization(row: RowDataPacket): object {
  return {
    id: Number(row['id']),
    name: String(row['name']),
    parentOrganizationId:
      row['parent_organization_id'] === null ? null : Number(row['parent_organization_id']),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at'])
  };
}
