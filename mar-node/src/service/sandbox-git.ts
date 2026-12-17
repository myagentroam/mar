import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { nodeLog } from '../operational.js';
import { GitExecutionService, type SandboxGitLayout } from './git-execution-service.js';

const root = '/mar-git';
const node =
  resolve(process.execPath, '../..') === '/usr' ? '/usr/bin/node' : '/runtime/node/bin/node';

/** Expose just the self-contained Git helpers, never the Node installation or its credentials. */
async function installHelpers(directory: string) {
  await mkdir(join(directory, 'workspace'));
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  for (const name of ['git-execution-helper', 'git-askpass', 'workspace/git-credential-client']) {
    const destination = join(directory, name + '.js');
    const source = new URL('../' + name, import.meta.url);
    if (import.meta.url.endsWith('.ts')) {
      const code = await readFile(new URL(source.href + '.ts'), 'utf8');
      await writeFile(destination, stripTypeScriptTypes(code));
    } else await copyFile(new URL(source.href + '.js'), destination);
  }
}

/** A private broker and read-only mount per Run. The socket also works without IP networking. */
export async function acquireSandboxGit(
  userId: number,
  configuration: unknown,
  environment: Readonly<Record<string, string>>,
  transientRoot: string
) {
  // The conversation store removes abandoned transient directories on restart. Bind via
  // the directory descriptor because its full path can exceed Linux's Unix socket limit.
  const runRoot = await mkdtemp(join(transientRoot, 'git-'));
  const directory = join(runRoot, 'mount');
  const handle = await mkdir(directory)
    .then(() => open(directory, 'r'))
    .catch(async (error) => {
      await rm(runRoot, { recursive: true, force: true });
      throw error;
    });
  const sandbox: SandboxGitLayout = {
    directory,
    socket: `/proc/self/fd/${handle.fd}/broker.sock`,
    endpoint: 'unix:' + root + '/broker.sock',
    helper: `${node} ${root}/git-execution-helper.js`,
    askpassImport: `--import file://${root}/git-askpass.js`,
    logicalPath: (file) => join(root, relative(directory, file))
  };
  const service = new GitExecutionService({ sandbox });
  const dispose = async () => {
    try {
      await service.close();
    } finally {
      await Promise.all([handle.close(), rm(runRoot, { recursive: true, force: true })]);
    }
  };
  // Cleanup errors must not replace the result of an accepted Run. The store retries on restart.
  const close = () =>
    dispose().catch(() =>
      nodeLog('git.sandbox.cleanup.failed', { code: 'GIT_SANDBOX_CLEANUP_FAILED' })
    );
  try {
    const lease = await service.acquire(userId, configuration, environment);
    await installHelpers(directory);
    const wrapper = join(directory, 'git');
    await writeFile(
      wrapper,
      `#!/bin/sh\nexport MAR_GIT_BINARY=/usr/bin/git\nexec ${sandbox.helper} invoke "$@"\n`,
      { mode: 0o700 }
    );
    return {
      environment: lease.environment,
      profile: {
        mount: { source: directory, destination: root, access: 'READ_ONLY' as const },
        command: { name: 'git', source: wrapper }
      },
      async close() {
        lease.release();
        await close();
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}
