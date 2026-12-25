import { retireConversationTemplates } from './conversation-template-deletion.js';
import type { AuditEvent } from './audit.js';
import {
  emitAuditAfterCommit,
  commitMysqlAudits,
  discardMysqlAudits,
  resourceAuditEvent
} from './audit.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type { ResourceOwnership } from '@myagentroam/protocol';
import type { StoredNode } from './node-identity.js';
import type {
  NodeUpgradeAttemptRecord,
  NodeUpgradeHistoryPage,
  StoredNodeUpgrade
} from './node-upgrade-progress.js';
import { lockMysqlUsers, withMysqlTransaction } from './mysql-reference-store.js';
import { removeResourceAutomations } from './automation-store.js';
export interface NodeIdentityAuditEvent extends AuditEvent {
  readonly eventType:
    | 'node_registration_token_created'
    | 'node_registered'
    | 'node_display_name_updated'
    | 'node_display_name_cleared'
    | 'node_revoked'
    | 'node_deleted'
    | 'node_idle_upgrade_updated';
  readonly actorUserId?: number;
  readonly nodeId?: string;
}
export interface MysqlNodeIdentityOptions {
  readonly now?: () => number;
  readonly lockOwnership: (
    connection: PoolConnection,
    ownership: ResourceOwnership
  ) => Promise<void>;
  readonly audit: (connection: PoolConnection, event: NodeIdentityAuditEvent) => Promise<void>;
  readonly cleanupNodeResources?: (connection: PoolConnection, nodeId: string) => Promise<void>;
}
export class MysqlNodeIdentityStorage {
  private readonly now: () => number;
  constructor(
    private readonly raw: Pool,
    private readonly options: MysqlNodeIdentityOptions
  ) {
    this.now = options.now ?? Date.now;
  }
  private recordAudit(connection: PoolConnection, event: NodeIdentityAuditEvent): void {
    emitAuditAfterCommit({ audit: () => this.options.audit(connection, event) }, connection, event);
  }

  async createNodeRegistrationToken(
    userId: number,
    ttlMs = 10 * 60 * 1000,
    ownership: ResourceOwnership = { ownerType: 'PERSONAL', ownerUserId: userId },
    displayName: string | null = null,
    transaction?: PoolConnection
  ): Promise<{ token: string; expiresAt: number }> {
    const token = randomToken();
    const timestamp = this.now();
    const expiresAt = timestamp + ttlMs;
    const connection = transaction ?? (await this.raw.getConnection());
    try {
      if (transaction === undefined) await connection.beginTransaction();
      await this.options.lockOwnership(connection, ownership);
      const owners = [
        ...new Set([userId, ...(ownership.ownerType === 'PERSONAL' ? [ownership.ownerUserId] : [])])
      ];
      const [active] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM users WHERE id IN (${owners.map(() => '?').join(',')}) AND enabled=1 AND access_invalid_before<? ORDER BY id FOR SHARE`,
        [...owners, timestamp]
      );
      if (active.length !== owners.length) throw new Error('USER_NOT_FOUND');
      await connection.execute(
        `INSERT INTO node_registration_tokens
         (token_hash,created_by_user_id,owner_type,owner_user_id,owner_organization_id,display_name,created_at,expires_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [
          sha256(token),
          userId,
          ownership.ownerType,
          ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null,
          ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null,
          displayName,
          timestamp,
          expiresAt
        ]
      );
      this.recordAudit(connection, {
        eventType: 'node_registration_token_created',
        actorUserId: userId,
        ...(displayName === null ? {} : { targetName: displayName }),
        ...(ownership.ownerType === 'ORGANIZATION'
          ? { organizationId: ownership.ownerOrganizationId }
          : {}),
        metadata: JSON.stringify({ ownerType: ownership.ownerType })
      });
      if (transaction === undefined) {
        await connection.commit();
        commitMysqlAudits(connection);
      }
    } catch (error) {
      if (transaction === undefined) {
        discardMysqlAudits(connection);
        await connection.rollback();
      }
      throw error;
    } finally {
      if (transaction === undefined) connection.release();
    }
    return { token, expiresAt };
  }

  /** Recover only an unused personal token; never infer a lost registration result. */
  async recoverPersonalNodeRegistrationToken(
    token: string,
    userId: number,
    ttlMs: number
  ): Promise<{ token: string; expiresAt: number } | undefined> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT t.expires_at,t.display_name FROM users u STRAIGHT_JOIN node_registration_tokens t ON u.id=t.owner_user_id
         WHERE u.enabled=1 AND token_hash=? AND used_at IS NULL AND created_by_user_id=?
         AND owner_type='PERSONAL' AND owner_user_id=? AND owner_organization_id IS NULL FOR UPDATE`,
        [sha256(token), userId, userId]
      );
      const row = rows[0];
      if (!row) {
        await connection.rollback();
        return undefined;
      }
      const expiresAt = Number(row['expires_at']);
      const result =
        expiresAt > this.now()
          ? { token, expiresAt }
          : await this.createNodeRegistrationToken(
              userId,
              ttlMs,
              { ownerType: 'PERSONAL', ownerUserId: userId },
              row['display_name'] == null ? null : String(row['display_name']),
              connection
            );
      // Keep the expired, unusable row so a failed local file write can retry safely.
      await connection.commit();
      commitMysqlAudits(connection);
      return result;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async registerNode(
    token: string,
    input: { readonly metadata: string },
    registeredAddress = 'unknown'
  ): Promise<{ nodeId: string; credential: string } | undefined> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const timestamp = this.now();
      const [tokenRows] = await connection.execute<RowDataPacket[]>(
        `SELECT created_by_user_id,owner_type,owner_user_id,owner_organization_id,display_name
         FROM node_registration_tokens
         WHERE token_hash=? AND used_at IS NULL AND expires_at>?`,
        [sha256(token), timestamp]
      );
      const tokenRow = tokenRows[0];
      if (!tokenRow) {
        discardMysqlAudits(connection);
        await connection.rollback();
        return undefined;
      }
      await this.options.lockOwnership(
        connection,
        tokenRow['owner_type'] === 'ORGANIZATION'
          ? {
              ownerType: 'ORGANIZATION',
              ownerOrganizationId: Number(tokenRow['owner_organization_id'])
            }
          : { ownerType: 'PERSONAL', ownerUserId: Number(tokenRow['owner_user_id']) }
      );
      const nodeId = randomUUID();
      await lockMysqlUsers(connection, [
        Number(tokenRow['created_by_user_id']),
        tokenRow['owner_type'] === 'PERSONAL' ? Number(tokenRow['owner_user_id']) : null
      ]);
      // Recheck the single-use row only after taking ownership and user locks, matching suspension.
      const [unused] = await connection.execute<RowDataPacket[]>(
        'SELECT token_hash FROM node_registration_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>? FOR UPDATE',
        [sha256(token), this.now()]
      );
      if (!unused.length) {
        await connection.rollback();
        return undefined;
      }
      const credential = randomToken();
      await connection.execute(
        `INSERT INTO nodes
         (id,registered_by_user_id,owner_type,owner_user_id,owner_organization_id,
          display_name,registered_address,metadata,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [
          nodeId,
          Number(tokenRow['created_by_user_id']),
          tokenRow['owner_type'],
          tokenRow['owner_user_id'],
          tokenRow['owner_organization_id'],
          tokenRow['display_name'],
          registeredAddress,
          input.metadata,
          timestamp,
          timestamp
        ]
      );
      await connection.execute(
        'INSERT INTO node_credentials (node_id,credential_hash,created_at) VALUES (?,?,?)',
        [nodeId, sha256(credential), timestamp]
      );
      await connection.execute('UPDATE node_registration_tokens SET used_at=? WHERE token_hash=?', [
        timestamp,
        sha256(token)
      ]);
      this.recordAudit(connection, {
        eventType: 'node_registered',
        actorUserId: Number(tokenRow['created_by_user_id']),
        targetName: String(tokenRow['display_name'] ?? nodeId),
        ...(tokenRow['owner_organization_id'] == null
          ? {}
          : { organizationId: Number(tokenRow['owner_organization_id']) }),
        metadata: JSON.stringify({ ownerType: tokenRow['owner_type'] }),
        nodeId
      });
      await connection.commit();
      commitMysqlAudits(connection);
      return { nodeId, credential };
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async authenticateNode(nodeId: string, credential: string): Promise<StoredNode | undefined> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      `SELECT n.*,c.credential_hash,c.revoked_at FROM nodes n
       JOIN node_credentials c ON c.node_id=n.id WHERE n.id=?`,
      [nodeId]
    );
    const row = rows[0];
    if (
      !row ||
      row['revoked_at'] !== null ||
      Boolean(row['disabled']) ||
      row['credential_hash'] !== sha256(credential)
    )
      return undefined;
    return mysqlStoredNode(row);
  }

  async updateNodeUpgrade<T>(
    nodeId: string,
    update: (
      current: StoredNodeUpgrade | null,
      latestTargetAttempt?: NodeUpgradeAttemptRecord
    ) => {
      readonly next: StoredNodeUpgrade | null;
      readonly result: T;
      readonly history?: NodeUpgradeAttemptRecord;
    },
    options?: { readonly autoPauseTarget?: string }
  ): Promise<T> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT disabled,upgrade_snapshot FROM nodes WHERE id=? FOR UPDATE',
        [nodeId]
      );
      const row = rows[0];
      if (!row || Boolean(row['disabled'])) throw new Error('NODE_NOT_FOUND');
      const rawSnapshot: unknown = row['upgrade_snapshot'];
      const current =
        rawSnapshot === null
          ? null
          : ((typeof rawSnapshot === 'string'
              ? JSON.parse(rawSnapshot)
              : rawSnapshot) as StoredNodeUpgrade);
      // History writes share this nodes-row lock, so reading the latest attempt of the
      // pause target inside the transaction is linearizable with the reservation.
      let latestTargetAttempt: NodeUpgradeAttemptRecord | undefined;
      if (options?.autoPauseTarget !== undefined) {
        const [attemptRows] = await connection.execute<RowDataPacket[]>(
          `SELECT * FROM node_upgrade_attempts WHERE node_id=? AND target_version=?
           ORDER BY created_at DESC,attempt_id DESC LIMIT 1`,
          [nodeId, options.autoPauseTarget]
        );
        if (attemptRows[0]) latestTargetAttempt = mysqlUpgradeAttempt(attemptRows[0]);
      }
      const { next, result, history } = update(current, latestTargetAttempt);
      if (next !== current) {
        await connection.execute('UPDATE nodes SET upgrade_snapshot=? WHERE id=?', [
          next === null ? null : JSON.stringify(next),
          nodeId
        ]);
      }
      if (history !== undefined) {
        await connection.execute(
          `INSERT INTO node_upgrade_attempts
             (attempt_id,node_id,origin,source_version,target_version,state,created_at,updated_at,completed_at,failure)
             VALUES (?,?,?,?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE state=VALUES(state),updated_at=VALUES(updated_at),
               completed_at=VALUES(completed_at),failure=VALUES(failure)`,
          [
            history.attemptId,
            history.nodeId,
            history.origin,
            history.sourceVersion,
            history.targetVersion,
            history.state,
            history.createdAt,
            history.updatedAt,
            history.completedAt ?? null,
            history.failure === undefined ? null : JSON.stringify(history.failure)
          ]
        );
      }
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async listNodeUpgradeAttempts(
    nodeId: string,
    page: NodeUpgradeHistoryPage
  ): Promise<{ attempts: readonly NodeUpgradeAttemptRecord[]; total: number }> {
    const predicate =
      page.targetVersion === undefined ? 'node_id=?' : 'node_id=? AND target_version=?';
    const params = page.targetVersion === undefined ? [nodeId] : [nodeId, page.targetVersion];
    const [counts] = await this.raw.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM node_upgrade_attempts WHERE ${predicate}`,
      params
    );
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      `SELECT * FROM node_upgrade_attempts WHERE ${predicate}
       ORDER BY created_at DESC,attempt_id DESC LIMIT ? OFFSET ?`,
      [...params, String(page.limit), String(page.offset)]
    );
    return {
      total: Number(counts[0]?.['total'] ?? 0),
      attempts: rows.map(mysqlUpgradeAttempt)
    };
  }

  async updateNodeIdleUpgradeEnabled(
    nodeId: string,
    enabled: boolean,
    actorUserId: number
  ): Promise<boolean> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT id,display_name,owner_type,owner_organization_id,idle_upgrade_enabled FROM nodes WHERE id=? FOR UPDATE',
        [nodeId]
      );
      const before = rows[0];
      if (!before) {
        await connection.rollback();
        return false;
      }
      await connection.execute('UPDATE nodes SET idle_upgrade_enabled=?,updated_at=? WHERE id=?', [
        enabled ? 1 : 0,
        this.now(),
        nodeId
      ]);
      this.recordAudit(connection, {
        eventType: 'node_idle_upgrade_updated',
        actorUserId,
        nodeId,
        targetName: String(before['display_name'] ?? nodeId),
        ...(before['owner_organization_id'] == null
          ? {}
          : { organizationId: Number(before['owner_organization_id']) }),
        metadata: JSON.stringify({
          ownerType: before['owner_type'],
          enabled,
          previousEnabled: Boolean(before['idle_upgrade_enabled'])
        })
      });
      await connection.commit();
      commitMysqlAudits(connection);
      return true;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async updateNodeHeartbeat(
    nodeId: string,
    capabilities?: { readonly metadata: string }
  ): Promise<void> {
    await this.raw.execute(
      `UPDATE nodes SET last_heartbeat_at=?,metadata=COALESCE(?,metadata),updated_at=?
       WHERE id=?`,
      [this.now(), capabilities?.metadata ?? null, this.now(), nodeId]
    );
  }

  async listNodes(): Promise<readonly StoredNode[]> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT * FROM nodes ORDER BY created_at,id'
    );
    return rows.map((row) => ({ ...mysqlStoredNode(row), ownerType: row['owner_type'] }));
  }

  /** Narrow per-ID registry read for policy evaluation; no lock, no list scan. */
  async getNode(nodeId: string): Promise<StoredNode | undefined> {
    const [rows] = await this.raw.execute<RowDataPacket[]>('SELECT * FROM nodes WHERE id=?', [
      nodeId
    ]);
    return rows[0] === undefined ? undefined : mysqlStoredNode(rows[0]);
  }

  async listNodesForUser(userId: number): Promise<readonly StoredNode[]> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      "SELECT * FROM nodes WHERE owner_type='PERSONAL' AND owner_user_id=? ORDER BY created_at,id",
      [userId]
    );
    return rows.map(mysqlStoredNode);
  }

  async updateNodeDisplayName(
    nodeId: string,
    displayName: string | null,
    actorUserId?: number
  ): Promise<StoredNode | undefined> {
    return withMysqlTransaction(this.raw, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT * FROM nodes WHERE id=? FOR UPDATE',
        [nodeId]
      );
      const before = rows[0];
      if (!before) return undefined;
      return this.renameLockedNode(connection, before, displayName, actorUserId);
    });
  }

  /** The caller owns the transaction and holds the complete Node row FOR UPDATE. */
  async renameLockedNode(
    connection: PoolConnection,
    before: RowDataPacket,
    value: string | null,
    actorUserId?: number
  ): Promise<StoredNode> {
    const nodeId = String(before['id']);
    const [result] = await connection.execute<ResultSetHeader>(
      'UPDATE nodes SET display_name=?,updated_at=? WHERE id=?',
      [value, this.now(), nodeId]
    );
    if (result.affectedRows !== 1) throw new Error('NODE_NOT_FOUND');
    this.recordAudit(
      connection,
      resourceAuditEvent(
        {
          eventType: value === null ? 'node_display_name_cleared' : 'node_display_name_updated',
          nodeId,
          targetType: 'NODE',
          targetId: nodeId,
          targetName: String(before['display_name'] ?? nodeId),
          ...(actorUserId === undefined ? {} : { actorUserId })
        },
        before,
        { before: { name: before['display_name'] }, after: { name: value } }
      )
    );
    return mysqlStoredNode({ ...before, display_name: value } as RowDataPacket);
  }

  async revokeNode(nodeId: string, actorUserId?: number): Promise<boolean> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT id,display_name,owner_type,owner_organization_id FROM nodes WHERE id=? FOR UPDATE',
        [nodeId]
      );
      const before = rows[0];
      if (!before) {
        await connection.rollback();
        return false;
      }
      const [result] = await connection.execute<ResultSetHeader>(
        'UPDATE nodes SET disabled=TRUE,updated_at=? WHERE id=?',
        [this.now(), nodeId]
      );
      await connection.execute(
        'UPDATE node_credentials SET revoked_at=? WHERE node_id=? AND revoked_at IS NULL',
        [this.now(), nodeId]
      );
      if (result.affectedRows === 1)
        this.recordAudit(
          connection,
          resourceAuditEvent(
            {
              eventType: 'node_revoked',
              nodeId,
              targetType: 'NODE',
              targetId: nodeId,
              targetName: String(before['display_name'] ?? nodeId),
              ...(actorUserId === undefined ? {} : { actorUserId })
            },
            before
          )
        );
      await connection.commit();
      commitMysqlAudits(connection);
      return result.affectedRows === 1;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async deleteNode(nodeId: string, actorUserId?: number): Promise<boolean> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const deleted = await this.deleteNodeWithConnection(connection, nodeId, actorUserId);
      await connection.commit();
      commitMysqlAudits(connection);
      return deleted;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /** Called inside the caller's transaction, including account deletion. */
  async deleteNodeWithConnection(
    connection: PoolConnection,
    nodeId: string,
    actorUserId?: number
  ): Promise<boolean> {
    const [nodeRows] = await connection.execute<RowDataPacket[]>(
      'SELECT id,display_name,owner_type,owner_organization_id FROM nodes WHERE id=? FOR UPDATE',
      [nodeId]
    );
    if (nodeRows.length === 0) {
      return false;
    }
    await connection.execute('SELECT workspace_id FROM workspaces WHERE node_id=? FOR UPDATE', [
      nodeId
    ]);
    await retireConversationTemplates(connection, { nodeId }, this.now());
    await this.options.cleanupNodeResources?.(connection, nodeId);
    await connection.execute(
      `INSERT INTO workspace_tombstones (workspace_id,deleted_at)
         SELECT workspace_id,? FROM workspaces WHERE node_id=?
         ON DUPLICATE KEY UPDATE deleted_at=VALUES(deleted_at)`,
      [this.now(), nodeId]
    );
    this.recordAudit(connection, {
      eventType: 'node_deleted',
      nodeId,
      targetName: String(nodeRows[0]?.['display_name'] ?? nodeId),
      ...(nodeRows[0]?.['owner_organization_id'] == null
        ? {}
        : { organizationId: Number(nodeRows[0]['owner_organization_id']) }),
      metadata: JSON.stringify({ ownerType: nodeRows[0]?.['owner_type'] }),
      ...(actorUserId === undefined ? {} : { actorUserId })
    });
    await connection.execute(
      `DELETE secret FROM environment_secrets secret
        LEFT JOIN workspaces workspace ON workspace.workspace_id=secret.workspace_id
        WHERE secret.node_id=? OR workspace.node_id=?`,
      [nodeId, nodeId]
    );
    await connection.execute('DELETE FROM temporary_secrets WHERE node_id=?', [nodeId]);
    await connection.execute('DELETE FROM session_shares WHERE node_id=?', [nodeId]);
    await removeResourceAutomations(connection, { nodeId });
    await connection.execute('DELETE FROM node_upgrade_attempts WHERE node_id=?', [nodeId]);
    await connection.execute('DELETE FROM connector_workspace_overrides WHERE node_id=?', [nodeId]);
    await connection.execute('DELETE FROM connector_node_overrides WHERE node_id=?', [nodeId]);
    await connection.execute('DELETE FROM workspaces WHERE node_id=?', [nodeId]);
    await connection.execute('DELETE FROM node_credentials WHERE node_id=?', [nodeId]);
    const [result] = await connection.execute<ResultSetHeader>('DELETE FROM nodes WHERE id=?', [
      nodeId
    ]);
    return result.affectedRows === 1;
  }
}
function randomToken(): string {
  return randomBytes(32).toString('base64url');
}
function mysqlUpgradeAttempt(row: RowDataPacket): NodeUpgradeAttemptRecord {
  const rawFailure: unknown = row['failure'];
  const failure =
    rawFailure == null
      ? undefined
      : ((typeof rawFailure === 'string'
          ? JSON.parse(rawFailure)
          : rawFailure) as NodeUpgradeAttemptRecord['failure']);
  return {
    attemptId: String(row['attempt_id']),
    nodeId: String(row['node_id']),
    origin: row['origin'] === 'AUTO' ? 'AUTO' : 'MANUAL',
    sourceVersion: String(row['source_version']),
    targetVersion: String(row['target_version']),
    state: String(row['state']) as NodeUpgradeAttemptRecord['state'],
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    ...(row['completed_at'] == null ? {} : { completedAt: Number(row['completed_at']) }),
    ...(failure === undefined ? {} : { failure })
  };
}
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}
export function mysqlStoredNode(row: RowDataPacket): StoredNode {
  return {
    id: String(row['id']),
    ownerUserId: Number(row['owner_user_id'] ?? row['registered_by_user_id']),
    displayName: row['display_name'] === null ? null : String(row['display_name']),
    registeredAddress: String(row['registered_address']),
    metadata:
      typeof row['metadata'] === 'string' ? row['metadata'] : JSON.stringify(row['metadata']),
    disabled: Boolean(row['disabled']),
    lastHeartbeatAt: row['last_heartbeat_at'] === null ? null : Number(row['last_heartbeat_at']),
    idleUpgradeEnabled:
      row['idle_upgrade_enabled'] === undefined ? true : Boolean(row['idle_upgrade_enabled'])
  };
}
