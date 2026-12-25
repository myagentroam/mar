import type { RowDataPacket } from 'mysql2/promise';
import type { ResourceOwnership } from '@myagentroam/protocol';
import { mysqlStoredNode } from '@myagentroam/server-core/mysql-node-identity';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { NodeDirectoryScope } from '../product/product-policy.js';
import {
  directoryOrganizations,
  grantTargetPredicate,
  resourceGrantAccessPredicate
} from './resource-grant-query.js';

// Personal nodes can only host their owner's workspaces. Only organization nodes
// need the workspace fallback; it opens the container, not node-level operations.
export async function readNodeDirectory(
  database: MysqlServerDatabase,
  user: number,
  scope: NodeDirectoryScope
) {
  const workspaceGrant = resourceGrantAccessPredicate(
    'WORKSPACE',
    'grant_record.node_id=w.node_id AND grant_record.workspace_id=w.workspace_id'
  );
  const grants = scope.grantOrganizationId !== null;
  const [rows] = await database.raw.execute<RowDataPacket[]>(
    `${directoryOrganizations}, subtree AS (
      SELECT id FROM organizations WHERE id=?
      UNION ALL SELECT child.id FROM organizations child JOIN subtree parent ON child.parent_organization_id=parent.id
    ), node_grants AS (
      SELECT node_id, MAX(target_type='USER') AS direct_grant FROM resource_grants grant_record
      WHERE resource_type='NODE' AND ${grantTargetPredicate('?', 'SELECT id FROM actor_organizations')}
      GROUP BY node_id
    )
    SELECT n.*, s.id IS NOT NULL AS in_subtree, g.node_id IS NOT NULL AS node_granted, g.direct_grant
    FROM nodes n
    LEFT JOIN subtree s ON s.id=n.owner_organization_id
    LEFT JOIN node_grants g ON g.node_id=n.id AND ?
    WHERE n.disabled=FALSE AND (
      (n.owner_type='PERSONAL' AND n.owner_user_id=?) OR
      (n.owner_type='ORGANIZATION' AND (s.id IS NOT NULL OR g.node_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM workspaces w WHERE w.node_id=n.id AND w.owner_type='ORGANIZATION'
        AND (w.owner_organization_id IN (SELECT id FROM subtree) OR (? AND ${workspaceGrant}))
      )))
    ) ORDER BY n.created_at,n.id`,
    [scope.grantOrganizationId, scope.subtreeRoot, user, grants, user, grants, user]
  );
  return rows.map((row) => {
    const node = mysqlStoredNode(row);
    const personal = row.owner_type === 'PERSONAL';
    const ownership: ResourceOwnership = personal
      ? { ownerType: 'PERSONAL', ownerUserId: user }
      : { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(row.owner_organization_id) };
    const manageable = personal || (scope.manageSubtree && Boolean(row.in_subtree));
    const usable = personal || Boolean(row.in_subtree) || Boolean(row.node_granted);
    const delegated = manageable || Boolean(row.direct_grant);
    return {
      node,
      ownership,
      manageable,
      usable,
      workspaceCreatable: delegated,
      secretManageable: delegated
    };
  });
}
