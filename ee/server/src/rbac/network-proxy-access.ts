import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ResourceOwnership } from '@myagentroam/protocol';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
import { resourceGrantAccessPredicate } from './resource-grant-query.js';
import {
  assertOwnershipSelection as assertResourceOwnershipSelection,
  lockOwnership as lockResourceOwnership
} from './resource-ownership-policy.js';
import { ResourceOwnershipStore } from './resource-ownership-store.js';

/** Network proxy authorization stays independent from model and connector credential scopes. */
export class NetworkProxyAccess {
  private readonly ownership: ResourceOwnershipStore;

  constructor(
    private readonly database: MysqlServerDatabase,
    private readonly authorization: AuthorizationProvider
  ) {
    this.ownership = new ResourceOwnershipStore(database);
  }

  async lockOwnership(connection: PoolConnection, ownership: ResourceOwnership): Promise<void> {
    await lockResourceOwnership(connection, ownership);
  }

  async assertOwnershipSelection(
    actorUserId: number,
    ownership: ResourceOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    await assertResourceOwnershipSelection(this.authorization, actorUserId, ownership, connection);
  }

  async cleanupNetworkProxyResources(
    connection: Pick<PoolConnection, 'execute'>,
    networkProxyId: string
  ): Promise<void> {
    await connection.execute(
      "DELETE FROM resource_grants WHERE resource_type='NETWORK_PROXY' AND network_proxy_id=?",
      [networkProxyId]
    );
  }

  // All three dependent types share personal ownership and the managed organization subtree.
  // Read that scope once, not the same resource and its owner again for every reference.
  async referenceVisibility(userId: number) {
    const managed = new Set(await this.authorization.managedOrganizationIds(userId));
    return (owner: ResourceOwnership) =>
      owner.ownerType === 'PERSONAL'
        ? owner.ownerUserId === userId
        : managed.has(owner.ownerOrganizationId);
  }

  async canManageNetworkProxy(actorUserId: number, networkProxyId: string): Promise<boolean> {
    const resource = await this.ownership.networkProxy(networkProxyId);
    if (resource === undefined) return false;
    if (resource.ownerType === 'PERSONAL' && resource.ownerUserId !== actorUserId) return false;
    return (
      await this.authorization.authorize(
        actorUserId,
        'RESOURCE_MANAGE',
        resource.ownerType === 'PERSONAL'
          ? { ownerType: 'PERSONAL', ownerUserId: resource.ownerUserId }
          : { ownerType: 'ORGANIZATION', organizationId: resource.ownerOrganizationId }
      )
    ).allowed;
  }

  async canUseNetworkProxy(userId: number, id: string, connection?: Reader) {
    return (await this.#access(userId, true, id, connection)).has(id);
  }
  async canBindOrganizationProxy(organizationId: number, id: string, connection?: Reader) {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `WITH RECURSIVE ${targetScope} SELECT 1 FROM network_proxies p WHERE p.id=? AND ${allowedTarget}`,
      [organizationId, id, organizationId]
    );
    return rows.length > 0;
  }
  async listNetworkProxyAccess(userId: number, ownership?: ResourceOwnership) {
    return this.#access(
      userId,
      ownership !== undefined,
      undefined,
      undefined,
      ownership?.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : undefined
    );
  }

  // The picker and execution share the same usage predicate. Grants never confer management.
  async #access(userId: number, use: boolean, id?: string, connection?: Reader, target?: number) {
    const personal = await this.authorization.isPersonalAdmin(userId);
    const actor = personal ? undefined : await this.authorization.actorContext(userId, connection);
    if (!actor && !personal) return new Set<string>();
    const organizations =
      actor && actor.role !== 'MEMBER'
        ? await this.authorization.managedOrganizationIds(userId, connection)
        : [];
    const includeGrants = use && !!actor;
    const conditions = ['p.owner_user_id=?'];
    const values = [userId, ...organizations];
    if (organizations.length)
      conditions.push(
        'p.owner_organization_id IN (' + organizations.map(() => '?').join(',') + ')'
      );
    if (includeGrants) {
      conditions.push(
        resourceGrantAccessPredicate('NETWORK_PROXY', 'grant_record.network_proxy_id=p.id')
      );
      values.push(userId);
    }
    const scopes = [...(includeGrants ? [actorScope] : []), ...(target ? [targetScope] : [])];
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `${scopes.length ? 'WITH RECURSIVE ' + scopes.join(',') : ''} SELECT p.id FROM network_proxies p WHERE (${conditions.join(' OR ')}) ${target ? 'AND ' + allowedTarget : ''} ${id ? 'AND p.id=?' : ''}`,
      [
        ...(includeGrants ? [actor.organizationId] : []),
        ...(target ? [target] : []),
        ...values,
        ...(target ? [target] : []),
        ...(id ? [id] : [])
      ]
    );
    return new Set(rows.map((row) => String(row['id'])));
  }
}
type Reader = Pick<PoolConnection, 'execute'>;
function ancestors(name: string) {
  return `${name} AS (SELECT id,parent_organization_id FROM organizations WHERE id=? UNION ALL SELECT parent.id,parent.parent_organization_id FROM organizations parent JOIN ${name} child ON child.parent_organization_id=parent.id)`;
}
const actorScope = ancestors('actor_organizations');
const targetScope = ancestors('target_organizations');
// The picker and writer already require direct use (personal owner only). At runtime
// only a stored reference on an authorized resource reaches the target predicate.
const allowedTarget = `((p.owner_type='PERSONAL' AND EXISTS (SELECT 1 FROM users u WHERE u.id=p.owner_user_id AND u.enabled=1)) OR p.owner_organization_id=? OR EXISTS (SELECT 1 FROM resource_grants g WHERE g.network_proxy_id=p.id AND g.target_organization_id IN (SELECT id FROM target_organizations)))`;
