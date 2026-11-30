import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Owns the per-launch help snapshot and both development listeners. The VitePress
// authoring server is separate; the app only proxies the built help pages.
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Start the web console with pnpm dev.');

const viteCli = fileURLToPath(new URL('./bin/vite.js', import.meta.resolve('vite/package.json')));
// Keep Vite's browser-facing optimized dependencies outside the /docs/ proxy.
const runsRoot = resolve('node_modules/.cache/mar-web-dev');
const children = new Map();
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children.keys()) child.kill('SIGTERM');
};

function start(args, { env = process.env, ipc = false } = {}) {
  const child = spawn(process.execPath, args, {
    env,
    stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit'
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 || stopping) resolve();
      else reject(new Error(`Development process exited (${signal ?? code ?? 1}).`));
    });
  }).finally(() => children.delete(child));
  children.set(child, done);
  return { child, done };
}

let snapshot;
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await mkdir(runsRoot, { recursive: true });
  snapshot = await mkdtemp(join(runsRoot, 'run-'));
  if (!stopping) await start([pnpm, 'run', 'docs:assets']).done;
  if (!stopping) await start([pnpm, 'run', 'docs:validate']).done;
  if (!stopping) {
    // Keep Vite's preview shutdown handler in a child so this launcher always cleans up.
    const help = start([resolve('scripts/dev-docs.mjs'), snapshot], { ipc: true });
    const port = await Promise.race([
      once(help.child, 'message').then(([port]) => port),
      help.done.then(() => {
        if (!stopping) throw new Error('Development help exited before it was ready.');
      })
    ]);
    if (!stopping) {
      const app = start([viteCli, ...process.argv.slice(2)], {
        env: {
          ...process.env,
          MAR_DOCS_PREVIEW_PORT: String(port),
          MAR_WEB_DEV_CACHE_DIR: join(snapshot, 'app-cache')
        }
      });
      await Promise.race([
        app.done,
        help.done.then(() => {
          if (!stopping) throw new Error('Development help stopped while the app was running.');
        })
      ]);
    }
  }
} finally {
  stop();
  await Promise.allSettled(children.values());
  if (snapshot) await rm(snapshot, { recursive: true, force: true });
}
