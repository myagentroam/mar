import type { MiniAppStoreChange } from '../../../packages/web-core/src/service/mini-apps/mini-app-live-client.js';
/** Only the SDK calls evaluated inside a loaded test frame, not the host window. */
export type MiniAppFrame = typeof window & {
  mar: {
    app: {
      open(input: { path: string }): Promise<unknown>;
      context: { get(): Promise<{ theme: unknown }> };
      config: { get(key: string): Promise<unknown> };
      agent: { get(key: string): Promise<unknown> };
      store: {
        batch(ops: unknown[]): Promise<unknown[]>;
        watch(prefix: string, receive: (event: MiniAppStoreChange) => void): () => void;
        get(key: string): Promise<{ revision: number; value: unknown; exists: boolean }>;
        set(
          key: string,
          value: unknown,
          options: { ifRevision: number }
        ): Promise<{ revision: number }>;
        delete(key: string, options: { ifRevision: number }): Promise<{ revision: number }>;
        list(
          prefix: string,
          options: { includeValues: boolean }
        ): Promise<{ items: { value: unknown }[] }>;
      };
      ui: {
        toast(input: Record<string, unknown>): Promise<unknown>;
        actionSheet(input: Record<string, unknown>): Promise<unknown>;
        prompt(input: Record<string, unknown>): Promise<unknown>;
        confirm(input: Record<string, unknown>): Promise<boolean>;
      };
    };
  };
};
import { createMiniAppRuntimeLeases } from '../../../packages/server-core/src/mini-apps/mini-app-runtime-leases.js';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { registerMiniAppResourceRoutes } from '../../../packages/server-core/src/mini-apps/mini-app-resource-routes.js';

/** Only admission and snapshot storage are fixtures. Serve real HTTP response headers and SDK. */
export async function startMiniAppFixture({ image = false } = {}) {
  const requireServer = createRequire(resolve('packages/server-core/package.json'));
  const app = requireServer('fastify')();
  const [bundle, sdk] = await Promise.all([
    build({
      entryPoints: ['packages/web-core/test/e2e/mini-app-runtime-app.ts'],
      bundle: true,
      write: false,
      loader: { '.css': 'text' },
      platform: 'browser'
    }),
    readFile('mar-web-console/public/mini-app-sdk.js')
  ]);
  const files = new Map(
    Object.entries({
      'index.html': `<!doctype html><html><body><textarea disabled></textarea><script type="module" src="./js/start.js"></script>${image ? '<img src="slow.png">' : ''}</body></html>`,
      'js/start.js': `import {key} from './key.js';const input=document.querySelector('textarea');const data=await fetch('./data.json').then(r=>r.json());input.value=(await mar.app.local.get(key))?.value??data.initial;input.oninput=()=>mar.app.local.set(key,input.value).catch(error=>input.dataset.failure=error.code);input.disabled=false;`,
      'js/key.js': `export const key='draft/notes'`,
      'data.json': '{"initial":"empty"}',
      'lazy.js': `export default 'V1'`
    })
  );
  let clock = 0;
  const runs = createMiniAppRuntimeLeases({
    now: () => clock,
    authorize: async () => true,
    read: async (_, path) => {
      const content = files.get(path);
      return content === undefined ? undefined : Buffer.from(content);
    }
  });
  const run = runs.open({
    appId: 'app',
    userId: 1,
    snapshotId: 'v1',
    chat: false,
    entry: 'index.html',
    source: 'published',
    sessionHash: 'fixture'
  });
  const base = '/api/experimental/app-resources/' + run.resourceId + '/';
  registerMiniAppResourceRoutes(app, runs.resource);
  app.get(
    '/',
    () =>
      new Response(
        '<!doctype html><button>Open</button><button>Close</button><main data-bridge="' +
          run.bridgeId +
          '" data-entry="' +
          base +
          'index.html"></main><script src="/host.js"></script>',
        { headers: { 'content-type': 'text/html' } }
      )
  );
  app.get(
    '/host.js',
    () =>
      new Response(bundle.outputFiles[0]!.text, { headers: { 'content-type': 'text/javascript' } })
  );
  app.get(
    '/mini-app-sdk.js',
    () => new Response(sdk.toString(), { headers: { 'content-type': 'text/javascript' } })
  );
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    url,
    base: url + base,
    async renew() {
      clock = 490000;
      await runs.renew(run.runtimeId, run.credential);
      clock = 610000;
    },
    revoke() {
      runs.revoke(() => true);
    },
    close: async () => {
      await app.close();
    }
  };
}
