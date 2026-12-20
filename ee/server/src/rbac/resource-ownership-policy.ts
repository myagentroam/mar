import type { PoolConnection } from 'mysql2/promise';
import type { ResourceOwnership } from '@myagentroam/protocol';
import type { AuthorizationProvider } from '../product/product-policy.js';
import { lockOrganizationReference } from './organization-reference.js';

export function authorizationOwnership(resource: ResourceOwnership) {
  return resource.ownerType === 'PERSONAL'
    ? { ownerType: resource.ownerType, ownerUserId: resource.ownerUserId }
    : { ownerType: resource.ownerType, organizationId: resource.ownerOrganizationId };
}

export async function requireOwnershipManagement(
  authorization: AuthorizationProvider,
  actorUserId: number,
  resource: ResourceOwnership,
  permissionId = 'RESOURCE_MANAGE',
  connection?: Pick<PoolConnection, 'execute'>
): Promise<void> {
  if (resource.ownerType === 'PERSONAL' && resource.ownerUserId !== actorUserId)
    throw new Error('RBAC_SCOPE_DENIED');
  const allowed = await authorization.authorize(
    actorUserId,
    permissionId,
    authorizationOwnership(resource),
    connection
  );
  if (!allowed.allowed) throw new Error(allowed.reason ?? 'RBAC_DENIED');
}

export async function assertOwnershipSelection(
  authorization: AuthorizationProvider,
  actorUserId: number,
  ownership: ResourceOwnership,
  connection?: Pick<PoolConnection, 'execute'>
): Promise<void> {
  if (ownership.ownerType === 'PERSONAL') {
    if (ownership.ownerUserId !== actorUserId) throw new Error('PERSONAL_RESOURCE_FORBIDDEN');
    return;
  }
  const allowed = await authorization.authorize(
    actorUserId,
    'RESOURCE_OWNERSHIP_MANAGE',
    { ownerType: 'ORGANIZATION', organizationId: ownership.ownerOrganizationId },
    connection
  );
  if (!allowed.allowed) throw new Error(allowed.reason ?? 'RBAC_DENIED');
}

export async function lockOwnership(
  connection: Pick<PoolConnection, 'execute'>,
  ownership: ResourceOwnership
): Promise<void> {
  if (ownership.ownerType === 'PERSONAL') return;
  await lockOrganizationReference(connection, 1);
  await lockOrganizationReference(connection, ownership.ownerOrganizationId);
}
