import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NodeUpgradeReporter } from './node-upgrade-reporter.js';

export const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export const INSTALLATION_ID =
  /^(?:local-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Structural handoff between separately installed copies of the same package. */
export interface Activation {
  readonly run: (
    configPath: string,
    active: Activation,
    stopSignal: AbortSignal
  ) => Promise<Activation | void>;
  readonly entrypoint: string;
  readonly previousEntrypoint?: string;
  readonly attemptId?: string;
  readonly reporter?: Pick<NodeUpgradeReporter, 'stop' | 'finish' | 'update'>;
}

/** Load only the fixed sibling of the Node entry. Never run the candidate CLI during validation. */
export async function loadSupervisorVersion(
  entrypoint: string,
  version: string
): Promise<Activation['run']> {
  const url = pathToFileURL(resolve(dirname(entrypoint), 'supervisor.js'));
  const candidate = await import(url.href);
  if (candidate.supervisorVersion !== version || typeof candidate.runSupervisor !== 'function')
    throw new Error('NODE_UPGRADE_SUPERVISOR_INVALID');
  return candidate.runSupervisor;
}
