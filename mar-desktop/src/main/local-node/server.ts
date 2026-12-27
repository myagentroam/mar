import type { Session } from 'electron';
import { setTimeout as wait } from 'node:timers/promises';
import type { Instance, InstallOwners, OwnerOption } from '../../local-node.ts';
import { serverRoot } from '../policy.ts';
import { bindRegistration, RegistrationReadOnly, type Platform } from './manager.ts';

/** Keep the authenticated session inside the host. Neither renderer receives the grant. */
export function registration(
  current: () => { address: string; session?: Session },
  status: Platform['task']
): Pick<Platform, 'checkOrganization' | 'token' | 'account' | 'online' | 'remove'> & {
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
      if (!response.ok)
        throw Object.assign(Error('SERVER_REQUEST_FAILED'), { status: response.status });
      const data = response.status === 204 ? {} : await response.json();
      if (method === 'GET') checkContext();
      return data;
    };
  }
  async function directory(request: ReturnType<typeof api>) {
    const { organizations } = await request('organizations');
    if (!Array.isArray(organizations)) throw Error('INVALID_DIRECTORY');
    return organizations;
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
  async function account(server: string) {
    const request = api(server);
    const user = await identity(request);
    const { serverVersion } = await request('workbench-capabilities');
    return {
      userId: user.userId,
      username: user.username,
      version: serverVersion,
      managementWritable: user.managementWritable
    };
  }
  async function mutation(row: Instance, path: string, body?: object) {
    const request = api(row.server);
    const { csrfToken } = await request('auth/csrf', 'POST', {});
    if ((await request('auth/me')).userId !== row.userId) throw Error('ACCOUNT_CHANGED');
    return request(path, body ? 'POST' : 'DELETE', body, csrfToken);
  }
  return {
    account,
    async owners(server) {
      const request = api(server);
      const user = await identity(request);
      if (user.managementWritable === false) throw new RegistrationReadOnly();
      const result: InstallOwners = {
        userId: user.userId,
        username: user.username,
        organizations: []
      };
      if (user.edition !== 'ENTERPRISE' || !['ADMIN', 'ORG_ADMIN'].includes(user.role))
        return result;
      // The server scopes the directory to the actor. A subtree root may have an invisible parent.
      try {
        const organizations = await directory(request);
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
        throw Error('ACCOUNT_CHANGED');
      return result;
    },
    async checkOrganization(row) {
      const organizations = await directory(api(row.server));
      if (!organizations.some(({ id }) => id === row.ownerOrganizationId))
        throw Error('ORGANIZATION_UNAVAILABLE');
    },
    async token(row) {
      const { token } = await mutation(row, 'node-registration-tokens', {
        displayName: row.name,
        ownership:
          row.ownerOrganizationId === undefined
            ? { ownerType: 'PERSONAL', ownerUserId: row.userId }
            : { ownerType: 'ORGANIZATION', ownerOrganizationId: row.ownerOrganizationId }
      });
      if (typeof token !== 'string' || !token) throw Error('TOKEN_MISSING');
      return token;
    },
    async online(row) {
      const request = api(row.server);
      const deadline = Date.now() + 60000;
      do {
        const fact = await status(row, 'status');
        if (fact.nodeId) {
          bindRegistration(row, fact);
          const { nodes } = await request('nodes');
          if (
            nodes.some(
              (n: { id: string; connected: boolean }) =>
                n.id === fact.nodeId && n.connected === true
            )
          ) {
            if ((await request('auth/me')).userId !== row.userId) throw Error('ACCOUNT_CHANGED');
            return true;
          }
        }
        await wait(1200);
      } while (Date.now() < deadline);
      return false;
    },
    async remove(row) {
      if (!row.nodeId || !/^[-\w]+$/.test(row.nodeId)) throw Error('INVALID_NODE');
      await mutation(row, 'nodes/' + row.nodeId);
    }
  };
}
