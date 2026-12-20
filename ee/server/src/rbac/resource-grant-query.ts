import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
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
      AND ((grant_record.target_type='USER' AND grant_record.target_user_id=${actorUserExpression})
        OR (grant_record.target_type='ORGANIZATION'
          AND grant_record.target_organization_id IN (${actorOrganizationIds})))
  )`;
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
    `WITH RECURSIVE actor_organizations AS (
       SELECT organization.id,organization.parent_organization_id
       FROM users account JOIN organizations organization ON organization.id=account.organization_id
       WHERE account.id=? AND account.enabled=TRUE
       UNION ALL
       SELECT parent.id,parent.parent_organization_id FROM organizations parent
       JOIN actor_organizations child ON child.parent_organization_id=parent.id
     ) SELECT 1 WHERE ${grantPredicate} LIMIT 1`,
    [
      actorUserId,
      key,
      ...(expectedOwnerOrganizationId === undefined ? [] : [expectedOwnerOrganizationId]),
      actorUserId
    ]
  );
  return rows.length === 1;
}
