import { normalizeNodeUpgradeRegistry } from '@myagentroam/protocol';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, win32 } from 'node:path';
import { nodeLog, platformCliInvocation } from '../operational.js';
import { safeErrorCode } from '../util/safe-error.js';
import type { SupervisorHandoff } from './supervised-node-child.js';
import { runInstallProcess } from './supervisor-install-process.js';
import { loadSupervisorVersion, STABLE_VERSION, type Activation } from './supervisor-version.js';

/** Desktop starts the Supervisor with its private executable. Only package installers
 * use that runtime on PATH; never mutate process.env inherited by workspaces. */
export function managedInstaller(command: string, inherited: NodeJS.ProcessEnv) {
  const directory = win32.dirname(command),
    root = win32.dirname(directory);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(inherited).filter(
      ([key]) => !/^(path$|npm_|node_|ffmpeg_|playwright_)/iu.test(key)
    )
  );
  env.PATH = [
    directory,
    win32.join(inherited.SystemRoot ?? 'C:\\Windows', 'System32'),
    inherited.SystemRoot ?? 'C:\\Windows'
  ].join(';');
  const browsers = win32.join(root, 'browsers');
  if (inherited.PLAYWRIGHT_BROWSERS_PATH === browsers) {
    // Desktop moves staged packages after installation, invalidating Playwright's path-based GC links.
    env.PLAYWRIGHT_BROWSERS_PATH = browsers;
    env.PLAYWRIGHT_SKIP_BROWSER_GC = '1';
  }
  env.npm_config_cache = win32.join(root, 'npm-cache');
  env.npm_config_userconfig = win32.join(root, 'managed.npmrc');
  env.npm_config_globalconfig = win32.join(root, 'global.npmrc');
  return { command, cli: win32.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'), env };
}

/** Owns one isolated install and its commit point. Only the child loop may restart a Node. */
export async function installNodeVersion(
  currentEntrypoint: string,
  dataDirectory: string,
  requestPath: string,
  handoff: SupervisorHandoff | undefined,
  reporter: Activation['reporter'],
  stopSignal: AbortSignal
): Promise<Activation | 'stop' | 'resume'> {
  let stopping = false;
  let disposable: string | undefined;
  let switched: Activation | undefined;
  let pendingPid: number | undefined;
  const attemptId = handoff?.attemptId;
  const activePath = resolve(dataDirectory, 'node-active-entrypoint');

  let failureStage = 'VALIDATE_REQUEST';
  let failureExitCode: number | null | undefined;
  try {
    const request = JSON.parse(await readFile(requestPath, 'utf8')) as Record<string, unknown>;
    // Exit code 75 alone only authorizes an untracked request. Preserve the journal
    // for reconciliation if a tracked handoff was interrupted or already consumed.
    if (!handoff && request.attemptId !== undefined) {
      nodeLog('node.supervisor.upgrade-handoff-missing', {
        code: 'NODE_UPGRADE_HANDOFF_UNAVAILABLE'
      });
      return 'resume';
    }
    const registry = normalizeNodeUpgradeRegistry(request.npmRegistry);
    if (request.npmRegistry !== undefined && !registry)
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    const targetVersion = request['targetVersion'];
    if (
      request['schemaVersion'] !== 1 ||
      typeof targetVersion !== 'string' ||
      !STABLE_VERSION.test(targetVersion)
    )
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    // The journal is read again after child exit. Never install from a different source than the IPC handoff.
    if (
      handoff &&
      (targetVersion !== handoff.targetVersion ||
        request.attemptId !== attemptId ||
        request.npmRegistry !== handoff.npmRegistry)
    )
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    // A late installer can only write its own candidate, never the active version or a retry.
    const prefix = resolve(
      dataDirectory,
      'node-versions',
      targetVersion,
      attemptId ?? `local-${randomUUID()}`
    );
    const nextEntrypoint = resolve(
      prefix,
      'node_modules',
      '@myagentroam',
      'node',
      'dist',
      'main.js'
    );
    const installDeadline = Date.now() + 20 * 60_000;
    if (attemptId) reporter?.update({ attemptId, step: 'INSTALLING' });
    failureStage = 'PREPARE_INSTALL_DIRECTORY';
    await mkdir(dirname(prefix), { recursive: true, mode: 0o700 });
    // Exclusive creation makes this attempt the sole owner of failure cleanup.
    await mkdir(prefix, { mode: 0o700 });
    disposable = prefix;
    const runtime =
      process.platform === 'win32' && process.argv.includes('--private-runtime')
        ? managedInstaller(process.execPath, process.env)
        : undefined;
    // Apply the scoped override after the private Windows environment is constructed.
    const baseEnv = runtime?.env ?? process.env;
    const npmEnv = registry
      ? {
          ...Object.fromEntries(
            Object.entries(baseEnv).filter(
              ([key]) => !/^npm_config_(?:@myagentroam:)?registry$/iu.test(key)
            )
          ),
          npm_config_registry: registry,
          'npm_config_@myagentroam:registry': registry
        }
      : baseEnv;
    const npm = (args: string[]) =>
      runtime
        ? { command: runtime.command, args: [runtime.cli, ...args] }
        : platformCliInvocation('npm', args);
    const install = async (
      stage: string,
      command: string,
      args: readonly string[],
      failure: string,
      inherit = false,
      env = npmEnv
    ) => {
      failureStage = stage;
      failureExitCode = undefined;
      const result = await runInstallProcess(
        command,
        args,
        inherit,
        installDeadline,
        stopSignal,
        async (pid) => {
          await writeResult(dataDirectory, {
            state: 'INSTALLING',
            ...(attemptId ? { attemptId } : { entrypoint: nextEntrypoint }),
            targetVersion,
            pid,
            updatedAt: Date.now()
          }).catch(logWriteFailure);
        },
        env
      );
      failureExitCode = result.code;
      stopping = result.signalled || stopSignal.aborted;
      if (result.reclaimFailed) {
        disposable = undefined;
        pendingPid = result.pid;
        throw new Error('NODE_UPGRADE_INSTALL_RECLAIM_FAILED');
      }
      if (stopping) throw new Error('NODE_UPGRADE_INSTALL_INTERRUPTED');
      if (result.timedOut) throw new Error('NODE_UPGRADE_INSTALL_TIMEOUT');
      if (result.code !== 0) throw new Error(failure);
    };
    const invocation = npm([
      'install',
      '--prefix',
      prefix,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `@myagentroam/node@${targetVersion}`
    ]);
    await install(
      'NPM_INSTALL',
      invocation.command,
      invocation.args,
      'NODE_UPGRADE_INSTALL_FAILED'
    );
    const rebuild = npm(['rebuild', '--prefix', prefix, 'node-pty']);
    await install(
      'NATIVE_REBUILD',
      rebuild.command,
      rebuild.args,
      'NODE_UPGRADE_NATIVE_REBUILD_FAILED'
    );
    await install(
      'BROWSER_INSTALL',
      process.execPath,
      [
        resolve(
          prefix,
          'node_modules',
          '@myagentroam',
          'node',
          'scripts',
          'install-web-browser.mjs'
        )
      ],
      'NODE_UPGRADE_BROWSER_INSTALL_FAILED',
      true,
      { ...(runtime?.env ?? process.env), MAR_NODE_PREVIOUS_ENTRYPOINT: currentEntrypoint }
    );
    failureStage = 'ENTRYPOINT_SWITCH';
    failureExitCode = undefined;
    await access(nextEntrypoint);
    const run = await loadSupervisorVersion(nextEntrypoint, targetVersion);
    if (stopSignal.aborted) {
      stopping = true;
      throw new Error('NODE_UPGRADE_INSTALL_INTERRUPTED');
    }
    if (Date.now() >= installDeadline) throw new Error('NODE_UPGRADE_INSTALL_TIMEOUT');
    await writeAtomic(activePath, `${nextEntrypoint}\n`);
    switched = {
      entrypoint: nextEntrypoint,
      run,
      ...(attemptId ? { attemptId } : {}),
      ...(reporter ? { reporter } : {})
    };
    if (attemptId) {
      reporter?.update({
        attemptId,
        step: 'WAITING_FOR_ONLINE',
        result: 'INSTALLED'
      });
    }
    await writeResult(dataDirectory, {
      state: 'SUCCEEDED',
      attemptId,
      targetVersion,
      updatedAt: Date.now()
    });
  } catch (error) {
    if (switched) {
      logWriteFailure();
    } else {
      if (disposable) {
        // Large removes must not delay resuming the source process.
        void rm(disposable, { recursive: true, force: true }).catch(() =>
          nodeLog('node.supervisor.version-cleanup-failed', {})
        );
      }
      const errorCode = safeErrorCode(error, 'NODE_UPGRADE_INSTALL_FAILED');
      if (attemptId)
        await reporter?.finish({
          attemptId,
          step: 'INSTALLING',
          result: 'FAILED',
          ...(pendingPid !== undefined ? {} : { operationEnded: true }),
          failure: {
            code: errorCode,
            message: 'The Node upgrade could not be installed.',
            step: 'INSTALLING',
            kind: 'INSTALL',
            details: `Stage: ${failureStage}${failureExitCode == null ? '' : `; exit code: ${failureExitCode}`}`
          }
        });

      try {
        await writeResult(dataDirectory, {
          state: 'FAILED',
          attemptId,
          targetVersion: handoff?.targetVersion,
          pid: pendingPid,
          errorCode,
          updatedAt: Date.now()
        });
      } catch {
        logWriteFailure();
      }
    }
  }
  try {
    await rm(requestPath, { force: true });
  } catch {
    nodeLog('node.supervisor.upgrade-request-cleanup-failed', {
      code: 'NODE_UPGRADE_REQUEST_CLEANUP_FAILED'
    });
  }
  return switched ?? (stopping ? 'stop' : 'resume');
}

function logWriteFailure(): void {
  nodeLog('node.supervisor.upgrade-result-write-failed', {
    code: 'NODE_UPGRADE_RESULT_WRITE_FAILED'
  });
}
async function writeResult(directory: string, result: Record<string, unknown>): Promise<void> {
  await writeAtomic(resolve(directory, 'upgrade-result.json'), `${JSON.stringify(result)}\n`);
}

async function writeAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}
