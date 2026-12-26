import {
  NODE_PROTOCOL_VERSION,
  type NodeEnvelope,
  type RunnerCommandState
} from '../../../../packages/protocol/src/index.js';

export type ControlledSubscription = {
  readonly event: (value: unknown) => void;
  readonly ready: () => void;
  readonly end: (error?: unknown) => void;
};

export function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export function releaseTerminal(active: Set<string>, runId: string, status?: string): void {
  if (
    status === 'SUCCEEDED' ||
    status === 'FAILED' ||
    status === 'CANCELLED' ||
    status === 'INTERRUPTED'
  )
    active.delete(runId);
}

export function commandHost() {
  const states = new Map<string, RunnerCommandState>();
  return {
    run: (runId: string) => ({ id: runId }),
    hasActiveSessionLease: () => false,
    commandState: (_sessionId: string, commandId: string) => states.get(commandId),
    setCommandState: (_sessionId: string, state: RunnerCommandState) =>
      states.set(state.commandId, state),
    clearCommandState: (_sessionId: string, commandId: string) => states.delete(commandId),
    commandStates: () => [...states.values()].filter((state) => state.active)
  };
}

export function envelope(collaborationMode?: 'plan'): NodeEnvelope {
  return {
    version: NODE_PROTOCOL_VERSION,
    id: 'message-1',
    type: 'run.start',
    payload: {
      runner: 'opencode',
      runId: 'run-1',
      sessionId: 'bootstrap-1',
      input: 'hello',
      cwd: '/workspace',
      model: 'company/coding',
      effort: '',
      access: 'default',
      ...(collaborationMode === undefined ? {} : { collaborationMode })
    }
  } as NodeEnvelope;
}
