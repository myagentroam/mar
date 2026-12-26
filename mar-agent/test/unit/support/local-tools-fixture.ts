import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { LocalAgentHost } from '../../../src/host.js';
import { LocalWorkspaceTools } from '../../support/local-workspace-tools.js';

export const roots: string[] = [];
const workspaceTools: LocalWorkspaceTools[] = [];

export const processHosts: LocalAgentHost[] = [];
afterEach(async () => {
  const cleanup = await Promise.allSettled([
    ...workspaceTools.splice(0).map((tools) => tools.dispose()),
    ...processHosts.splice(0).map((host) => host.dispose())
  ]);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  const failure = cleanup.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
});

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mar-agent-tools-'));
  roots.push(root);
  const tools = new LocalWorkspaceTools(root);
  workspaceTools.push(tools);
  return { root, tools };
}

export async function readdirWithoutTemporaryFiles(root: string) {
  return (await readdir(root)).filter((name) => !name.includes('.mar-patch-'));
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
