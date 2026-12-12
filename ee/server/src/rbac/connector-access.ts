import type { ConnectorTarget } from '@myagentroam/protocol';
import type { ConnectorAccessPolicy } from '@myagentroam/server-core/connector-configuration-service';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { CodexCredentialService } from '../service/codex-credential-service.js';
import type { ResourceAccessService } from './resource-access-service.js';
import { ResourceOwnershipStore } from './resource-ownership-store.js';
import { loadPermissionMatrix } from './permission-matrix.js';

// Distribution has a Node identity, not an acting user. Intersect target use and
// connector grants for the SAME eligible user; management alone is not a grant.
const subtreeRoles = [...loadPermissionMatrix().grants]
  .filter(([, permissions]) => permissions.get('RESOURCE_USE')?.has('ORG_SUBTREE'))
  .map(([role]) => `'${role}'`)
  .join(',');
const personalPackages = `SELECT m.id AS instance_id,t.workspace_id FROM targets t
  JOIN mar_agent_image_models m ON m.owner_user_id=t.owner_user_id
  JOIN users actor ON actor.id=t.owner_user_id AND actor.enabled=1`;

function packageTargets(community: boolean) {
  const targets = `WITH RECURSIVE host AS (
    SELECT id,owner_user_id,owner_organization_id FROM nodes WHERE id=? AND disabled=0
  ), targets AS (
    SELECT id AS node_id,NULL AS workspace_id,owner_user_id,owner_organization_id FROM host
    UNION ALL
    SELECT w.node_id,w.workspace_id,w.owner_user_id,w.owner_organization_id
    FROM workspaces w JOIN host h ON h.id=w.node_id AND w.owner_user_id <=> h.owner_user_id
  )`;
  if (community)
    return `${targets} ${personalPackages} WHERE actor.is_fixed_admin=1 AND actor.role='ADMIN' AND actor.organization_id=1`;
  return `${targets}, lineage AS (
    SELECT id AS org,id AS ancestor FROM organizations
    UNION ALL
    SELECT l.org,o.parent_organization_id FROM lineage l JOIN organizations o ON o.id=l.ancestor
    WHERE o.parent_organization_id IS NOT NULL
  ), target_users AS (
    SELECT t.workspace_id,actor.id,actor.organization_id,NULL AS connector_ids FROM targets t
    JOIN host h ON h.id=t.node_id
    JOIN users actor ON actor.enabled=1 AND (
      t.owner_user_id=actor.id OR (t.owner_organization_id IS NOT NULL AND (
        (actor.role IN (${subtreeRoles}) AND EXISTS (
          SELECT 1 FROM lineage WHERE org IN (h.owner_organization_id,t.owner_organization_id)
            AND ancestor=actor.organization_id)) OR EXISTS (
          SELECT 1 FROM resource_grants g WHERE g.node_id=h.id
          AND (g.resource_type='NODE' OR (g.resource_type='WORKSPACE' AND g.workspace_id=t.workspace_id))
          AND (g.target_user_id=actor.id OR g.target_organization_id IN
            (SELECT ancestor FROM lineage WHERE org=actor.organization_id))
        )
      ))
    )
    UNION ALL
    -- A template grant is independent of workspace access. Only a successful publication
    -- can supply connector IDs; deleted templates keep existing conversations on pinned versions.
    SELECT tpl.source_workspace_id,actor.id,actor.organization_id,job.connector_ids
    FROM host h JOIN conversation_templates tpl ON tpl.source_node_id=h.id
    JOIN conversation_template_publish_jobs job ON job.template_id=tpl.id AND job.status='SUCCEEDED'
      AND job.version_id IS NOT NULL AND (job.version_id=tpl.current_version_id OR tpl.status='DELETED')
      AND JSON_LENGTH(job.connector_ids)>0
    JOIN resource_grants tg ON tg.resource_type='TEMPLATE' AND tg.template_id=tpl.id
    JOIN lineage scope ON scope.org=tg.target_organization_id AND scope.ancestor=h.owner_organization_id
    JOIN lineage member_org ON member_org.ancestor=tg.target_organization_id
    JOIN users actor ON actor.organization_id=member_org.org AND actor.enabled=1
  ) ${personalPackages}
  UNION ALL
  SELECT g.connector_id,t.workspace_id FROM resource_grants g
  JOIN mar_agent_image_models m ON m.id=g.connector_id AND m.owner_type='ORGANIZATION'
  JOIN target_users t ON g.target_user_id=t.id OR g.target_organization_id IN
    (SELECT ancestor FROM lineage WHERE org=t.organization_id)
  WHERE g.resource_type='CONNECTOR' AND (t.connector_ids IS NULL OR (
    JSON_CONTAINS(t.connector_ids,JSON_QUOTE(m.id)) AND EXISTS (
      SELECT 1 FROM connector_uploads u WHERE u.instance_id=m.id
        AND JSON_CONTAINS(u.manifest,'"HOSTED"','$.scenes')
    )
  ))`;
}

/** EE supplies resource and target policies; Core owns configuration, inheritance and binding revisions. */
export function connectorAccess(
  database: MysqlServerDatabase,
  resources: ResourceAccessService,
  credentials: CodexCredentialService,
  community: () => Promise<boolean> = async () => false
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
    distributionTargets: async () => packageTargets(await community()),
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
