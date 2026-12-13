import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectorCredentialIpcService } from '../../src/connectors/credential-ipc-service.js';

let ipc: ConnectorCredentialIpcService;
beforeEach(() => {
  ipc = new ConnectorCredentialIpcService();
});
afterEach(() => ipc.close());
function get(handle: string, path = '/credentials/x', signal?: AbortSignal) {
  return fetch(`${ipc.endpoint}${path}`, {
    headers: { authorization: `Bearer ${handle}` },
    ...(signal ? { signal } : {})
  });
}
const fixture = {
  config: { voice: 'fixture' },
  allowedNames: ['x'],
  resolve: async () => ({ type: 'API_KEY' as const, value: 'fixture-only' })
};
it('serves one named credential per request via loopback HTTP, not a credential directory', async () => {
  const [a, b] = await Promise.all([
    ipc.register(fixture),
    ipc.register({ ...fixture, resolve: async () => ({ type: 'API_KEY', value: 'other' }) })
  ]);
  expect(ipc.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect(await (await get(a.handle, '/config')).json()).toEqual(fixture.config);
  const response = await get(a.handle);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.text()).toBe('fixture-only');
  for (const path of ['/credentials/other', '/credentials', '/credentials/x?name=y'])
    expect((await get(a.handle, path)).ok).toBe(false);
  await a.release();
  expect((await get(a.handle)).ok).toBe(false);
  expect(await (await get(b.handle)).text()).toBe('other');
});
it.runIf(process.platform === 'linux')(
  'allows plain Python and shell scripts to read a named value without a project client',
  async () => {
    const { handle } = await ipc.register(fixture);
    const env = {
      ...process.env,
      NODE_CONNECTOR_ENDPOINT: ipc.endpoint,
      NODE_CONNECTOR_DEMO_HANDLE: handle
    };
    const run = promisify(execFile);
    const python = `import os,urllib.request as u\nreq=u.Request(os.environ['NODE_CONNECTOR_ENDPOINT']+'/credentials/x',headers={'Authorization':'Bearer '+os.environ['NODE_CONNECTOR_DEMO_HANDLE']})\nassert u.urlopen(req).read()==b'fixture-only'`;
    const shell = `key=$(curl -fsS --noproxy '*' -H "Authorization: Bearer $NODE_CONNECTOR_DEMO_HANDLE" "$NODE_CONNECTOR_ENDPOINT/credentials/x") && test "$key" = fixture-only`;
    for (const [command, code] of [
      ['python3', python],
      ['sh', shell]
    ] as const)
      expect((await run(command, ['-c', code], { env })).stdout).toBe('');
  }
);
it('aborts only an abandoned request, and rejects a late credential after release', async () => {
  const signals: AbortSignal[] = [];
  const pending = Promise.withResolvers<{ type: 'API_KEY'; value: string }>();
  const a = await ipc.register({
    ...fixture,
    resolve: async (_, signal) => {
      signals.push(signal);
      return pending.promise;
    }
  });
  const abort = new AbortController();
  const gone = get(a.handle, undefined, abort.signal).catch(() => undefined);
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  abort.abort();
  await gone;
  await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
  const late = get(a.handle);
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  await a.release();
  pending.resolve({ type: 'API_KEY', value: 'late' });
  const result = await late;
  expect(result.ok).toBe(false);
  expect(await result.text()).not.toContain('late');
  expect(signals[1]?.aborted).toBe(true);
});
it('closes a listener racing first registration', async () => {
  const first = ipc.register(fixture);
  const close = ipc.close();
  await expect(first).rejects.toThrow('CONNECTOR_CREDENTIAL_SERVICE_CLOSED');
  await close;
  expect(ipc.endpoint).toBeUndefined();
});
