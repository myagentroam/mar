import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NodeUpgradeReporter } from './node-upgrade-reporter.js';

export const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

/** Structural handoff between separately installed copies of the same package. */
export interface Activation {
  readonly run: (
    configPath: string,
    active: Activation,
    stopSignal: AbortSignal
  ) => Promise<Activation | void>;
  readonly entrypoint: string;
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
