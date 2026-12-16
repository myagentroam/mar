import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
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

// Let OpenSSH match hashed hosts, wildcard CAs and revocations. Never publish the Node's
// host inventory, other aliases on a matching line or the operator's comments to a template.
async function projectKnownHosts(
  snapshot: string,
  host: string,
  port: number,
  destination: string
) {
  const hostname = host.replace(/^\[(.*)\]$/u, '$1');
  const target = port === 22 ? hostname : `[${hostname}]:${port}`;
  if (/[,!|]/u.test(hostname)) throw new Error('GIT_CONFIGURATION_INVALID');
  const { stdout } = await promisify(execFile)('ssh-keygen', ['-F', target, '-f', snapshot], {
    timeout: 5000
  }).catch((error: NodeJS.ErrnoException) => {
    // No match: leave an empty trust store. SSH still enforces strict verification.
    if (Number(error.code) === 1) return { stdout: '' };
    throw new Error('GIT_SSH_TRUST_UNAVAILABLE');
  });
  const records = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const fields = line.trim().split(/\s+/u);
    const marker = fields[0]?.startsWith('@') ? fields.shift() + ' ' : '';
    const [, algorithm, key] = fields;
    if (!algorithm || !key) throw new Error('GIT_SSH_TRUST_UNAVAILABLE');
    records.push(`${marker}${target} ${algorithm} ${key}\n`);
  }
  await writeFile(destination, records.join(''), { mode: 0o600, flag: 'wx' });
}

export type SandboxGitMount = Awaited<ReturnType<typeof acquireSandboxGit>>['profile'];

/** A private broker and read-only mount per Run. The socket also works without IP networking. */
export async function acquireSandboxGit(
  userId: number,
  configuration: unknown,
  environment: Readonly<Record<string, string>>,
  transientRoot: string,
  knownHostsFile = join(homedir(), '.ssh', 'known_hosts')
) {
  // The conversation store removes abandoned transient directories on restart. Bind via
  // the directory descriptor because its full path can exceed Linux's Unix socket limit.
  const runRoot = await mkdtemp(join(transientRoot, 'git-'));
  const snapshot = join(runRoot, 'known_hosts');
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
    prepareKnownHosts: (host, port, destination) =>
      projectKnownHosts(snapshot, host, port, destination),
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
    if (lease.environment.MAR_GIT_SSH_COMMAND) {
      await copyFile(knownHostsFile, snapshot).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return writeFile(snapshot, '');
      });
    }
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
