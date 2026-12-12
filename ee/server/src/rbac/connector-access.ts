import type { ConnectorTarget } from '@myagentroam/protocol';
import type { ConnectorAccessPolicy } from '@myagentroam/server-core/connector-configuration-service';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { CodexCredentialService } from '../service/codex-credential-service.js';
import type { ResourceAccessService } from './resource-access-service.js';
import { ResourceOwnershipStore } from './resource-ownership-store.js';

/** EE supplies resource and target policies; Core owns configuration, inheritance and binding revisions. */
export function connectorAccess(
  database: MysqlServerDatabase,
  resources: ResourceAccessService,
  credentials: CodexCredentialService
): ConnectorAccessPolicy {
  const ownership = new ResourceOwnershipStore(database);
  async function personalTarget(
    userId: number,
    target: ConnectorTarget,
    connection?: PoolConnection
  ) {
    const node = await ownership.node(target.nodeId, true, connection, !!connection);
    if (node?.ownerType !== 'PERSONAL' || node.ownerUserId !== userId) return false;
    if (!target.workspaceId) return true;
    const workspace = await ownership.workspace(
      target.nodeId,
      target.workspaceId,
      connection,
      !!connection
    );
    return workspace?.ownerType === 'PERSONAL' && workspace.ownerUserId === userId;
  }
  return {
    async organizationAncestors(ids) {
      const result = new Map<number, Set<number>>();
      if (!ids.length) return result;
      const [rows] = await database.raw.execute<RowDataPacket[]>(
        `WITH RECURSIVE lineage AS (
           SELECT id AS owner_id, parent_organization_id AS ancestor_id
           FROM organizations WHERE id IN (${ids.map(() => '?').join(',')})
           UNION ALL
           SELECT child.owner_id, parent.parent_organization_id
           FROM lineage child JOIN organizations parent ON parent.id=child.ancestor_id
         ) SELECT owner_id, ancestor_id FROM lineage WHERE ancestor_id IS NOT NULL`,
        [...ids]
      );
      for (const row of rows) {
        const id = Number(row['owner_id']);
        const ancestors = result.get(id) ?? new Set<number>();
        ancestors.add(Number(row['ancestor_id']));
        result.set(id, ancestors);
      }
      return result;
    },
    canManageInstance: (actor, id, owner) => resources.canManageConnector(actor, id, owner),
    canUseInstance: (actor, id, owner) => resources.canUseConnector(actor, id, owner),
    assertOwnershipSelection: (actor, owner) => resources.assertOwnershipSelection(actor, owner),
    lockOwnership: (connection, owner) => resources.lockOwnership(connection, owner),
    cleanupInstance: (connection, id) => resources.cleanupConnectorResources(connection, id),
    isPersonalTarget: personalTarget,
    async canManageTarget(actor, target) {
      return target.workspaceId
        ? resources.canManageWorkspace(actor, target.nodeId, target.workspaceId)
        : resources.canManageNode(actor, target.nodeId);
    },
    async lockOverrideTarget(connection, actor, target, owner) {
      const exists =
        owner.ownerType === 'PERSONAL'
          ? await personalTarget(actor, target, connection)
          : target.workspaceId
            ? await ownership.workspace(target.nodeId, target.workspaceId, connection, true)
            : await ownership.node(target.nodeId, true, connection, true);
      if (!exists) throw new Error('CONNECTOR_TARGET_FORBIDDEN');
    },
    async assertTargetAccess(scope) {
      if (scope.scene === 'HOSTED') {
        if (
          !scope.conversationId ||
          !scope.templateId ||
          !(await resources.canUseTemplate(scope.userId, scope.templateId))
        )
          throw new Error('CONNECTOR_TARGET_FORBIDDEN');
        const binding = await ownership.templateHostingNode(scope.templateId);
        if (binding?.nodeId !== scope.nodeId || binding.workspaceId !== scope.workspaceId)
          throw new Error('CONNECTOR_TARGET_FORBIDDEN');
      } else {
        if (!scope.workspaceId) throw new Error('CONNECTOR_TARGET_FORBIDDEN');
        await resources.assertCanUseWorkspace(scope.userId, scope.nodeId, scope.workspaceId);
      }
    },
    lockConnectorCredentialDocument: (connection) =>
      credentials.lockConnectorCredentialDocument(connection),
    assertCodexBinding: (...args) => credentials.assertConnectorCredentialBinding(...args)
  };
}
