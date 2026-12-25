import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { modelSocks5UrlSchema } from '@myagentroam/protocol';
import type {
  NetworkProxyReference,
  NetworkProxyCreateInput,
  NetworkProxyUpdateInput,
  NetworkProxyDeleteInput,
  NetworkProxyTestInput,
  NetworkProxySummary,
  NetworkProxyOption,
  ResourceOwnership
} from '@myagentroam/protocol';
import { emitAudit, resourceAuditEvent, type AuditObserver } from './audit.js';
import { withMysqlTransaction, lockMysqlUsers } from './mysql-reference-store.js';
import { countReferences, referenceImpact, rowOwnership } from './network-proxy-references.js';
import { probeNetworkProxy } from './network-proxy-test.js';

function storedUrl(value: unknown): string {
  const url = modelSocks5UrlSchema.safeParse(value);
  if (!url.success) throw new Error('NETWORK_PROXY_INVALID');
  return url.data;
}

type Reader = Pick<PoolConnection, 'execute'>;
export interface NetworkProxyResolver {
  resolve(userId: number, id: string): Promise<string>;
  resolveForOwner(ownership: ResourceOwnership, id: string): Promise<string>;
  describe(userId: number, id: string): Promise<NetworkProxyReference>;
  assertBinding(
    userId: number,
    id: string,
    ownership: ResourceOwnership,
    connection?: Reader
  ): Promise<void>;
}
interface NetworkProxyAccess {
  referenceVisibility(userId: number): Promise<(ownership: ResourceOwnership) => boolean>;
  canManageNetworkProxy(userId: number, id: string): Promise<boolean>;
  canUseNetworkProxy(userId: number, id: string, connection?: Reader): Promise<boolean>;
  canBindOrganizationProxy(
    organizationId: number,
    id: string,
    connection?: Reader
  ): Promise<boolean>;
  listNetworkProxyAccess(userId: number, ownership?: ResourceOwnership): Promise<Set<string>>;
  assertOwnershipSelection(
    userId: number,
    ownership: ResourceOwnership,
    connection?: Reader
  ): Promise<void>;
  lockOwnership(connection: PoolConnection, ownership: ResourceOwnership): Promise<void>;
  cleanupNetworkProxyResources(connection: PoolConnection, id: string): Promise<void>;
}
const metadata =
  'id,name,owner_type,owner_user_id,owner_organization_id,revision,enabled,created_at,updated_at';
function option(row: RowDataPacket): NetworkProxyOption {
  return { id: row['id'], name: row['name'], ownership: rowOwnership(row) };
}
function summary(row: RowDataPacket): NetworkProxySummary {
  return {
    ...option(row),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    enabled: Boolean(row['enabled']),
    revision: Number(row['revision'])
  };
}
function normalized(name: string) {
  return name.normalize('NFKC').toLocaleLowerCase('en-US');
}
function writeFailure(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY')
    throw new Error('NETWORK_PROXY_NAME_EXISTS');
  // Database errors can include the full INSERT/UPDATE, including credentials.
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message)) throw error;
  throw new Error('INTERNAL_ERROR');
}

/** Sole owner of resource CRUD and secret resolution. A missing binding is handled by
 * the caller, never by turning a failed resource lookup into an empty proxy URL. */
export class NetworkProxyService implements NetworkProxyResolver {
  constructor(
    private readonly database: { raw: Pool } & Partial<AuditObserver>,
    private readonly access: NetworkProxyAccess,
    private readonly now: () => number = Date.now
  ) {}

  async #lookup(
    id: string,
    authorized: () => Promise<boolean>,
    reader: Reader = this.database.raw,
    lock = false
  ) {
    const [rows] = await reader.execute<RowDataPacket[]>(
      `SELECT name,enabled,socks5_url FROM network_proxies WHERE id=?${lock ? ' FOR SHARE' : ''}`,
      [id]
    );
    const row = rows[0];
    if (!row) return { status: 'DELETED' } as const;
    if (!(await authorized())) return { status: 'ACCESS_DENIED' } as const;
    if (!row['enabled']) return { status: 'DISABLED', name: String(row['name']) } as const;
    return {
      status: 'AVAILABLE',
      name: String(row['name']),
      url: row['socks5_url'] as unknown
    } as const;
  }
  async describe(userId: number, id: string): Promise<NetworkProxyReference> {
    const found = await this.#lookup(id, () => this.access.canUseNetworkProxy(userId, id));
    return { id, status: found.status, ...(found.name === undefined ? {} : { name: found.name }) };
  }
  async #resolve(id: string, authorized: () => Promise<boolean>) {
    const found = await this.#lookup(id, authorized);
    if (found.status !== 'AVAILABLE') throw new Error('NETWORK_PROXY_' + found.status);
    return storedUrl(found.url);
  }
  resolve(userId: number, id: string) {
    return this.#resolve(id, () => this.access.canUseNetworkProxy(userId, id));
  }
  resolveForOwner(ownership: ResourceOwnership, id: string) {
    return ownership.ownerType === 'PERSONAL'
      ? this.resolve(ownership.ownerUserId, id)
      : this.#resolve(id, () =>
          this.access.canBindOrganizationProxy(ownership.ownerOrganizationId, id)
        );
  }
  async assertBinding(
    userId: number,
    id: string,
    ownership: ResourceOwnership,
    connection?: Reader
  ) {
    // The reference writer shares the resource lock with other writers until commit.
    const found = await this.#lookup(
      id,
      async () =>
        (await this.access.canUseNetworkProxy(userId, id, connection)) &&
        (ownership.ownerType === 'PERSONAL'
          ? ownership.ownerUserId === userId
          : await this.access.canBindOrganizationProxy(
              ownership.ownerOrganizationId,
              id,
              connection
            )),
      connection,
      connection !== undefined
    );
    if (found.status === 'DISABLED') throw new Error('NETWORK_PROXY_DISABLED');
    if (found.status !== 'AVAILABLE') throw new Error('NETWORK_PROXY_ACCESS_DENIED');
  }
  async #directory(userId: number, ownership?: ResourceOwnership) {
    const ids = await this.access.listNetworkProxyAccess(userId, ownership);
    if (!ids.size) return [];
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT ${metadata} FROM network_proxies WHERE id IN (${[...ids].map(() => '?').join(',')}) ${ownership ? 'AND enabled=1' : ''} ORDER BY normalized_name,id`,
      [...ids]
    );
    return rows;
  }
  async list(userId: number) {
    return (await this.#directory(userId)).map(summary);
  }
  async options(userId: number, ownership: ResourceOwnership) {
    await this.access.assertOwnershipSelection(userId, ownership);
    return (await this.#directory(userId, ownership)).map(option);
  }
  async #manage(userId: number, id: string) {
    if (!(await this.access.canManageNetworkProxy(userId, id)))
      throw new Error('NETWORK_PROXY_NOT_FOUND');
  }
  async references(userId: number, id: string) {
    await this.#manage(userId, id);
    return referenceImpact(this.database.raw, id, await this.access.referenceVisibility(userId));
  }
  async test(userId: number, input: NetworkProxyTestInput) {
    if ('socks5Url' in input) return probeNetworkProxy(input.socks5Url);
    await this.#manage(userId, input.id);
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT socks5_url FROM network_proxies WHERE id=?',
      [input.id]
    );
    if (!rows[0]) throw new Error('NETWORK_PROXY_NOT_FOUND');
    return probeNetworkProxy(storedUrl(rows[0]['socks5_url']));
  }
  #audit(
    actorUserId: number,
    action: 'CREATED' | 'UPDATED' | 'DELETED',
    item: NetworkProxySummary,
    referenceCount?: number
  ) {
    emitAudit(
      this.database,
      resourceAuditEvent(
        {
          eventType: 'NETWORK_PROXY_' + action,
          actorUserId,
          targetType: 'NETWORK_PROXY',
          targetId: item.id
        },
        { ownership: item.ownership },
        { enabled: item.enabled, ...(referenceCount === undefined ? {} : { referenceCount }) }
      )
    );
  }
  async create(userId: number, input: NetworkProxyCreateInput) {
    const { name, enabled, ownership, socks5Url } = input;
    const id = randomUUID();
    const now = this.now();
    await withMysqlTransaction(this.database.raw, async (connection) => {
      await this.access.lockOwnership(connection, ownership);
      await lockMysqlUsers(connection, [userId]);
      await this.access.assertOwnershipSelection(userId, ownership, connection);
      await connection.execute(
        `INSERT INTO network_proxies (id,name,normalized_name,owner_type,owner_user_id,owner_organization_id,enabled,socks5_url,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,?)`,
        [
          id,
          name,
          normalized(name),
          ownership.ownerType,
          ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null,
          ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null,
          enabled,
          socks5Url,
          now,
          now
        ]
      );
    }).catch(writeFailure);
    const item = {
      id,
      name,
      enabled,
      ownership,
      createdAt: now,
      updatedAt: now,
      revision: 1
    };
    this.#audit(userId, 'CREATED', item);
    return item;
  }
  async #locked(connection: PoolConnection, id: string, revision: number) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT ${metadata} FROM network_proxies WHERE id=? FOR UPDATE`,
      [id]
    );
    const row = rows[0];
    if (!row) throw new Error('NETWORK_PROXY_NOT_FOUND');
    if (Number(row['revision']) !== revision) throw new Error('NETWORK_PROXY_CONFLICT');
    return summary(row);
  }
  async update(userId: number, id: string, input: NetworkProxyUpdateInput) {
    await this.#manage(userId, id);
    const item = await withMysqlTransaction(this.database.raw, async (connection) => {
      const previous = await this.#locked(connection, id, input.revision);
      const updatedAt = this.now();
      await connection.execute(
        'UPDATE network_proxies SET name=?,normalized_name=?,enabled=?,socks5_url=COALESCE(?,socks5_url),revision=revision+1,updated_at=? WHERE id=?',
        [input.name, normalized(input.name), input.enabled, input.socks5Url ?? null, updatedAt, id]
      );
      return {
        ...previous,
        name: input.name,
        enabled: input.enabled,
        revision: previous.revision + 1,
        updatedAt
      };
    }).catch(writeFailure);
    this.#audit(userId, 'UPDATED', item);
    return item;
  }
  async remove(userId: number, id: string, input: NetworkProxyDeleteInput) {
    await this.#manage(userId, id);
    const item = await withMysqlTransaction(this.database.raw, async (connection) => {
      const current = await this.#locked(connection, id, input.revision);
      if ((await countReferences(connection, id)) !== input.referenceCount)
        throw new Error('NETWORK_PROXY_REFERENCE_CHANGED');
      await this.access.cleanupNetworkProxyResources(connection, id);
      // Leave dependent IDs in place: deleting them would silently select direct access.
      await connection.execute('DELETE FROM network_proxies WHERE id=?', [id]);
      return current;
    });
    this.#audit(userId, 'DELETED', item, input.referenceCount);
  }
}
export { organizationProxyIds } from './network-proxy-references.js';
