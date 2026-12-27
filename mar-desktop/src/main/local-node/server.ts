import type { Session } from 'electron';
import { setTimeout as wait } from 'node:timers/promises';
import type { InstallOwners, OwnerOption } from '../../local-node.ts';
import { compatible, NoCompatibleVersion } from './runtime.ts';
import { serverRoot } from '../policy.ts';
import { RegistrationReadOnly, InstallationAccountChanged, type Platform } from './manager.ts';

/** Keep the authenticated session inside the host. Neither renderer receives the grant. */
export function registration(current: () => { address: string; session?: Session }): Pick<
  Platform,
  'context' | 'token' | 'online' | 'remove'
> & {
  owners(server: string): Promise<InstallOwners>;
} {
  function api(server: string) {
    const { address, session } = current();
    if (!session || !address || serverRoot(address).href !== server) throw Error('WRONG_SERVER');
    function checkContext() {
      const active = current();
      if (active.session !== session) throw Error('SESSION_CHANGED');
      if (!active.address || serverRoot(active.address).href !== server)
        throw Error('WRONG_SERVER');
    }
    return async (path: string, method = 'GET', body?: object, csrf?: string) => {
      checkContext();
      const response = await session.fetch(new URL('api/' + path, server).href, {
        method,
        credentials: 'include',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(csrf ? { 'x-csrf-token': csrf } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => undefined);
        const code = failure?.error?.code;
        if (path === 'organizations' && code === 'RBAC_DENIED') {
          checkContext();
          return { organizations: [] };
        }
        throw Object.assign(Error('SERVER_REQUEST_FAILED'), { status: response.status });
      }
      const data = response.status === 204 ? {} : await response.json();
      // A grant is consumed by a later local launch, unlike a completed deletion.
      if (method === 'GET' || path === 'node-registration-tokens') checkContext();
      return data;
    };
  }
  async function identity(request: ReturnType<typeof api>) {
    const user = await request('auth/me');
    if (
      !Number.isSafeInteger(user.userId) ||
      user.mustChangePassword ||
      typeof user.username !== 'string'
    )
      throw Error('LOGIN_REQUIRED');
    return user;
  }
  async function context(request: ReturnType<typeof api>) {
    const { userId, username, managementWritable } = await identity(request);
    const { serverVersion } = await request('workbench-capabilities');
    return { userId, username, serverVersion, managementWritable: managementWritable !== false };
  }
  // Online confirmation follows an asynchronous wait. Deletion is a separate operation.
  // Neither needs a directory or can rely on a previous registration grant.
  async function checkAccount(request: ReturnType<typeof api>, userId: number) {
    if ((await request('auth/me')).userId !== userId) throw new InstallationAccountChanged();
  }
  return {
    context: (server) => context(api(server)),
    async owners(server) {
      const request = api(server);
      const user = await identity(request);
      if (user.managementWritable === false) throw new RegistrationReadOnly();
      const result: InstallOwners = {
        userId: user.userId,
        username: user.username,
        organizations: []
      };
      // The server scopes the directory to the actor. A subtree root may have an invisible parent.
      try {
        const { organizations } = await request('organizations');
        if (!Array.isArray(organizations)) throw Error('INVALID_DIRECTORY');
        if (!organizations.length) return result;
        const choices = new Map<number, OwnerOption>();
        for (const { id, name } of organizations) {
          if (
            !Number.isSafeInteger(id) ||
            id <= 0 ||
            typeof name !== 'string' ||
            !name.trim() ||
            choices.has(id)
          )
            throw Error('INVALID_DIRECTORY');
          choices.set(id, { value: id, label: name, children: [] });
        }
        for (const { id, parentOrganizationId } of organizations) {
          (choices.get(parentOrganizationId)?.children ?? result.organizations).push(
            choices.get(id)!
          );
        }
      } catch {
        result.unavailable = true;
        result.organizations = [];
      }
      // A partition survives sign-out. Never show a directory fetched under a previous actor.
      const latest = await identity(request);
      if (latest.managementWritable === false) throw new RegistrationReadOnly();
      if (
        latest.userId !== user.userId ||
        latest.role !== user.role ||
        latest.edition !== user.edition ||
        latest.organizationId !== user.organizationId
      )
        throw new InstallationAccountChanged();
      return result;
    },
    async token(row) {
      const request = api(row.server);
      const { csrfToken } = await request('auth/csrf', 'POST', {});
      // Registration follows a potentially long install. Bind the existing CSRF
      // exchange and the final account/version check to the same server session.
      const current = await context(request);
      if (current.userId !== row.userId) throw new InstallationAccountChanged();
      if (!current.managementWritable) throw new RegistrationReadOnly();
      if (!compatible(row.version, current.serverVersion)) throw new NoCompatibleVersion();
      const { token } = await request(
        'node-registration-tokens',
        'POST',
        {
          displayName: row.name,
          ownership:
            row.ownerOrganizationId === undefined
              ? { ownerType: 'PERSONAL', ownerUserId: row.userId }
              : { ownerType: 'ORGANIZATION', ownerOrganizationId: row.ownerOrganizationId }
        },
        csrfToken
      );
      if (typeof token !== 'string' || !token) throw Error('TOKEN_MISSING');
      return token;
    },
    async online(row, registeredId) {
      const request = api(row.server);
      const deadline = Date.now() + 60000;
      do {
        const nodeId = await registeredId();
        if (nodeId) {
          const { nodes } = await request('nodes');
          if (
            nodes.some(
              (n: { id: string; connected: boolean }) => n.id === nodeId && n.connected === true
            )
          ) {
            await checkAccount(request, row.userId);
            return true;
          }
        }
        await wait(1200);
      } while (Date.now() < deadline);
      return false;
    },
    async remove(row) {
      if (!row.nodeId || !/^[-\w]+$/.test(row.nodeId)) throw Error('INVALID_NODE');
      const request = api(row.server);
      const { csrfToken } = await request('auth/csrf', 'POST', {});
      await checkAccount(request, row.userId);
      await request('nodes/' + row.nodeId, 'DELETE', undefined, csrfToken);
    }
  };
}
