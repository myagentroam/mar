import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
import { loadPermissionMatrix } from './permission-matrix.js';
import type { GrantResourceType } from './resource-grant-contracts.js';

export function resourceGrantAccessPredicate(
  resourceType: GrantResourceType,
  resourceMatch: string,
  actorUserExpression = '?',
  actorOrganizationIds = 'SELECT id FROM actor_organizations'
): string {
  return `EXISTS (
    SELECT 1 FROM resource_grants grant_record
    WHERE grant_record.resource_type='${resourceType}' AND ${resourceMatch}
      AND ${grantTargetPredicate(actorUserExpression, actorOrganizationIds)}
  )`;
}

export function grantTargetPredicate(actor: string, organizations: string) {
  return `((grant_record.target_type='USER' AND grant_record.target_user_id=${actor})
        OR (grant_record.target_type='ORGANIZATION'
          AND grant_record.target_organization_id IN (${organizations})))`;
}

function organizationLineage(seed: string) {
  return `WITH RECURSIVE actor_organizations AS (
       ${seed}
       UNION ALL
       SELECT parent.id,parent.parent_organization_id FROM organizations parent
       JOIN actor_organizations child ON child.parent_organization_id=parent.id
     )`;
}

export const actorOrganizations =
  organizationLineage(`SELECT organization.id,organization.parent_organization_id
       FROM users account JOIN organizations organization ON organization.id=account.organization_id
       WHERE account.id=? AND account.enabled=TRUE`);

// The directory already resolved the actor. Do not mix a new membership with the old subtree.
export const directoryOrganizations = organizationLineage(
  'SELECT id,parent_organization_id FROM organizations WHERE id=?'
);

/** Match all app grants in one query, including grants on ancestor organizations. */
export async function grantedMiniAppIds(db: Pick<PoolConnection, 'execute'>, user: number) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `${actorOrganizations} SELECT DISTINCT mini_app_id FROM resource_grants grant_record
     WHERE grant_record.resource_type='MINI_APP' AND ${grantTargetPredicate('?', 'SELECT id FROM actor_organizations')}`,
    [user, user]
  );
  return rows.map((row) => String(row.mini_app_id));
}

const appManagerRoles = [...loadPermissionMatrix().grants]
  .filter(([, permissions]) => permissions.get('ORG_MANAGE')?.has('ORG_SUBTREE'))
  .map(([role]) => role);

/** A lifecycle snapshot, never an admission check. Suspended accounts still own
 * delegated state, so include them when comparing durable grants and roles. */
export async function miniAppEntitlements(db: PoolConnection, users: number[], apps: string[]) {
  const [rows] = await db.query<RowDataPacket[]>(
    `WITH RECURSIVE lineage AS (
      SELECT id AS org,id AS ancestor FROM organizations
      UNION ALL SELECT l.org,o.parent_organization_id FROM lineage l
        JOIN organizations o ON o.id=l.ancestor WHERE o.parent_organization_id IS NOT NULL
    ), actors AS (SELECT id,role,organization_id FROM users WHERE id IN (?))
    SELECT actor.id,app.id AS app_id,1 AS manages FROM actors actor
      JOIN lineage l ON l.ancestor=actor.organization_id
      JOIN mini_apps app ON app.organization_id=l.org
      WHERE actor.role IN (?) AND app.id IN (?)
    UNION SELECT actor.id,grant_record.mini_app_id,0 AS manages FROM actors actor
      JOIN resource_grants grant_record ON grant_record.resource_type='MINI_APP'
      AND ${grantTargetPredicate('actor.id', 'SELECT ancestor FROM lineage WHERE org=actor.organization_id')}
      WHERE grant_record.mini_app_id IN (?)`,
    [users, appManagerRoles, apps, apps]
  );
  const result = new Map(users.map((user) => [user, new Map<string, boolean>()]));
  for (const row of rows) {
    const rights = result.get(Number(row.id))!;
    if (row.manages || !rights.has(row.app_id)) rights.set(row.app_id, Boolean(row.manages));
  }
  return result;
}

/** Shared resource-grant lookup for single-resource and proxy access checks. */
export async function hasResourceGrant(
  database: Pick<MysqlServerDatabase, 'raw'>,
  authorization: AuthorizationProvider,
  actorUserId: number,
  resourceType: GrantResourceType,
  key: string,
  expectedOwnerOrganizationId?: number,
  connection?: Pick<PoolConnection, 'execute'>
): Promise<boolean> {
  if (await authorization.isPersonalAdmin(actorUserId)) return false;
  const ownershipPredicate =
    expectedOwnerOrganizationId === undefined
      ? ''
      : resourceType === 'CONNECTOR'
        ? `AND EXISTS (
             SELECT 1 FROM mar_agent_image_models resource
             WHERE resource.id=grant_record.connector_id
               AND resource.owner_type='ORGANIZATION' AND resource.owner_organization_id=?
           )`
        : resourceType === 'NETWORK_PROXY'
          ? `AND EXISTS (
               SELECT 1 FROM network_proxies resource
               WHERE resource.id=grant_record.network_proxy_id
                 AND resource.owner_type='ORGANIZATION' AND resource.owner_organization_id=?
             )`
          : (() => {
              throw new Error('RESOURCE_GRANT_OWNER_CHECK_UNSUPPORTED');
            })();
  const grantPredicate = resourceGrantAccessPredicate(
    resourceType,
    `grant_record.resource_key=? ${ownershipPredicate}`
  );
  const [rows] = await (connection ?? database.raw).execute<RowDataPacket[]>(
    `${actorOrganizations} SELECT 1 WHERE ${grantPredicate} LIMIT 1`,
    [
      actorUserId,
      key,
      ...(expectedOwnerOrganizationId === undefined ? [] : [expectedOwnerOrganizationId]),
      actorUserId
    ]
  );
  return rows.length === 1;
}
