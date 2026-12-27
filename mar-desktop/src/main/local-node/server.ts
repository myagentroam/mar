import type { Session } from 'electron';
import { setTimeout as wait } from 'node:timers/promises';
import type { Instance } from '../../local-node.ts';
import { serverRoot } from '../policy.ts';
import { bindRegistration, type Platform } from './manager.ts';

/** Keep the authenticated session inside the host. Neither renderer receives the grant. */
export function registration(
  current: () => { address: string; session?: Session },
  status: Platform['task']
): Pick<Platform, 'token' | 'account' | 'online' | 'remove'> {
  function api(server: string) {
    const { address, session } = current();
    if (!session || !address || serverRoot(address).href !== server) throw Error('WRONG_SERVER');
    return async (path: string, method = 'GET', body?: object, csrf?: string) => {
      if (current().session !== session) throw Error('SESSION_CHANGED');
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
      return response.status === 204 ? {} : await response.json();
    };
  }
  async function account(server: string) {
    const request = api(server);
    const user = await request('auth/me');
    if (
      !Number.isSafeInteger(user.userId) ||
      user.mustChangePassword ||
      typeof user.username !== 'string'
    )
      throw Error('LOGIN_REQUIRED');
    const { serverVersion } = await request('workbench-capabilities');
    return { userId: user.userId, username: user.username, version: serverVersion };
  }
  async function mutation(row: Instance, path: string, body?: object) {
    const request = api(row.server);
    const { csrfToken } = await request('auth/csrf', 'POST', {});
    if ((await request('auth/me')).userId !== row.userId) throw Error('ACCOUNT_CHANGED');
    return request(path, body ? 'POST' : 'DELETE', body, csrfToken);
  }
  return {
    account,
    async token(row) {
      const { token } = await mutation(row, 'node-registration-tokens', {
        displayName: row.name,
        ownership: { ownerType: 'PERSONAL', ownerUserId: row.userId }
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
