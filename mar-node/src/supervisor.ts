import nodePackage from '../package.json' with { type: 'json' };
import { pruneNodeVersions } from './service/supervisor-version-retention.js';
import { installNodeVersion } from './service/supervisor-installation.js';
import {
  loadSupervisorVersion,
  older,
  INSTALLATION_ID,
  STABLE_VERSION,
  type Activation
} from './service/supervisor-version.js';
import { access, readFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { loadNodeConfig, nodeDatabasePath } from './config.js';
import { nodeLog } from './operational.js';
import { nodeUpgradeRequestPath } from './service/node-upgrade-coordinator.js';
import { NODE_OWNER_CONFLICT_EXIT_CODE } from './node-process-lock.js';
import { runSupervisedNodeChild } from './service/supervised-node-child.js';
import { NodeUpgradeReporter } from './service/node-upgrade-reporter.js';
import { configureNodeLog } from './rotating-log.js';

const UPGRADE_EXIT_CODE = 75;
export const supervisorVersion = nodePackage.version;

/** Stable command boundary. Only one version owns the child loop at a time. */
export async function superviseNode(
  configPath: string,
  bootstrapEntrypoint: string
): Promise<void> {
  const stop = new AbortController();
  let ownerDisconnected = false;
  const onMessage = (message: unknown): void => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'node-quick-start-stop'
    )
      stop.abort();
  };
  process.on('message', onMessage);
  const onOwnerDisconnect = () => {
    ownerDisconnected = true;
    process.exitCode = 1;
    stop.abort();
  };
  if (process.env['MAR_QUICK_START_OWNER'] === '1') process.once('disconnect', onOwnerDisconnect);
  try {
    const directory = dirname(nodeDatabasePath(await loadNodeConfig(configPath), configPath));
    const entrypoint =
      process.env['MAR_QUICK_START_OWNER'] === '1'
        ? bootstrapEntrypoint
        : await readActiveEntrypoint(
            resolve(directory, 'node-active-entrypoint'),
            bootstrapEntrypoint
          );
    let active: Activation | void = { run: runSupervisor, entrypoint };
    // Older active versions have no attempt directory or loadable Supervisor contract.
    const [version, installation] = relative(resolve(directory, 'node-versions'), entrypoint).split(
      sep
    );
    // A Desktop repair replaces only the bootstrap. An old activation must not
    // hand control back to a Supervisor that still requires system npm.
    if (
      process.argv.includes('--private-runtime') &&
      entrypoint !== bootstrapEntrypoint &&
      (!version || !STABLE_VERSION.test(version) || older(version, '0.20.10'))
    ) {
      active = { run: runSupervisor, entrypoint: bootstrapEntrypoint };
    } else if (
      entrypoint !== bootstrapEntrypoint &&
      version &&
      STABLE_VERSION.test(version) &&
      installation &&
      INSTALLATION_ID.test(installation)
    ) {
      active = {
        run: await loadSupervisorVersion(entrypoint, version),
        entrypoint,
        ...(installation.startsWith('local-') ? {} : { attemptId: installation })
      };
    }
    while (active && !stop.signal.aborted)
      active = await active.run(configPath, active, stop.signal);
    active?.reporter?.stop();
  } finally {
    if (ownerDisconnected) process.exitCode = 1;
    process.off('message', onMessage);
    process.off('disconnect', onOwnerDisconnect);
  }
}

/** Version-owned supervision. A successful switch transfers the live reporter to the next loop. */
export async function runSupervisor(
  configPath: string,
  active: Activation,
  stopSignal: AbortSignal
): Promise<Activation | void> {
  const config = await loadNodeConfig(configPath);
  const dataDirectory = dirname(nodeDatabasePath(config, configPath));
  const { entrypoint } = active;
  configureNodeLog(dataDirectory);
  let reporter = active.reporter;
  let awaitingOnline = active.attemptId;
  let previous = active.previousEntrypoint;
  for (;;) {
    if (stopSignal.aborted) return;
    const requestPath = nodeUpgradeRequestPath(nodeDatabasePath(config, configPath));
    let reportingIdentity: { serverUrl: string; nodeId: string } | undefined;
    const childResult = await runSupervisedNodeChild(
      entrypoint,
      configPath,
      async (handoff) => {
        if (process.env['MAR_QUICK_START_OWNER'] === '1') return false;
        const currentConfig = await loadNodeConfig(configPath);
        if (
          currentConfig.nodeId === undefined ||
          !STABLE_VERSION.test(handoff.targetVersion) ||
          !/^[0-9a-f-]{36}$/u.test(handoff.attemptId) ||
          !/^[A-Za-z0-9_-]{43}$/u.test(handoff.credential)
        )
          return false;
        const request = JSON.parse(await readFile(requestPath, 'utf8')) as Record<string, unknown>;
        const matches =
          request['schemaVersion'] === 1 &&
          request['attemptId'] === handoff.attemptId &&
          request['targetVersion'] === handoff.targetVersion &&
          request['npmRegistry'] === handoff.npmRegistry;
        if (matches)
          reportingIdentity = { serverUrl: currentConfig.serverUrl, nodeId: currentConfig.nodeId };
        return matches;
      },
      (handoff) => {
        if (reportingIdentity === undefined) throw new Error('NODE_UPGRADE_HANDOFF_UNAVAILABLE');
        const next = new NodeUpgradeReporter(
          reportingIdentity.serverUrl,
          reportingIdentity.nodeId,
          handoff.credential
        );
        reporter?.stop();
        reporter = next;
        next.update({ attemptId: handoff.attemptId, step: 'CLOSING_NODE' });
      },
      awaitingOnline,
      stopSignal,
      supervisorVersion,
      () => {
        if (!previous) return;
        // The child supplies no paths. Only the first authenticated activation can prune.
        void pruneNodeVersions(dataDirectory, entrypoint, previous, process.argv[1]);
        previous = undefined;
      }
    );
    if (childResult.signalled) {
      reporter?.stop();
      process.exitCode =
        childResult.forced || childResult.reclaimFailed ? 1 : (childResult.code ?? 1);
      return;
    }
    if (stopSignal.aborted) return;
    if (childResult.reclaimFailed) {
      if (childResult.handoff !== undefined)
        await reporter?.finish({
          attemptId: childResult.handoff.attemptId,
          step: 'CLOSING_NODE',
          result: 'FAILED',
          failure: {
            code: 'NODE_UPGRADE_RECLAIM_FAILED',
            message: 'The old Node process could not be stopped.',
            step: 'CLOSING_NODE',
            kind: 'INSTALL'
          }
        });
      process.exitCode = 1;
      return;
    }
    if (childResult.forced)
      nodeLog('node.supervisor.upgrade-old-node-reclaimed', {
        code: 'NODE_UPGRADE_EXIT_TIMEOUT_RECLAIMED'
      });
    const code = childResult.code;
    if (
      childResult.handoff === undefined &&
      awaitingOnline !== undefined &&
      reporter !== undefined
    ) {
      await reporter.finish({
        attemptId: awaitingOnline,
        step: 'WAITING_FOR_ONLINE',
        result: 'FAILED',
        operationEnded: true,
        failure: {
          code: 'NODE_UPGRADE_START_FAILED',
          message: 'The upgraded Node process exited before reporting online.',
          step: 'WAITING_FOR_ONLINE',
          kind: 'START'
        }
      });
      reporter = undefined;
    }
    if (code === NODE_OWNER_CONFLICT_EXIT_CODE && childResult.handoff === undefined) {
      process.exitCode = code;
      return;
    }
    if (
      process.env['MAR_QUICK_START_OWNER'] === '1' &&
      (code === UPGRADE_EXIT_CODE || childResult.handoff !== undefined)
    ) {
      process.exitCode = 1;
      return;
    }
    if (code !== UPGRADE_EXIT_CODE && childResult.handoff === undefined) {
      if (code === 0) return;
      nodeLog('node.supervisor.child-exited', { code, diagnostic: childResult.diagnostic });
      await delay(1_000);
      continue;
    }
    const next = await installNodeVersion(
      entrypoint,
      dataDirectory,
      requestPath,
      childResult.handoff,
      reporter,
      stopSignal
    );
    if (next === 'stop') {
      if (stopSignal.aborted) process.exitCode = 1;
      return;
    }
    if (next !== 'resume') return { ...next, previousEntrypoint: entrypoint };
    reporter = undefined;
    awaitingOnline = undefined;
  }
}

async function readActiveEntrypoint(path: string, fallback: string): Promise<string> {
  try {
    const value = (await readFile(path, 'utf8')).trim();
    await access(value);
    return value;
  } catch {
    return fallback;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
