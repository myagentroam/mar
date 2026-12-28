vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>();
  const { mockedWebSocket } = await import('./support/control-socket.js');
  return { ...actual, default: mockedWebSocket(actual.default) };
});
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '../../../packages/protocol/src/index.js';
import { ClaudeBackgroundAgents } from '../../src/runner/claude/background-agents.js';
import { ClaudeAgentSdkAdapter } from '../../src/runner/claude/claude-agent-sdk.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { ClaudeCodeRunner } from '../../src/runner/claude-code-runner.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import {
  preparedDatabase,
  attachSocket,
  receive,
  bindings,
  permissionStream,
  pendingStream,
  resultThenPendingStream,
  capabilities,
  eventually
} from './support/claude-connector.js';

const temporaryWorkspaces: string[] = [];

function temporaryWorkspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mar-claude-run-control-'));
  temporaryWorkspaces.push(directory);
  return directory;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryWorkspaces.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('Claude background agent activity', () => {
  function fixture() {
    const publish = vi.fn();
    const agents = new ClaudeBackgroundAgents(publish);
    const task = { task_id: 'child', run_id: '02', task_type: 'local_agent' };
    const send = (subtype: string, fields: Record<string, unknown>) =>
      agents.observe({ type: 'system', subtype, ...fields } as never);
    const start = (fields: Record<string, unknown> = {}) =>
      send('task_started', { ...task, is_backgrounded: true, tool_use_id: 'spawn', ...fields });
    const snapshot = (...tasks: unknown[]) => send('background_tasks_changed', { tasks });
    return { agents, publish, task, send, start, snapshot };
  }
  it.each(['ambient', 'skip_transcript'])(
    'excludes %s agents without needing a later snapshot',
    (flag) => {
      const { agents, start, send } = fixture();
      send('session_state_changed', { state: 'running' });
      start({ [flag]: true });
      expect(agents.pending).toBe(false);
    }
  );
  it('does not resurrect a removed agent from a late start or receipt', () => {
    const { agents, task, start, snapshot } = fixture();
    snapshot(task);
    snapshot();
    start();
    expect(agents.receipt('child', 'spawn', true)).toBe('INTERRUPTED');
    expect(agents.pending).toBe(false);
  });
  it('keeps a resumed run alive across old notifications and closes the previous card', () => {
    const { agents, start, publish, send, task } = fixture();
    start();
    agents.receipt('child', 'spawn', true);
    start({ run_id: '03', tool_use_id: 'resume' });
    send('task_notification', { ...task, status: 'completed' });
    expect(agents.pending).toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith('spawn', 'INTERRUPTED');
    expect(agents.receipt('child', 'resume', true)).toBe('IN_PROGRESS');
    expect(agents.receipt('child', 'spawn', true)).toBe('INTERRUPTED');
    send('task_notification', { ...task, run_id: '03', status: 'completed' });
    expect(publish).toHaveBeenLastCalledWith('resume', 'COMPLETED');
  });
  it('keeps terminal notifications authoritative across stale snapshots', () => {
    const { agents, start, task, send, snapshot } = fixture();
    start();
    send('task_notification', { ...task, status: 'failed' });
    snapshot({ ...task, ambient: true });
    snapshot(task);
    expect(agents.pending).toBe(false);
    expect(agents.receipt('child', 'spawn', true)).toBe('FAILED');
  });
});

describe('Claude Run queue and lifecycle', () => {
  it('looks up owned native aliases without scanning the full registry and maintains reassignment', () => {
    const runner = new ClaudeCodeRunner();
    const first = { id: 'managed-first' } as NodeAgentSession;
    const second = { id: 'managed-second' } as NodeAgentSession;
    runner.rememberManagedNative(first, 'native-a');
    runner.rememberManagedNative(first, 'native-b');
    runner.rememberManagedNative(first, 'native-b');
    runner.rememberManagedNative(second, 'native-c');
    const scan = vi
      .spyOn(runner.execution.managedSessionByNativeId, Symbol.iterator)
      .mockImplementation(() => {
        throw new Error('The full alias registry must not be scanned for a single Session');
      });
    try {
      expect(runner.nativeAliasesFor(first.id)).toEqual(['native-a', 'native-b']);
      expect(runner.nativeAliasesFor(second.id)).toEqual(['native-c']);
      runner.rememberManagedNative(second, 'native-b');
      expect(runner.nativeAliasesFor(first.id)).toEqual(['native-a']);
      expect(runner.nativeAliasesFor(second.id)).toEqual(['native-c', 'native-b']);
      expect(runner.managedAliasId('native-b')).toBe(second.id);
      runner.forgetNativeAlias('native-a');
      expect(runner.nativeAliasesFor(first.id)).toEqual([]);
      expect(runner.managedAliasId('native-a')).toBeUndefined();
      expect(runner.execution.managedNativeIds.has('native-a')).toBe(false);
      expect(runner.nativeAliasesFor('missing')).toEqual([]);
    } finally {
      scan.mockRestore();
      runner.stop();
    }
  });

  it('releases SDK requests, timers and active handles through an idempotent Runner stop', async () => {
    vi.useFakeTimers();
    const runner = new ClaudeCodeRunner();
    const resolve = vi.fn();
    const reject = vi.fn();
    const expired = vi.fn();
    const cancel = vi.fn();
    runner.execution.approvals.set('approval', {
      runId: 'run',
      resolve,
      timer: setTimeout(() => expired(), 100)
    });
    runner.execution.userInputs.set('question', {
      runId: 'run',
      requestId: 'question',
      questions: [],
      input: {},
      resolve: vi.fn(),
      reject,
      timer: setTimeout(() => expired(), 100)
    });
    runner.execution.runs.set('run', {
      marSessionId: 'session',
      cwd: '/workspace',
      handle: {
        completed: Promise.resolve(),
        interrupt: async () => {},
        cancel
      }
    });
    try {
      expect(vi.getTimerCount()).toBe(2);
      runner.stop();
      runner.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(resolve).toHaveBeenCalledExactlyOnceWith('REJECTED');
      expect(reject).toHaveBeenCalledExactlyOnceWith('NODE_STOPPED');
      expect(cancel).toHaveBeenCalledOnce();
      expect(expired).not.toHaveBeenCalled();
      expect(runner.execution.approvals.size).toBe(0);
      expect(runner.execution.userInputs.size).toBe(0);
      expect(runner.execution.runs.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps queued input on the continuous Run of the requesting user', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-queue-ownership');
    const workspace = database.saveWorkspace({
      path: temporaryWorkspace(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: capabilities()
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        sessionQueue(sessionId: string): { readonly itemIds: readonly string[] };
        activeSessionRun(sessionId: string): { readonly id: string } | undefined;
      };
      continuousRunCoordinator: { schedule(sessionId: string): void };
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    vi.spyOn(internals.continuousRunCoordinator, 'schedule').mockImplementation(() => undefined);

    try {
      await expect(
        internals.executeNodeOperation('session.message', {
          sessionId: session.id,
          deliveryIntent: 'QUEUE',
          clientMessageId: 'owner-first',
          content: 'first message',
          __requestUserId: 7
        })
      ).resolves.toMatchObject({ delivery: 'STARTED' });
      const active = internals.runtime.activeSessionRun(session.id);
      expect(active).toBeDefined();

      await expect(
        internals.executeNodeOperation('session.message', {
          sessionId: session.id,
          deliveryIntent: 'QUEUE',
          clientMessageId: 'owner-next',
          content: 'subsequent message',
          __requestUserId: 7
        })
      ).resolves.toMatchObject({ delivery: 'QUEUED', run: { id: active?.id } });
      expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(1);

      await expect(
        internals.executeNodeOperation('session.message', {
          sessionId: session.id,
          deliveryIntent: 'QUEUE',
          clientMessageId: 'other-user',
          content: 'message from another user',
          __requestUserId: 8
        })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
    } finally {
      connector.stop();
    }
  });

  it('creates one Run for concurrent session messages and stores the rest as QueueItems', async () => {
    vi.useFakeTimers();
    const database = new NodeDatabase(':memory:', 'node-claude-concurrent-message-dispatch');
    const workspace = database.saveWorkspace({
      path: temporaryWorkspace(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: capabilities()
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        promoteSessionIdentity(sessionId: string, nativeSessionId: string): unknown;
        sessionQueue(sessionId: string): { readonly itemIds: readonly string[] };
      };
      continuousRunCoordinator: {
        clear(): void;
        dispatch(sessionId: string): Promise<void>;
        schedule(sessionId: string): void;
      };
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    const dispatch = vi
      .spyOn(internals.continuousRunCoordinator, 'dispatch')
      .mockResolvedValue(undefined);

    try {
      const results = (await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          internals.executeNodeOperation('session.message', {
            sessionId: session.id,
            clientMessageId: `concurrent-message-${index}`,
            content: `concurrent message ${index}`
          })
        )
      )) as readonly { readonly delivery: string }[];

      expect(results.filter((result) => result.delivery === 'STARTED')).toHaveLength(1);
      expect(results.filter((result) => result.delivery === 'QUEUED')).toHaveLength(19);
      expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(19);
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledWith(session.id);
      internals.continuousRunCoordinator.clear();
    } finally {
      connector.stop();
      vi.useRealTimers();
    }
  });

  it('assigns a QueueItem to a new Run when the previous Run ends during message preparation', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-queue-preparing-race');
    const workspace = database.saveWorkspace({
      path: temporaryWorkspace(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: capabilities()
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        createMessageRun(input: Record<string, unknown>): { readonly run: { readonly id: string } };
        finishRun(id: string, status: 'SUCCEEDED'): unknown;
        removeTerminalRun(id: string): void;
        sessionQueue(sessionId: string): { readonly itemIds: readonly string[] };
        activeSessionRun(sessionId: string): { readonly id: string } | undefined;
      };
      continuousRunCoordinator: { schedule(sessionId: string): void };
      runAttachmentService: {
        persistFiles(...input: readonly unknown[]): Promise<readonly string[]>;
      };
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    const active = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'active-before-preparing',
      content: 'current message'
    }).run;
    vi.spyOn(internals.continuousRunCoordinator, 'schedule').mockImplementation(() => undefined);
    vi.spyOn(internals.runAttachmentService, 'persistFiles').mockImplementation(async () => {
      internals.runtime.finishRun(active.id, 'SUCCEEDED');
      internals.runtime.removeTerminalRun(active.id);
      return [];
    });

    const accepted = (await internals.executeNodeOperation('session.message', {
      sessionId: session.id,
      clientMessageId: 'preparing-at-terminal-boundary',
      content: 'boundary message',
      deliveryIntent: 'QUEUE'
    })) as { readonly delivery: string; readonly run: { readonly id: string } };
    expect(accepted.delivery).toBe('STARTED');
    expect(internals.runtime.activeSessionRun(session.id)?.id).not.toBe(active.id);
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
    connector.stop();
  });

  it('shares Runner preparation failure across duplicate requests and settles the accepted Run', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-queue-preparation-failure');
    const workspace = database.saveWorkspace({
      path: temporaryWorkspace(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: capabilities()
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        sessionQueue(sessionId: string): { readonly itemIds: readonly string[] };
        findMessageRun(sessionId: string, clientMessageId: string): unknown;
      };
      runners: {
        require(name: string): {
          prepareMessageInput(input: string, mode: 'default' | 'plan'): string;
        };
      };
      runAttachmentService: {
        persistFiles(...input: readonly unknown[]): Promise<readonly string[]>;
      };
      workspaceUploadService: {
        reserve(workspaceId: string, ids: readonly string[]): Promise<unknown>;
      };
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    const prepareMessage = vi
      .spyOn(internals.runners.require('claude-code'), 'prepareMessageInput')
      .mockImplementation(() => {
        throw new Error('RUNNER_PREPARATION_FAILED');
      });
    const reserveUploads = vi.spyOn(internals.workspaceUploadService, 'reserve');
    let finishPersistence!: () => void;
    let markPersistenceStarted!: () => void;
    const persistenceStarted = new Promise<void>((resolve) => {
      markPersistenceStarted = resolve;
    });
    const persistFiles = vi
      .spyOn(internals.runAttachmentService, 'persistFiles')
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            markPersistenceStarted();
            finishPersistence = () => resolve([]);
          })
      );

    const first = internals.executeNodeOperation('session.message', {
      sessionId: session.id,
      clientMessageId: 'failed-during-preparation',
      content: 'does not remain queued'
    });
    await persistenceStarted;
    expect(internals.runtime.findMessageRun(session.id, 'failed-during-preparation')).toBeDefined();
    expect(reserveUploads).not.toHaveBeenCalled();
    const repeated = internals.executeNodeOperation('session.message', {
      sessionId: session.id,
      clientMessageId: 'failed-during-preparation',
      content: 'does not remain queued'
    });
    finishPersistence();

    await expect(first).rejects.toThrow('RUNNER_PREPARATION_FAILED');
    await expect(repeated).rejects.toThrow('RUNNER_PREPARATION_FAILED');
    await expect(
      internals.executeNodeOperation('session.message', {
        sessionId: session.id,
        clientMessageId: 'failed-during-preparation',
        content: 'does not prepare again'
      })
    ).rejects.toThrow('RUNNER_PREPARATION_FAILED');

    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(
      internals.runtime.findMessageRun(session.id, 'failed-during-preparation')
    ).toBeUndefined();
    expect(persistFiles).toHaveBeenCalledTimes(1);
    expect(prepareMessage).toHaveBeenCalledTimes(1);
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
    connector.stop();
  });

  it('interrupts the current Execution for immediate QueueItem execution while preserving the Run and Working start', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-queue-execute');
    const workspace = database.saveWorkspace({
      path: temporaryWorkspace(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: capabilities(),
      claudeClient: new ClaudeAgentSdkAdapter(bindings(() => pendingStream()))
    });
    const interrupt = vi.fn(async () => undefined);
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      continuousRunCoordinator: {
        dispatch(sessionId: string): Promise<void>;
        schedule(sessionId: string): void;
      };
      claudeClient: {
        execution: {
          runs: Map<
            string,
            {
              readonly handle: { interrupt(): Promise<void>; cancel(): void };
              readonly marSessionId: string;
              readonly cwd: string;
            }
          >;
        };
      };
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    const active = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'active-queue-execute',
      content: 'current task'
    }).run;
    const execution = internals.runtime.createExecution(active.id);
    internals.runtime.transitionRun(active.id, 'RUNNING');
    internals.runtime.transitionRun(active.id, 'RUNNING');
    const startedAt = internals.runtime.getRun(active.id)!.startedAt;
    vi.spyOn(internals.continuousRunCoordinator, 'schedule').mockImplementation(() => undefined);
    internals.claudeClient.execution.runs.set(execution.id, {
      handle: { interrupt, cancel: () => undefined },
      marSessionId: session.id,
      cwd: workspace.path
    });
    const queued = (await internals.executeNodeOperation('session.message', {
      sessionId: session.id,
      clientMessageId: 'queue-execute',
      content: 'prioritized execution',
      deliveryIntent: 'QUEUE'
    })) as { readonly run: { readonly id: string }; readonly queueItemId: string };

    await expect(
      internals.executeNodeOperation('workspace.queue.message.execute', {
        workspaceId: workspace.id,
        queueItemId: queued.queueItemId
      })
    ).resolves.toMatchObject({ delivery: 'ACCEPTED', run: { id: active.id } });
    expect(internals.runtime.getRun(active.id)).toMatchObject({ status: 'RUNNING', startedAt });
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([queued.queueItemId]);
    expect(interrupt).toHaveBeenCalledOnce();
    // Replacement is claimed only after the old Execution has actually settled.
    internals.runtime.appendRunEvent({
      runId: execution.id,
      sequence: internals.runtime.lastRunSequence(active.id) + 1,
      eventType: 'run.completed',
      payload: {},
      status: 'INTERRUPTED'
    });
    await internals.continuousRunCoordinator.dispatch(session.id);
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(internals.runtime.currentExecutionId(active.id)).toBeDefined();
    expect(internals.runtime.currentExecutionId(active.id)).not.toBe(execution.id);
    expect(internals.runtime.getRun(active.id)).toMatchObject({ status: 'RUNNING', startedAt });
    connector.stop();
  });

  it.each([
    { status: 'completed', end: 'review' },
    { status: 'failed', end: 'review' },
    { status: 'stopped', end: 'review' },
    { status: 'completed', end: 'idle' },
    { status: 'completed', end: 'review-idle' },
    { status: 'completed', end: 'eof' },
    { status: 'completed', end: 'restart-eof' },
    { status: 'completed', end: 'error' }
  ])(
    'keeps Claude alive through background agent $status and parent $end',
    async ({ status, end }) => {
      vi.stubEnv('HOME', temporaryWorkspace());
      const stream = pendingStream();
      const close = vi.spyOn(stream, 'close');
      const task = { task_id: 'child', task_type: 'local_agent', run_id: '02' };
      const result = { type: 'result', subtype: 'success' };
      const peer = { task_id: 'peer', task_type: 'local_agent' };
      const expectsIdle = end === 'idle' || end === 'review-idle';
      const frames = [
        ...(expectsIdle
          ? [{ type: 'system', subtype: 'session_state_changed', state: 'running' }]
          : []),
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'spawn', name: 'Agent', input: { description: 'Audit' } }
            ]
          }
        },
        {
          type: 'system',
          subtype: 'task_started',
          ...task,
          tool_use_id: 'spawn',
          is_backgrounded: true
        },
        { type: 'system', subtype: 'background_tasks_changed', tasks: [task, peer] },
        {
          type: 'user',
          tool_use_result:
            status === 'failed' ? undefined : { status: 'async_launched', agentId: 'child' },
          message: { content: [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Launched' }] }
        },
        result,
        {
          type: 'assistant',
          parent_tool_use_id: 'spawn',
          message: {
            content: [
              { type: 'text', text: 'private child summary' },
              { type: 'tool_use', id: 'hidden', name: 'Read', input: {} }
            ]
          }
        },
        { type: 'system', subtype: 'task_notification', ...task, run_id: '01', status: 'failed' },
        {
          type: 'system',
          subtype: 'task_notification',
          ...task,
          status,
          summary: 'private child summary'
        },
        {
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [peer]
        },
        result,
        { type: 'system', subtype: 'task_notification', task_id: 'peer', status: 'completed' },
        {
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [
            { task_id: 'shell', task_type: 'local_bash' },
            { task_id: 'ambient', task_type: 'local_agent', ambient: true }
          ]
        },
        {
          type: 'tool_progress',
          tool_use_id: 'spawn',
          tool_name: 'Agent',
          parent_tool_use_id: null,
          elapsed_time_seconds: 5
        },
        ...(end === 'restart-eof' ? [{ type: 'system', subtype: 'init' }] : []),
        ...(end === 'idle' || end === 'restart-eof'
          ? []
          : [
              {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Review finished' }] }
              }
            ]),
        ...(end === 'error'
          ? [{ type: 'result', subtype: 'error_during_execution', is_error: true }]
          : end === 'review' || end === 'review-idle'
            ? [result]
            : []),
        ...(expectsIdle || end === 'restart-eof'
          ? [{ type: 'system', subtype: 'session_state_changed', state: 'idle' }]
          : [])
      ];
      let idleDelivered = false;
      let closedAfterIdle = false;
      close.mockImplementation(() => {
        closedAfterIdle = idleDelivered;
      });
      const connector = new NodeConnector({
        reconnect: false,
        capabilities: capabilities(),
        database: preparedDatabase(),
        claudeClient: new ClaudeAgentSdkAdapter(
          bindings(({ options }) => {
            const emitState = options?.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === '1';
            const pending = stream.next.bind(stream);
            const messages = frames.values();
            stream.next = async () => {
              while (close.mock.calls.length === 0) {
                const next = messages.next();
                if (next.done) break;
                const frame = next.value;
                if ('subtype' in frame && frame.subtype === 'session_state_changed') {
                  if (!emitState) continue;
                  if ('state' in frame && frame.state === 'idle') idleDelivered = true;
                }
                return { done: false, value: { ...frame, session_id: 'native-1' } as never };
              }
              // Keep the transport open: idle, not EOF, must release the lease.
              if (expectsIdle && !close.mock.calls.length) return pending();
              return { done: true, value: undefined };
            };
            return stream;
          })
        )
      });
      attachSocket(connector);
      const { runtime, runEventService } = connector as unknown as {
        runtime: NodeRuntimeState;
        runEventService: { emit(...args: unknown[]): void };
      };
      const emitted = vi.spyOn(runEventService, 'emit');
      try {
        const session = runtime.createAgentSession({
          workspaceId: 'workspace-1',
          runner: 'claude-code',
          cwd: '/workspace'
        });
        const run = runtime.createMessageRun({
          sessionId: session.id,
          clientMessageId: 'audit',
          content: 'Review'
        }).run;
        receive(
          connector,
          createEnvelope('run.start', {
            runId: run.id,
            sessionId: session.id,
            runner: 'claude-code',
            input: 'Review',
            cwd: '/workspace'
          })
        );
        await eventually(() => close.mock.calls.length > 0);
        const events = emitted.mock.calls;
        const items = events
          .filter(([, type]) => type === 'conversation.item')
          .map(([, , item]) => item as { kind: string; status: string });
        if (end !== 'idle' && end !== 'restart-eof')
          expect(JSON.stringify(items)).toContain('Review finished');
        expect(JSON.stringify(items)).not.toContain('private child summary');
        expect(
          items.filter((item) => item.kind === 'tool_call').map((item) => item.status)
        ).toEqual([
          'IN_PROGRESS',
          'IN_PROGRESS',
          status === 'completed' ? 'COMPLETED' : status === 'failed' ? 'FAILED' : 'INTERRUPTED'
        ]);
        if (expectsIdle) expect(closedAfterIdle).toBe(true);
        const failed = end.endsWith('eof') || end === 'error';
        expect(
          events
            .filter(([, type]) => type === 'run.completed' || type === 'run.failed')
            .map(([, type]) => type)
        ).toEqual([failed ? 'run.failed' : 'run.completed']);
        expect(events.filter(([, type]) => type === 'turn.completed')).toHaveLength(
          end.endsWith('eof') ? 0 : 1
        );
        expect(runtime.activeWorkspaceLeaseCount()).toBe(0);
        expect(close).toHaveBeenCalledOnce();
      } finally {
        await connector.stop();
      }
    }
  );

  it('settles the Run and releases its lease when the SDK stream remains open after result', async () => {
    const database = preparedDatabase();
    let closed = 0;
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database,
      claudeClient: new ClaudeAgentSdkAdapter(
        bindings(() => resultThenPendingStream(() => (closed += 1)))
      )
    });
    const runner = (connector as unknown as { claudeClient: ClaudeCodeRunner }).claudeClient;
    const migrate = vi.spyOn(runner, 'migrateSessionIdentity');
    attachSocket(connector);
    const runtime = (
      connector as unknown as {
        runtime: {
          createAgentSession(input: Record<string, unknown>): { id: string };
          createMessageRun(input: Record<string, unknown>): { run: { id: string } };
          getRun(id: string): { status: string } | undefined;
          findMessageSubmission(sessionId: string, clientMessageId: string): unknown;
          getAgentSession(id: string): { id: string; externalSessionId: string | null } | undefined;
          activeWorkspaceLeaseCount(): number;
        };
      }
    ).runtime;
    const session = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'claude-code',
      cwd: '/workspace'
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'result-with-open-stream',
      content: 'run'
    }).run;
    receive(
      connector,
      createEnvelope('run.start', {
        runId: run.id,
        sessionId: session.id,
        runner: 'claude-code',
        input: 'run',
        cwd: '/workspace'
      })
    );
    await eventually(() => runtime.getRun(run.id) === undefined);
    expect(migrate).toHaveBeenCalledExactlyOnceWith(session.id, 'native-1');
    expect(runtime.getAgentSession('native-1')).toMatchObject({
      id: 'native-1',
      externalSessionId: 'native-1'
    });
    expect(runtime.findMessageSubmission('native-1', 'result-with-open-stream')).toMatchObject({
      run: { id: run.id, sessionId: 'native-1', status: 'SUCCEEDED' }
    });
    expect(runner.execution.runs.size).toBe(0);
    expect(runtime.getRun(run.id)).toBeUndefined();
    expect(runtime.activeWorkspaceLeaseCount()).toBe(0);
    expect(closed).toBe(1);
    connector.stop();
  });

  it.each([{ status: 'FAILED' }, { status: 'INTERRUPTED' }, { status: 'CANCELLED' }])(
    'settles a Run as $status when the SDK stream closes before sending a result',
    async ({ status }) => {
      const endStream = Promise.withResolvers<void>();
      const connector = new NodeConnector({
        reconnect: false,
        capabilities: capabilities(),
        database: preparedDatabase(),
        claudeClient: new ClaudeAgentSdkAdapter(
          bindings(({ prompt }) => ({
            ...pendingStream(),
            async next() {
              if (typeof prompt !== 'string') await prompt[Symbol.asyncIterator]().next();
              await endStream.promise;
              return { value: undefined, done: true } as const;
            }
          }))
        )
      });
      attachSocket(connector);
      const { runtime, runEventBridge } = connector as unknown as {
        runtime: NodeRuntimeState;
        runEventBridge: import('../../src/service/node-run-event-bridge.js').NodeRunEventBridge;
      };
      const emitRun = vi.spyOn(runEventBridge, 'emitRun');
      const session = runtime.createAgentSession({
        workspaceId: 'workspace-1',
        runner: 'claude-code',
        cwd: '/workspace'
      });
      const run = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'result-missing',
        content: 'run'
      }).run;
      try {
        receive(
          connector,
          createEnvelope('run.start', {
            runId: run.id,
            sessionId: session.id,
            runner: 'claude-code',
            input: 'run',
            cwd: '/workspace'
          })
        );
        await eventually(() => runtime.getRun(run.id)?.status === 'RUNNING');
        if (status !== 'FAILED') runtime.transitionRun(run.id, 'CANCELLING');
        if (status === 'INTERRUPTED') runtime.requestExecutionInterrupt(run.id);
        endStream.resolve();
        await eventually(() => runtime.getRun(run.id) === undefined);
        expect(runtime.findMessageSubmission(session.id, 'result-missing')).toMatchObject({
          run: { id: run.id, status: status === 'CANCELLED' ? 'INTERRUPTED' : status }
        });
        if (status !== 'FAILED')
          expect(emitRun).toHaveBeenCalledWith(run.id, 'run.completed', { status }, status);
        const failures = runtime
          .conversationTurnForRun(run.id)
          ?.items.filter(({ kind }) => kind === 'error');
        if (status === 'FAILED')
          expect(failures).toMatchObject([{ payload: { code: 'CLAUDE_RESULT_MISSING' } }]);
        else expect(failures).toEqual([]);
        expect(runtime.activeWorkspaceLeaseCount()).toBe(0);
      } finally {
        endStream.resolve();
        connector.stop();
      }
    }
  );

  it('keeps expired Claude approvals in memory, rejects SDK tools, and emits an event', async () => {
    const database = preparedDatabase();
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database,
      claudeApprovalTimeoutMs: 5,
      claudeClient: new ClaudeAgentSdkAdapter(
        bindings((input) => {
          if (typeof input.prompt !== 'string') void input.prompt[Symbol.asyncIterator]().next();
          return permissionStream(() =>
            input.options.canUseTool?.('Bash', { command: 'pwd' }, {} as never)
          );
        })
      )
    });
    const sent = attachSocket(connector);
    const runtime = (
      connector as unknown as {
        runtime: {
          createAgentSession(input: Record<string, unknown>): { id: string };
          createMessageRun(input: Record<string, unknown>): { run: { id: string } };
          getApproval(id: string): { status: string } | undefined;
          conversationTurnForRun(id: string):
            | {
                items: readonly {
                  id: string;
                  status: string;
                  payload: unknown;
                }[];
              }
            | undefined;
        };
      }
    ).runtime;
    const session = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'claude-code',
      cwd: '/workspace'
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'approval-expiry',
      content: 'run'
    }).run;
    receive(
      connector,
      createEnvelope('run.start', {
        runId: run.id,
        sessionId: session.id,
        runner: 'claude-code',
        input: 'run',
        cwd: '/workspace'
      })
    );
    await eventually(() => sent.some((message) => message.type === 'approval.request'));
    const approvalId = sent.find((message) => message.type === 'approval.request')?.payload
      .approvalId;
    expect(typeof approvalId).toBe('string');
    await eventually(() => {
      const item = runtime
        .conversationTurnForRun(run.id)
        ?.items.find((candidate) => candidate.id.endsWith(`approval:${String(approvalId)}`));
      return (
        item?.status === 'CANCELLED' &&
        (item.payload as { approvalStatus?: unknown }).approvalStatus === 'EXPIRED'
      );
    });
    expect(runtime.getApproval(approvalId as string)).toBeUndefined();
    expect(sent.some((message) => message.payload?.eventType === 'approval.expired')).toBe(false);
    connector.stop();
  });
});
