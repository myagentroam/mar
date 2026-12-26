import { fixture, prepared } from './support/continuous-run-runtime-fixture.js';
import { parseSecretEnvironment } from '../../src/mcp/secret-environment.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeMetrics } from '../../src/operational.js';
import { RunEventService } from '../../src/service/run-event-service.js';
import { NativeSessionWatchService } from '../../src/service/native-session-watch-service.js';
import { resolveMarctlCaller } from '../../src/service/marctl-caller.js';
import { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import { WorkspaceQueueWorkbenchService } from '../../src/workspace/workspace-queue-workbench-service.js';
import { ConversationHistoryService } from '../../src/service/conversation-history-service.js';
import {
  conversationSegments,
  ConversationSegmentService
} from '../../src/service/conversation-segment-service.js';
import { serializeComposerTag } from '@myagentroam/protocol';

describe('Node Runtime history boundaries', () => {
  it.each(['count', 'bytes'])(
    'passes large workspace environments through dispatch with host bindings (%s)',
    async (boundary) => {
      const chunk = 'x'.repeat(16383);
      const regular =
        boundary === 'count'
          ? Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['KEY_' + i, 'x']))
          : { A: chunk, B: chunk, C: chunk, E: chunk };
      const { runtime, session } = fixture();
      const control = vi.fn();
      const emitRun = vi.fn();
      const coordinator = new ContinuousRunCoordinator({
        runtime,
        control,
        emitRun,
        temporaryEnvironment: async () => ({ D: chunk }),
        executionTerminating: () => undefined,
        keepRunActive: () => false,
        emitQueue: vi.fn(),
        emitConversation: vi.fn(),
        clearImages: vi.fn(),
        cleanupAttachments: vi.fn(),
        migrateAssets: vi.fn(),
        stopped: () => false,
        markInterrupted: vi.fn(),
        mcps: () => []
      });
      const run = runtime.createMessageRun({
        sessionId: session.id,
        initiatedByUserId: 7,
        clientMessageId: 'message',
        content: 'work'
      }).run;
      coordinator.prepare(run.id, {
        ...prepared(run.id, session.id),
        secretEnvironment: { ...regular, MAR_USERNAME: 'alice' }
      });
      try {
        await coordinator.dispatch(session.id);
        const start = control.mock.calls.find(([action]) => action === 'run.start')?.[1];
        expect(start).toBeDefined();
        const environment = parseSecretEnvironment(start.secretEnvironment);
        expect(environment.MAR_USERNAME).toBe('alice');
        expect(environment.MAR_CTL_RUN_ID).toBe(run.id);
        expect(environment.D === chunk).toBe(true);
      } finally {
        coordinator.clear();
      }
    }
  );
  it('exchanges the Node-held credential for the admitted Execution before process start', async () => {
    const { runtime, session } = fixture();
    const parentToken = `marctl_user_${'a'.repeat(43)}`;
    const executionToken = `marctl_user_${'b'.repeat(43)}`;
    const mint = vi.fn(async () => executionToken);
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      runtime,
      temporaryEnvironment: async (target) => {
        expect(target).toEqual({ userId: 7, workspaceId: session.workspaceId });
        return { TEMP_TEST: 'active' };
      },
      mintMarctlExecutionCredential: mint,
      control,
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      initiatedByUserId: 7,
      clientMessageId: 'message',
      content: 'work'
    }).run;
    coordinator.prepare(run.id, {
      ...prepared(run.id, session.id),
      secretEnvironment: {
        MAR_CTL_USER_TOKEN: parentToken,
        RETAINED_TEST_VALUE: 'ok'
      }
    });
    await coordinator.dispatch(session.id);
    const executionId = runtime.currentExecutionId(run.id);
    expect(mint).toHaveBeenCalledOnce();
    expect(mint).toHaveBeenCalledWith({
      parentToken,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      executionId,
      userId: 7
    });
    const start = control.mock.calls.find(([action]) => action === 'run.start')?.[1];
    expect(start?.secretEnvironment).toMatchObject({
      TEMP_TEST: 'active',
      MAR_CTL_USER_TOKEN: executionToken,
      RETAINED_TEST_VALUE: 'ok'
    });
    expect(JSON.stringify(start)).not.toContain(parentToken);
    coordinator.clear();
  });

  it('uses the Server dispatch credential without exchanging it or letting it follow the next Execution', async () => {
    const { runtime, session } = fixture();
    const mint = vi.fn();
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      runtime,
      mintMarctlExecutionCredential: mint,
      control,
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      initiatedByUserId: 7,
      clientMessageId: 'first',
      content: 'work'
    }).run;
    const firstCredential = { bindingId: 'binding-1', token: 'server-signed-first' };
    const secondCredential = { bindingId: 'binding-2', token: 'server-signed-second' };
    const check = (bindingId: string, userId = 7) =>
      resolveMarctlCaller({
        caller: { type: 'execution', sessionId: session.id, bindingId },
        userId,
        data: { workspaceId: session.workspaceId },
        runtime,
        coordinator
      });
    try {
      coordinator.prepare(run.id, {
        ...prepared(run.id, session.id),
        marctl: firstCredential,
        secretEnvironment: { MAR_CTL_USER_TOKEN: 'workspace-delegation' }
      });
      expect(check(firstCredential.bindingId)).toBeUndefined();
      await coordinator.dispatch(session.id);
      const first = runtime.currentExecutionId(run.id)!;
      expect(check(firstCredential.bindingId)).toMatchObject({ executionId: first });
      expect(check(firstCredential.bindingId, 8)).toBeUndefined();
      runtime.appendRunEvent({
        runId: first,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      const { item } = runtime.createQueueItem({
        sessionId: session.id,
        initiatedByUserId: 7,
        clientMessageId: 'second',
        content: 'continue'
      });
      coordinator.prepare(item.id, { ...prepared(item.id, session.id), marctl: secondCredential });
      await coordinator.dispatch(session.id);
      const second = runtime.currentExecutionId(run.id);
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect(check(firstCredential.bindingId)).toBeUndefined();
      expect(check(secondCredential.bindingId)).toMatchObject({ executionId: second });
      expect(mint).not.toHaveBeenCalled();
      const starts = control.mock.calls.filter(([action]) => action === 'run.start');
      expect(starts.map(([, input]) => input.secretEnvironment.MAR_CTL_USER_TOKEN)).toEqual([
        firstCredential.token,
        secondCredential.token
      ]);
    } finally {
      coordinator.clear();
    }
  });

  it.each(['credential', 'temporary', 'stop'])(
    'does not start a process if its Execution changes during %s resolution',
    async (phase) => {
      const { runtime, session } = fixture();
      const issued = Promise.withResolvers<string>();
      const mint = vi.fn(() => issued.promise);
      const control = vi.fn();
      const emitRun = vi.fn();
      const coordinator = new ContinuousRunCoordinator({
        runtime,
        mintMarctlExecutionCredential: mint,
        temporaryEnvironment: async () => {
          if (phase !== 'credential') await mint();
          return {};
        },
        control,
        executionTerminating: () => undefined,
        keepRunActive: () => false,
        emitQueue: vi.fn(),
        emitConversation: vi.fn(),
        clearImages: vi.fn(),
        cleanupAttachments: vi.fn(),
        migrateAssets: vi.fn(),
        emitRun,
        stopped: () => false,
        markInterrupted: vi.fn(),
        mcps: () => []
      });
      const run = runtime.createMessageRun({
        sessionId: session.id,
        initiatedByUserId: 7,
        clientMessageId: 'message',
        content: 'work'
      }).run;
      coordinator.prepare(run.id, {
        ...prepared(run.id, session.id),
        secretEnvironment:
          phase !== 'credential'
            ? {}
            : {
                MAR_CTL_USER_TOKEN: `marctl_user_${'a'.repeat(43)}`
              }
      });
      const dispatch = coordinator.dispatch(session.id);
      await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
      const executionId = runtime.currentExecutionId(run.id)!;
      if (phase === 'stop') {
        runtime.transitionRun(run.id, 'CANCELLING');
        runtime.requestExecutionInterrupt(executionId);
      } else runtime.finishRun(run.id, 'INTERRUPTED');
      issued.resolve(`marctl_user_${'b'.repeat(43)}`);
      await dispatch;
      expect(control.mock.calls.some(([action]) => action === 'run.start')).toBe(false);
      if (phase === 'stop')
        expect(emitRun).toHaveBeenCalledExactlyOnceWith(
          executionId,
          'run.interrupted',
          { code: 'USER_INTERRUPTED' },
          'INTERRUPTED'
        );
      coordinator.clear();
    }
  );

  it('mints a fresh credential for each continued Execution and rejects the prior caller', async () => {
    const { runtime, session } = fixture();
    const parentToken = `marctl_user_${'a'.repeat(43)}`;
    const tokens = [`marctl_user_${'b'.repeat(43)}`, `marctl_user_${'c'.repeat(43)}`];
    const mint = vi.fn(
      async (_input: {
        parentToken: string;
        workspaceId: string;
        sessionId: string;
        executionId: string;
        userId: number;
      }) => tokens[mint.mock.calls.length - 1]!
    );
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      runtime,
      mintMarctlExecutionCredential: mint,
      control,
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      initiatedByUserId: 7,
      clientMessageId: 'first',
      content: 'work'
    }).run;
    const environment = { MAR_CTL_USER_TOKEN: parentToken };
    coordinator.prepare(run.id, {
      ...prepared(run.id, session.id),
      secretEnvironment: environment
    });
    await coordinator.dispatch(session.id);
    const first = runtime.currentExecutionId(run.id)!;
    runtime.appendRunEvent({
      runId: first,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    const item = runtime.createQueueItem({
      sessionId: session.id,
      initiatedByUserId: 7,
      clientMessageId: 'continued',
      content: 'continue'
    });
    coordinator.prepare(item.item.id, {
      ...prepared(item.item.id, session.id),
      secretEnvironment: environment
    });
    await coordinator.dispatch(session.id);
    const second = runtime.currentExecutionId(run.id)!;
    expect(second).not.toBe(first);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(mint.mock.calls.map(([input]) => input.executionId)).toEqual([first, second]);
    const starts = control.mock.calls.filter(([action]) => action === 'run.start');
    expect(starts.map(([, input]) => input.secretEnvironment.MAR_CTL_USER_TOKEN)).toEqual(tokens);
    expect(JSON.stringify(starts)).not.toContain(parentToken);
    const check = (executionId: string) =>
      resolveMarctlCaller({
        caller: { type: 'execution', sessionId: session.id, executionId },
        userId: 7,
        data: { workspaceId: session.workspaceId },
        runtime,
        coordinator
      });
    expect(check(first)).toBeUndefined();
    expect(check(second)).toEqual({
      type: 'execution',
      sessionId: session.id,
      executionId: second
    });
    coordinator.clear();
  });

  it('publishes the old terminal Turn before dispatching the next input while a Watch snapshot is pending', async () => {
    const { runtime, session } = fixture();
    const pending = { sessionId: session.id, ready: false, pendingEvents: [] as unknown[] };
    const watch = Object.assign(Object.create(NativeSessionWatchService.prototype), {
      watches: new Map(),
      leases: new Map([['pending', pending]]),
      emitLeaseEvent: vi.fn()
    }) as NativeSessionWatchService;
    const order: string[] = [];
    const starts: Record<string, unknown>[] = [];
    const notifications: unknown[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (operation, payload) => {
        if (operation === 'run.start') {
          order.push('start');
          starts.push(payload);
        }
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    let dispatch: Promise<void> | undefined;
    let duringPublication = false;
    const events = new RunEventService({
      runtime,
      metrics: new NodeMetrics(),
      isBootstrapSession: () => false,
      presentSession: (value) => value as never,
      rejectBootstrap: vi.fn(),
      emitWorkbench: (category, payload) => {
        if (
          category === 'conversation' &&
          typeof payload === 'object' &&
          payload !== null &&
          'event' in payload &&
          typeof payload.event === 'object' &&
          payload.event !== null &&
          'eventType' in payload.event &&
          payload.event.eventType === 'notification'
        )
          notifications.push(payload);
        if (category !== 'conversation') return;
        const event = { sequence: order.length + 1, category, payload };
        watch.emitRealtime(session.id, event);
        if (typeof payload === 'object' && payload !== null && 'turn' in payload) {
          order.push('terminal-turn');
          if (!duringPublication) {
            duringPublication = true;
            const accepted = coordinator.accept({
              runId: 'third-input',
              sessionId: session.id,
              clientMessageId: 'third-message',
              content: 'arrives during publication'
            });
            expect(accepted.queueItem?.id).toBe('third-input');
          }
        }
      },
      cleanupAttachments: vi.fn(),
      refreshAttachments: vi.fn(),
      expireImages: vi.fn(),
      scheduleContextRefresh: vi.fn(),
      refreshWorkspaceSessions: async () => undefined,
      dispatchQueue: async (sessionId) => {
        order.push('dispatch');
        dispatch = coordinator.dispatch(sessionId);
        await dispatch;
      },
      executionStarted: (id) => coordinator.executionStarted(id),
      acceptExecutionTerminal: (input) => coordinator.acceptExecutionTerminal(input),
      publishGoalUpdate: vi.fn(),
      publishQueueChange: (id) => coordinator.publish(id),
      releaseExecution: (id) => coordinator.remove(id)
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'first-message',
      content: 'first'
    }).run;
    const execution = runtime.createExecution(run.id);
    runtime.executionAccepted(execution.id);
    const second = coordinator.accept({
      runId: 'second-input',
      sessionId: session.id,
      clientMessageId: 'second-message',
      content: 'second'
    });
    coordinator.prepare(second.queueItem!.id, prepared(second.queueItem!.id, session.id));

    events.emit(execution.id, 'run.completed', {}, 'SUCCEEDED');
    await dispatch;
    expect(order).toEqual(['terminal-turn', 'dispatch', 'start']);
    expect(pending.pendingEvents).toHaveLength(2);
    expect(pending.pendingEvents).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({ turn: expect.objectContaining({ status: 'SUCCEEDED' }) })
      })
    );
    expect(starts).toHaveLength(1);
    expect(runtime.sessionQueue(session.id).itemIds).toEqual(['third-input']);
    expect(runtime.activeSessionRun(session.id)?.id).toBe(run.id);
    expect(notifications).toEqual([]);
    coordinator.clear();
  });

  it('guards queued history mutations without consuming accepted inputs', () => {
    const { runtime, session } = fixture();
    const message = { sessionId: session.id, clientMessageId: 'retained', content: 'keep me' };
    const queued = runtime.createQueueItem(message).item;
    runtime.pauseSessionQueue(session.id);
    const before = runtime.sessionQueue(session.id);
    expect(() => runtime.beginSessionHistoryMutation(session.id)).toThrow(
      'SESSION_QUEUE_NOT_EMPTY'
    );
    const release = runtime.beginSessionHistoryMutation(session.id, { allowQueued: true });
    try {
      expect(() => runtime.beginSessionHistoryMutation(session.id, { allowQueued: true })).toThrow(
        'SESSION_ACTIVE'
      );
      expect(() => runtime.createMessageRun({ ...message, clientMessageId: 'racing-run' })).toThrow(
        'SESSION_ACTIVE'
      );
      expect(() =>
        runtime.createQueueItem({ ...message, clientMessageId: 'racing-queue' })
      ).toThrow('SESSION_ACTIVE');
      expect(() => runtime.startRunFromQueueItem(queued.id)).toThrow('SESSION_ACTIVE');
      expect(runtime.sessionQueue(session.id)).toEqual(before);
      expect(runtime.getQueueItem(queued.id)).toEqual(queued);
      expect(runtime.listRunsForSession(session.id)).toEqual([]);
      const other = runtime.createAgentSession({
        workspaceId: session.workspaceId,
        runner: session.runner,
        cwd: session.cwd
      });
      expect(runtime.createMessageRun({ ...message, sessionId: other.id }).created).toBe(true);
    } finally {
      release();
    }
    release();
    const nextRelease = runtime.beginSessionHistoryMutation(session.id, { allowQueued: true });
    release();
    expect(() => runtime.startRunFromQueueItem(queued.id)).toThrow('SESSION_ACTIVE');
    nextRelease();
    expect(runtime.createQueueItem(message)).toEqual({ item: queued, created: false });
    const started = runtime.startRunFromQueueItem(queued.id);
    expect(started.run.clientMessageId).toBe(message.clientMessageId);
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(() => runtime.beginSessionHistoryMutation(session.id, { allowQueued: true })).toThrow(
      'SESSION_ACTIVE'
    );
  });

  it('retains prepared queue inputs and environment leases when history mutation rejects resume', async () => {
    const { runtime, session } = fixture();
    const released = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      retainEnvironment: () => released
    });
    runtime.pauseSessionQueue(session.id);
    const message = {
      runId: 'prepared-queue',
      sessionId: session.id,
      clientMessageId: 'prepared-message',
      content: 'keep prepared input'
    };
    const item = runtime.createQueueItem(message).item;
    const input = prepared(item.id, session.id);
    coordinator.prepare(item.id, input);
    const release = runtime.beginSessionHistoryMutation(session.id, { allowQueued: true });
    try {
      await expect(coordinator.resume(session.id)).rejects.toThrow('SESSION_ACTIVE');
      expect(runtime.activeSessionRun(session.id)).toBeUndefined();
      expect(runtime.getQueueItem(item.id)).toEqual(item);
      expect(coordinator.pending(item.id)).toBe(input);
      expect(released).not.toHaveBeenCalled();
    } finally {
      release();
    }
    try {
      await coordinator.resume(session.id);
      expect(runtime.activeSessionRun(session.id)?.clientMessageId).toBe(message.clientMessageId);
      expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
      expect(released).not.toHaveBeenCalled();
    } finally {
      coordinator.clear();
    }
    expect(released).toHaveBeenCalledOnce();
  });

  it('looks up a known Run only within its owning Session after identity promotion', () => {
    const { runtime, session } = fixture();
    const unrelated = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'unrelated-message',
      content: 'unrelated message'
    }).run;
    const target = runtime.createAgentSession({
      workspaceId: session.workspaceId,
      runner: session.runner,
      cwd: session.cwd
    });
    const run = runtime.createMessageRun({
      sessionId: target.id,
      clientMessageId: 'target-message',
      content: 'target message'
    }).run;
    const execution = runtime.createExecution(run.id);
    const promoted = runtime.promoteSessionIdentity(target.id, 'lookup-native-session');
    const expected = runtime.listConversationTurns({ sessionId: promoted.id }).turns[0]!;
    const unrelatedTurn = runtime.listConversationTurns({ sessionId: session.id }).turns[0]!;
    const readUnrelatedRunId = vi.fn(() => unrelated.id);
    Object.defineProperty(unrelatedTurn, 'runId', { get: readUnrelatedRunId });

    expect(runtime.conversationTurnForRun(run.id)).toBe(expected);
    expect(runtime.conversationTurnForRun(execution.id)).toBe(expected);
    expect(readUnrelatedRunId).not.toHaveBeenCalled();
  });

  it('returns no Turn for an adopted Run until its first ConversationItem', () => {
    const { runtime, session } = fixture();
    const run = runtime.adoptRun({
      runId: 'adopted-run',
      sessionId: session.id,
      workspaceId: session.workspaceId,
      runner: session.runner,
      cwd: session.cwd
    });
    expect(runtime.conversationTurnForRun(run.id)).toBeUndefined();
    const command = runtime.recordCommandExecution({
      sessionId: session.id,
      command: 'pwd',
      cwd: session.cwd,
      outputPreview: session.cwd
    });
    expect(command.items[0]?.payload).not.toHaveProperty('outputRef');
    expect(runtime.conversationTurnForRun(run.id)).toBeUndefined();

    runtime.appendRunEvent({
      runId: run.id,
      sequence: 1,
      eventType: 'conversation.item',
      payload: {
        itemId: 'first-reply',
        kind: 'assistant_message',
        status: 'IN_PROGRESS',
        payload: { text: 'first reply' }
      }
    });

    expect(runtime.conversationTurnForRun(run.id)).toMatchObject({
      runId: run.id,
      items: [expect.objectContaining({ payload: { text: 'first reply' } })]
    });
  });

  it('keeps retained Turns queryable after terminal Run metadata eviction and promotion', () => {
    const { runtime, session } = fixture();
    const retained = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'retained-message',
      content: 'retained history'
    }).run;
    runtime.finishRun(retained.id, 'SUCCEEDED');
    runtime.removeTerminalRun(retained.id);
    const other = runtime.createAgentSession({
      workspaceId: session.workspaceId,
      runner: session.runner,
      cwd: session.cwd
    });
    for (let index = 0; index < 1_024; index += 1) {
      const run = runtime.createMessageRun({
        sessionId: other.id,
        clientMessageId: String(index),
        content: 'other history'
      }).run;
      runtime.finishRun(run.id, 'SUCCEEDED');
      runtime.removeTerminalRun(run.id);
    }
    expect(runtime.listRunsForSession(session.id, { includeTerminal: true })).toEqual([]);
    const promoted = runtime.promoteSessionIdentity(session.id, 'retained-native-session');

    expect(runtime.conversationTurnForRun(retained.id)).toMatchObject({
      runId: retained.id,
      sessionId: promoted.id,
      status: 'SUCCEEDED'
    });
  });

  it('keeps the fixed Execution snapshot available after terminal Run cleanup', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'fixed-execution',
      content: 'work'
    }).run;
    const execution = runtime.createExecution(run.id);
    runtime.appendRunEvent({
      runId: execution.id,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    runtime.finishRun(run.id, 'SUCCEEDED');
    runtime.removeTerminalRun(run.id);
    expect(runtime.executionSnapshot(execution.id)).toEqual({
      executionId: execution.id,
      runId: run.id,
      sessionId: session.id,
      status: 'SUCCEEDED'
    });
    expect(runtime.latestSessionExecution(session.id)).toEqual(
      runtime.executionSnapshot(execution.id)
    );
  });

  it.each(['mar-agent', 'codex', 'claude-code', 'opencode'] as const)(
    'does not advertise earlier history after promoting a complete new-session window (%s)',
    async (runner) => {
      const { runtime, session } = fixture(runner);
      const promoted = runtime.promoteSessionIdentity(session.id, 'new-native-session');
      runtime.createMessageRun({
        sessionId: promoted.id,
        clientMessageId: 'new-message',
        content: 'first message'
      });
      const history = new ConversationHistoryService({
        runtime,
        runners: {} as never,
        capabilities: () => ({}) as never,
        attachments: {} as never,
        snapshotSequence: () => 1,
        hasActiveRun: () => true,
        setExternalActivity: vi.fn()
      });
      const readOfficial = vi.spyOn(history, 'readOfficial');
      const segments = new ConversationSegmentService((target, input) =>
        history.read(target, input)
      );
      const page = await segments.read(promoted, { limit: 10 });
      expect(page.segments).toHaveLength(1);
      expect(page.nextCursor).toBeNull();
      expect(
        segments.projectInitial(promoted, await history.read(promoted, { limit: 10 }), 10)
          .nextCursor
      ).toBeNull();
      expect(readOfficial).not.toHaveBeenCalled();
    }
  );

  it('pages through local new-session Segments without advertising a native-history tail', async () => {
    const { runtime, session } = fixture('mar-agent');
    const promoted = runtime.promoteSessionIdentity(session.id, 'local-history-session');
    for (let index = 0; index < 3; index += 1) {
      const run = runtime.createMessageRun({
        sessionId: promoted.id,
        clientMessageId: `local-message-${index}`,
        content: `local message ${index}`
      }).run;
      if (index < 2) runtime.finishRun(run.id, 'INTERRUPTED');
    }
    const history = new ConversationHistoryService({
      runtime,
      runners: {} as never,
      capabilities: () => ({}) as never,
      attachments: {} as never,
      snapshotSequence: () => 1,
      hasActiveRun: () => true,
      setExternalActivity: vi.fn()
    });
    const readOfficial = vi.spyOn(history, 'readOfficial');
    const segments = new ConversationSegmentService((target, input) => history.read(target, input));
    let cursor: string | null = null;
    for (let index = 2; index >= 0; index -= 1) {
      const page = await segments.read(promoted, {
        limit: 1,
        ...(cursor === null ? {} : { cursor })
      });
      expect(page.segments).toHaveLength(1);
      expect(page.segments[0]?.items[0]?.payload).toMatchObject({ text: `local message ${index}` });
      cursor = page.nextCursor;
      if (index > 0) expect(cursor).not.toBeNull();
      else expect(cursor).toBeNull();
    }
    expect(readOfficial).not.toHaveBeenCalled();
  });

  it.each(['SESSION', 'WORKSPACE'] as const)(
    'releases history completeness with the %s lifecycle',
    (target) => {
      const { runtime, session } = fixture();
      const promoted = runtime.promoteSessionIdentity(session.id, 'reused-native-session');
      const run = runtime.createMessageRun({
        sessionId: promoted.id,
        clientMessageId: 'removed-history',
        content: 'removed history'
      }).run;
      runtime.finishRun(run.id, 'SUCCEEDED');
      runtime.removeTerminalRun(run.id);
      expect(runtime.conversationTurnForRun(run.id)?.runId).toBe(run.id);
      if (target === 'SESSION') runtime.removeAgentSession(promoted.id);
      else runtime.removeWorkspace(session.workspaceId);
      expect(runtime.conversationTurnForRun(run.id)).toBeUndefined();
      const resumed = runtime.createAgentSession({
        workspaceId: session.workspaceId,
        runner: session.runner,
        cwd: session.cwd,
        externalSessionId: promoted.id,
        nativeControl: 'MAR_MANAGED'
      });
      expect(runtime.listConversationTurns({ sessionId: resumed.id }).historyComplete).toBe(false);
    }
  );

  it('preserves native pagination for resumed sessions and evicted Runtime history', async () => {
    const { runtime, session } = fixture();
    const promoted = runtime.promoteSessionIdentity(session.id, 'bounded-native-session');
    const resumed = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'codex',
      cwd: '/workspace',
      externalSessionId: 'resumed-native-session',
      nativeControl: 'MAR_MANAGED'
    });
    const history = new ConversationHistoryService({
      runtime,
      runners: {} as never,
      capabilities: () => ({}) as never,
      attachments: {} as never,
      snapshotSequence: () => 1,
      hasActiveRun: () => true,
      setExternalActivity: vi.fn()
    });
    expect((await history.read(resumed, { limit: 10 })).nextCursor).not.toBeNull();
    let oldestRunId = '';
    for (let index = 0; index < 11; index += 1) {
      const run = runtime.createMessageRun({
        sessionId: promoted.id,
        clientMessageId: `message-${index}`,
        content: 'message'
      }).run;
      if (index === 0) oldestRunId = run.id;
      runtime.finishRun(run.id, 'INTERRUPTED');
      runtime.removeTerminalRun(run.id);
      expect(runtime.listConversationTurns({ sessionId: promoted.id }).historyComplete).toBe(
        index < 10
      );
    }
    expect(runtime.conversationTurnForRun(oldestRunId)).toBeUndefined();
    expect(
      runtime.listConversationTurns({ sessionId: promoted.id, limit: 500 }).turns
    ).toHaveLength(10);
    expect((await history.read(promoted, { limit: 10 })).nextCursor).not.toBeNull();
    runtime.resetAgentSessionHistory(promoted.id, 1_000);
    expect((await history.read(promoted, { limit: 10 })).nextCursor).not.toBeNull();
  });

  it('invalidates completeness when cleanup filters a failed Turn before window eviction', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'failed-message',
      content: 'failed message'
    }).run;
    runtime.finishRun(run.id, 'FAILED');
    runtime.removeTerminalRun(run.id);
    expect(runtime.conversationTurnForRun(run.id)).toBeUndefined();
    expect(runtime.listConversationTurns({ sessionId: session.id })).toMatchObject({
      historyComplete: false,
      turns: []
    });
  });

  it('retains a terminal Run only for reads in its Workspace', () => {
    const { runtime, session } = fixture();
    const { run } = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'retained-run',
      content: 'message'
    });
    runtime.finishRun(run.id, 'SUCCEEDED');
    runtime.removeTerminalRun(run.id);
    expect(runtime.getRun(run.id)).toBeUndefined();
    expect(runtime.getWorkspaceRun(run.id, 'other-workspace')).toBeUndefined();
    expect(runtime.getWorkspaceRun(run.id, session.workspaceId!)).toMatchObject({
      id: run.id,
      sessionId: session.id,
      status: 'SUCCEEDED'
    });
  });
});
describe('Node execution directory admission', () => {
  it.each([
    'enqueue',
    'edit-other',
    'reorder',
    'pause',
    'edit-target',
    'delete-target',
    'claim-target',
    'receiving',
    'stopped',
    'duplicate',
    'directory-error'
  ] as const)(
    'revalidates the immediate target rather than unrelated queue changes during %s',
    async (change) => {
      const { runtime, session } = fixture();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stopped = false;
      let rejectDirectory = change === 'directory-error';
      const directoryError = Object.assign(new Error('Execution directory is unavailable.'), {
        code: 'SESSION_EXECUTION_DIRECTORY_INVALID'
      });
      const control = vi.fn();
      const coordinator = new ContinuousRunCoordinator({
        executionTerminating: () => undefined,
        keepRunActive: () => false,
        runtime,
        control,
        stopped: () => stopped,
        resolveExecutionDirectory: async () => {
          await gate;
          if (rejectDirectory) throw directoryError;
          return session.cwd;
        },
        emitQueue: vi.fn(),
        emitConversation: vi.fn(),
        clearImages: vi.fn(),
        cleanupAttachments: vi.fn(),
        migrateAssets: vi.fn(),
        emitRun: vi.fn(),
        markInterrupted: vi.fn(),
        mcps: () => []
      });
      const run = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'active',
        content: 'running'
      }).run;
      runtime.createExecution(run.id);
      const add = (id: string) =>
        runtime.createQueueItem({
          sessionId: session.id,
          clientMessageId: id,
          content: id
        }).item;
      const target = add('target');
      const other = add('other');
      coordinator.prepare(target.id, prepared(target.id, session.id));
      let releaseReceiving: (() => void) | undefined;
      try {
        const result = Promise.resolve(coordinator.executeQueueItem(target.id));
        const duplicate =
          change === 'duplicate' || change === 'directory-error'
            ? Promise.resolve(coordinator.executeQueueItem(target.id))
            : undefined;
        const added = change === 'enqueue' ? add('new') : undefined;
        if (change === 'edit-other') runtime.updateQueueItem(other.id, 'updated');
        if (change === 'reorder')
          runtime.reorderSessionQueue(session.id, runtime.sessionQueue(session.id).version, [
            other.id,
            target.id
          ]);
        if (change === 'pause') runtime.pauseSessionQueue(session.id);
        if (change === 'edit-target') {
          runtime.updateQueueItem(target.id, 'updated');
          coordinator.updatePreparedInput(target.id, 'updated');
        }
        if (change === 'delete-target') coordinator.deleteQueueItem(target.id);
        if (change === 'claim-target') runtime.claimNextQueueItem(session.id);
        if (change === 'receiving') releaseReceiving = runtime.reserveQueueItem(target.id);
        if (change === 'stopped') stopped = true;
        release();
        if (change === 'directory-error') {
          await expect(result).rejects.toBe(directoryError);
          await expect(duplicate).rejects.toBe(directoryError);
          expect(control).not.toHaveBeenCalled();
          expect(runtime.sessionQueue(session.id).paused).toBe(true);
          rejectDirectory = false;
          await expect(coordinator.executeQueueItem(target.id)).resolves.toMatchObject({
            run: { id: run.id },
            delivery: 'ACCEPTED'
          });
          expect(control).toHaveBeenCalledOnce();
          expect(runtime.sessionQueue(session.id).paused).toBe(false);
        } else if (['edit-target', 'delete-target', 'claim-target', 'stopped'].includes(change)) {
          await expect(result).rejects.toThrow('QUEUE_ITEM_INVALID');
          expect(control).not.toHaveBeenCalled();
          if (change === 'edit-target') {
            await expect(coordinator.executeQueueItem(target.id)).resolves.toMatchObject({
              run: { id: run.id },
              delivery: 'ACCEPTED'
            });
            expect(control).toHaveBeenCalledOnce();
          }
        } else if (change === 'receiving') {
          await expect(result).rejects.toThrow('QUEUE_ITEM_RECEIVING');
          expect(control).not.toHaveBeenCalled();
        } else {
          await expect(result).resolves.toMatchObject({
            run: { id: run.id },
            delivery: 'ACCEPTED'
          });
          if (duplicate)
            await expect(duplicate).resolves.toMatchObject({
              run: { id: run.id },
              delivery: 'ACCEPTED'
            });
          expect(control).toHaveBeenCalledOnce();
          expect(runtime.sessionQueue(session.id)).toMatchObject({
            paused: false,
            itemIds: added ? [target.id, other.id, added.id] : [target.id, other.id]
          });
        }
      } finally {
        release();
        releaseReceiving?.();
        coordinator.clear();
      }
    }
  );

  it('dispatches edited input when successful settle directory validation becomes stale', async () => {
    const { runtime, session } = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resolveExecutionDirectory = vi.fn(async () => session.cwd);
    resolveExecutionDirectory.mockImplementationOnce(async () => {
      await gate;
      return session.cwd;
    });
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      control,
      resolveExecutionDirectory,
      stopped: () => false,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const item = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'settle-edit-race',
      content: 'original input'
    }).item;
    coordinator.prepare(item.id, prepared(item.id, session.id));
    const service = new WorkspaceQueueWorkbenchService({
      runtime,
      coordinator,
      resolve: async (id) => runtime.getAgentSession(id),
      emit: vi.fn(),
      prepareInput: (_runner, input) => input
    });
    try {
      const settled = coordinator.settle({
        submissionId: item.id,
        intent: 'SEND',
        queueBefore: { paused: false, itemIds: [] }
      });
      service.operations()['workspace.queue.message.update']!({
        workspaceId: session.workspaceId,
        queueItemId: item.id,
        content: 'edited input'
      });
      release();
      await expect(settled).resolves.toBe('QUEUED');
      await vi.waitFor(() =>
        expect(control).toHaveBeenCalledWith(
          'run.start',
          expect.objectContaining({ input: 'edited input' })
        )
      );
      expect(control).toHaveBeenCalledOnce();
      expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    } finally {
      release();
      coordinator.clear();
    }
  });

  it.each(['reorder', 'delete'] as const)(
    'rechecks the current queue after a directory rejection overlaps %s',
    async (change) => {
      const { runtime, session } = fixture();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const directoryError = Object.assign(new Error('The execution directory is unavailable.'), {
        code: 'SESSION_EXECUTION_DIRECTORY_INVALID'
      });
      const resolveExecutionDirectory = vi.fn(async () => {
        throw directoryError;
      });
      resolveExecutionDirectory.mockImplementationOnce(async () => {
        await gate;
        throw directoryError;
      });
      const control = vi.fn();
      const coordinator = new ContinuousRunCoordinator({
        executionTerminating: () => undefined,
        keepRunActive: () => false,
        runtime,
        resolveExecutionDirectory,
        control,
        stopped: () => false,
        emitQueue: vi.fn(),
        emitConversation: vi.fn(),
        clearImages: vi.fn(),
        cleanupAttachments: vi.fn(),
        migrateAssets: vi.fn(),
        emitRun: vi.fn(),
        markInterrupted: vi.fn(),
        mcps: () => []
      });
      const first = runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'stale-first',
        content: 'first'
      }).item;
      const second = runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'stale-second',
        content: 'second'
      }).item;
      coordinator.prepare(first.id, prepared(first.id, session.id));
      const retainedInput = prepared(second.id, session.id);
      coordinator.prepare(second.id, retainedInput);
      try {
        const dispatched = coordinator.dispatch(session.id);
        expect(resolveExecutionDirectory).toHaveBeenCalledOnce();
        if (change === 'delete') coordinator.deleteQueueItem(first.id);
        else
          runtime.reorderSessionQueue(session.id, runtime.sessionQueue(session.id).version, [
            second.id,
            first.id
          ]);
        release();
        await dispatched;
        await vi.waitFor(() => expect(runtime.sessionQueue(session.id).paused).toBe(true));
        expect(runtime.sessionQueue(session.id).itemIds).toEqual(
          change === 'delete' ? [second.id] : [second.id, first.id]
        );
        expect(coordinator.pending(second.id)).toBe(retainedInput);
        expect(resolveExecutionDirectory).toHaveBeenCalledTimes(2);
        expect(runtime.listRunsForSession(session.id)).toEqual([]);
        expect(control).not.toHaveBeenCalled();
      } finally {
        release();
        coordinator.clear();
      }
    }
  );

  it('preserves the resumed queue intent across shutdown without starting an execution', async () => {
    const { runtime, session } = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      control,
      stopped: () => false,
      resolveExecutionDirectory: async () => {
        await gate;
        return session.cwd;
      },
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const { item } = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'shutdown-queued',
      content: 'keep this input'
    });
    coordinator.prepare(item.id, prepared(item.id, session.id));
    runtime.pauseSessionQueue(session.id);
    try {
      const resumed = coordinator.resume(session.id);
      coordinator.suspend();
      release();
      await resumed;
      expect(runtime.sessionQueue(session.id)).toMatchObject({ paused: false, itemIds: [item.id] });
      expect(runtime.listRunsForSession(session.id)).toEqual([]);
      expect(control).not.toHaveBeenCalled();
    } finally {
      release();
      coordinator.clear();
    }
  });

  it('retains an idle QueueItem and prepared resources after directory failure, then resumes after repair', async () => {
    const { runtime, session } = fixture();
    const acceptedLeaseRelease = vi.fn();
    const preparedLeaseRelease = vi.fn();
    let retainedLeases = 0;
    let directoryAvailable = false;
    const directoryError = Object.assign(new Error('execution directory unavailable'), {
      code: 'WORKSPACE_DIRECTORY_INVALID'
    });
    const resolveExecutionDirectory = vi.fn(async () => {
      if (!directoryAvailable) throw directoryError;
      return '/workspace/validated';
    });
    const starts: Array<Record<string, unknown>> = [];
    const migrateAssets = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      resolveExecutionDirectory,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets,
      emitRun: vi.fn(),
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(payload);
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      retainEnvironment: () =>
        ++retainedLeases === 1 ? acceptedLeaseRelease : preparedLeaseRelease
    });
    const previous = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'previous-message',
      content: 'previous turn'
    }).run;
    const attachments = [{ name: 'diagram.png', mime: 'image/png', dataBase64: 'cG5n' }];
    const source = {
      sessionId: 'child',
      name: 'Reviewer',
      relation: 'child',
      sendId: crypto.randomUUID()
    } as const;
    const tag = serializeComposerTag('mar_session_origin', source);
    const opener = serializeComposerTag('mar_session_origin', { ...source, delivery: 'start' });
    const accepted = coordinator.accept(
      {
        runId: 'directory-queued',
        sessionId: session.id,
        clientMessageId: 'directory-message',
        content: `${tag}\nqueued with attachment`,
        attachments
      },
      { ACCEPTED_ENVIRONMENT: 'accepted' }
    );
    const item = accepted.queueItem!;
    const input = {
      ...prepared(item.id, session.id),
      input: `${tag}\nprepared queued input`,
      secretEnvironment: { PREPARED_ENVIRONMENT: 'retained' }
    };
    coordinator.prepare(item.id, input);
    runtime.finishRun(previous.id, 'SUCCEEDED');

    try {
      await expect(coordinator.resume(session.id)).rejects.toBe(directoryError);
      expect(runtime.sessionQueue(session.id)).toMatchObject({ paused: true, itemIds: [item.id] });
      expect(runtime.getQueueItem(item.id)).toEqual(item);
      expect(coordinator.pending(item.id)).toBe(input);
      expect(acceptedLeaseRelease).toHaveBeenCalledOnce();
      expect(preparedLeaseRelease).not.toHaveBeenCalled();

      directoryAvailable = true;
      await coordinator.resume(session.id);
      const resumed = runtime.activeSessionRun(session.id)!;
      expect(resumed.clientMessageId).toBe('directory-message');
      expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
      expect(coordinator.pending(resumed.id)).toMatchObject({
        input: `${opener}\nprepared queued input`,
        attachmentPaths: [],
        secretEnvironment: { PREPARED_ENVIRONMENT: 'retained' }
      });
      await coordinator.dispatch(session.id);

      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({
        runId: expect.any(String),
        input: `${opener}\nprepared queued input`,
        cwd: '/workspace/validated'
      });
      const initial = conversationSegments(runtime.conversationTurnForRun(resumed.id)!)[0]!
        .items[0]!;
      expect(initial.payload).toMatchObject({ text: `${opener}\nqueued with attachment` });
      expect(initial.processGroup).toBeUndefined();
      expect(runtime.conversationTurnForRun(resumed.id)).toMatchObject({
        items: [
          expect.objectContaining({
            payload: expect.objectContaining({
              attachments: [
                expect.objectContaining({
                  name: 'diagram.png',
                  runId: starts[0]?.runId,
                  imageIndex: 0
                })
              ]
            })
          })
        ]
      });
      const executionId = runtime.currentExecutionId(resumed.id)!;
      expect(migrateAssets.mock.calls).toEqual([
        [item.id, resumed.id],
        [resumed.id, executionId]
      ]);
      coordinator.remove(executionId);
      expect(preparedLeaseRelease).toHaveBeenCalledOnce();
    } finally {
      coordinator.clear();
    }
    expect(preparedLeaseRelease).toHaveBeenCalledOnce();
  });

  it('settles an accepted Run as rejected when its execution directory cannot be resolved', async () => {
    const { runtime, session } = fixture();
    const directoryError = Object.assign(new Error('execution directory unavailable'), {
      code: 'WORKSPACE_DIRECTORY_INVALID'
    });
    const emitRun = vi.fn();
    const starts: unknown[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      resolveExecutionDirectory: async () => {
        throw directoryError;
      },
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun,
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(payload);
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const accepted = coordinator.accept({
      runId: 'rejected-directory-run',
      sessionId: session.id,
      clientMessageId: 'rejected-directory-message',
      content: 'must be rejected before execution'
    });
    const input = prepared(accepted.run.id, session.id);
    coordinator.prepare(accepted.run.id, input);

    try {
      await coordinator.dispatch(session.id);

      expect(emitRun).toHaveBeenCalledWith(
        accepted.run.id,
        'run.rejected',
        { code: 'WORKSPACE_DIRECTORY_INVALID' },
        'FAILED'
      );
      expect(starts).toEqual([]);
      expect(coordinator.pending(accepted.run.id)).toBe(input);
      expect(runtime.currentExecutionId(accepted.run.id)).toBeUndefined();
    } finally {
      coordinator.clear();
    }
  });

  it('does not create a Turn or Execution when directory validation fails before an active Run continuation', async () => {
    const { runtime, session } = fixture();
    let directoryAvailable = true;
    const directoryError = Object.assign(new Error('execution directory unavailable'), {
      code: 'WORKSPACE_DIRECTORY_INVALID'
    });
    const resolveExecutionDirectory = vi.fn(async () => {
      if (!directoryAvailable) throw directoryError;
      return '/workspace/validated';
    });
    const starts: Array<Record<string, unknown>> = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      resolveExecutionDirectory,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(payload);
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'active-directory-run',
      sessionId: session.id,
      clientMessageId: 'active-directory-message',
      content: 'first turn'
    });
    coordinator.prepare(first.run.id, prepared(first.run.id, session.id));
    const queued = coordinator.accept({
      runId: 'waiting-directory-turn',
      sessionId: session.id,
      clientMessageId: 'waiting-directory-message',
      content: 'waiting next turn'
    });
    const input = prepared(queued.queueItem!.id, session.id);
    coordinator.prepare(queued.queueItem!.id, input);

    try {
      await coordinator.dispatch(session.id);
      const firstExecutionId = String(starts[0]?.runId);
      runtime.appendRunEvent({
        runId: firstExecutionId,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      coordinator.remove(firstExecutionId);
      const turnCount = runtime.listConversationTurns({ sessionId: session.id }).turns.length;
      directoryAvailable = false;

      await expect(coordinator.dispatch(session.id)).resolves.toBeUndefined();

      expect(runtime.sessionQueue(session.id)).toMatchObject({
        paused: true,
        itemIds: [queued.queueItem!.id]
      });
      expect(runtime.getQueueItem(queued.queueItem!.id)).toBe(queued.queueItem);
      expect(coordinator.pending(queued.queueItem!.id)).toBe(input);
      expect(runtime.currentExecutionId(first.run.id)).toBeUndefined();
      expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toHaveLength(
        turnCount
      );
      expect(starts).toHaveLength(1);
    } finally {
      coordinator.clear();
    }
  });

  it('rechecks reordered, deleted, and paused queue state across concurrent same-session directory checks', async () => {
    const { runtime, session } = fixture();
    let blockDirectoryChecks = false;
    let enteredChecks = 0;
    let releaseDirectoryGate!: () => void;
    let signalBothChecks!: () => void;
    const directoryGate = new Promise<void>((resolve) => {
      releaseDirectoryGate = resolve;
    });
    const bothChecksEntered = new Promise<void>((resolve) => {
      signalBothChecks = resolve;
    });
    const resolveExecutionDirectory = vi.fn(async () => {
      if (blockDirectoryChecks) {
        enteredChecks += 1;
        if (enteredChecks === 2) signalBothChecks();
        await directoryGate;
      }
      return '/workspace/validated';
    });
    const starts: Array<Record<string, unknown>> = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      resolveExecutionDirectory,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(payload);
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'gate-active-run',
      sessionId: session.id,
      clientMessageId: 'gate-active-message',
      content: 'active turn'
    });
    coordinator.prepare(first.run.id, prepared(first.run.id, session.id));
    const firstQueued = coordinator.accept({
      runId: 'gate-first-queued',
      sessionId: session.id,
      clientMessageId: 'gate-first-message',
      content: 'will be removed'
    });
    const secondQueued = coordinator.accept({
      runId: 'gate-second-queued',
      sessionId: session.id,
      clientMessageId: 'gate-second-message',
      content: 'retained after deletion'
    });
    const thirdQueued = coordinator.accept({
      runId: 'gate-third-queued',
      sessionId: session.id,
      clientMessageId: 'gate-third-message',
      content: 'reordered to the head'
    });
    const firstQueuedInput = prepared(firstQueued.queueItem!.id, session.id);
    const secondQueuedInput = prepared(secondQueued.queueItem!.id, session.id);
    const thirdQueuedInput = prepared(thirdQueued.queueItem!.id, session.id);
    coordinator.prepare(firstQueued.queueItem!.id, firstQueuedInput);
    coordinator.prepare(secondQueued.queueItem!.id, secondQueuedInput);
    coordinator.prepare(thirdQueued.queueItem!.id, thirdQueuedInput);

    try {
      await coordinator.dispatch(session.id);
      const firstExecutionId = String(starts[0]?.runId);
      runtime.appendRunEvent({
        runId: firstExecutionId,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      coordinator.remove(firstExecutionId);
      const turnCount = runtime.listConversationTurns({ sessionId: session.id }).turns.length;
      blockDirectoryChecks = true;
      const pendingChecks = [coordinator.dispatch(session.id), coordinator.dispatch(session.id)];
      await bothChecksEntered;

      const queue = runtime.sessionQueue(session.id);
      runtime.reorderSessionQueue(session.id, queue.version, [
        thirdQueued.queueItem!.id,
        firstQueued.queueItem!.id,
        secondQueued.queueItem!.id
      ]);
      coordinator.deleteQueueItem(firstQueued.queueItem!.id);
      runtime.pauseSessionQueue(session.id);
      releaseDirectoryGate();
      await Promise.all(pendingChecks);

      expect(runtime.sessionQueue(session.id)).toMatchObject({
        paused: true,
        itemIds: [thirdQueued.queueItem!.id, secondQueued.queueItem!.id]
      });
      expect(coordinator.pending(firstQueued.queueItem!.id)).toBeUndefined();
      expect(coordinator.pending(secondQueued.queueItem!.id)).toBe(secondQueuedInput);
      expect(coordinator.pending(thirdQueued.queueItem!.id)).toBe(thirdQueuedInput);
      expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toHaveLength(
        turnCount
      );
      expect(starts).toHaveLength(1);

      blockDirectoryChecks = false;
      await coordinator.resume(session.id);
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      expect(runtime.currentExecutionId(first.run.id)).toBe(String(starts[1]?.runId));
      expect(runtime.sessionQueue(session.id).itemIds).toEqual([secondQueued.queueItem!.id]);
      expect(runtime.conversationTurnForExecution(String(starts[1]?.runId))?.runId).toBe(
        first.run.id
      );
      await Promise.all([coordinator.dispatch(session.id), coordinator.dispatch(session.id)]);
      expect(starts).toHaveLength(2);
    } finally {
      releaseDirectoryGate();
      coordinator.clear();
    }
  });

  it('keeps an active Run and paused queue unchanged when settle directory admission races with pause', async () => {
    const { runtime, session } = fixture();
    let waitForDirectory = false;
    let releaseDirectoryGate!: () => void;
    let signalDirectoryCheck!: () => void;
    const directoryGate = new Promise<void>((resolve) => {
      releaseDirectoryGate = resolve;
    });
    const directoryCheckEntered = new Promise<void>((resolve) => {
      signalDirectoryCheck = resolve;
    });
    const resolveExecutionDirectory = vi.fn(async () => {
      if (waitForDirectory) {
        signalDirectoryCheck();
        await directoryGate;
      }
      return '/workspace/validated';
    });
    const starts: Array<Record<string, unknown>> = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      resolveExecutionDirectory,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(payload);
      },
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const active = coordinator.accept({
      runId: 'settle-active-run',
      sessionId: session.id,
      clientMessageId: 'settle-active-message',
      content: 'active input'
    });
    coordinator.prepare(active.run.id, prepared(active.run.id, session.id));
    const queued = coordinator.accept({
      runId: 'settle-queued-item',
      sessionId: session.id,
      clientMessageId: 'settle-queued-message',
      content: 'keep queued while paused'
    });
    const queuedInput = prepared(queued.queueItem!.id, session.id);
    coordinator.prepare(queued.queueItem!.id, queuedInput);

    try {
      await coordinator.dispatch(session.id);
      const executionId = String(starts[0]?.runId);
      const turnCount = runtime.listConversationTurns({ sessionId: session.id }).turns.length;
      const queueBefore = runtime.sessionQueue(session.id);
      waitForDirectory = true;
      const settling = coordinator.settle({
        submissionId: queued.queueItem!.id,
        intent: 'QUEUE',
        queueBefore: { paused: queueBefore.paused, itemIds: queueBefore.itemIds }
      });
      await directoryCheckEntered;

      runtime.pauseSessionQueue(session.id);
      releaseDirectoryGate();
      await expect(settling).resolves.toBe('QUEUED');

      expect(runtime.sessionQueue(session.id)).toMatchObject({
        paused: true,
        itemIds: [queued.queueItem!.id]
      });
      expect(runtime.getQueueItem(queued.queueItem!.id)).toBe(queued.queueItem);
      expect(coordinator.pending(queued.queueItem!.id)).toBe(queuedInput);
      expect(runtime.currentExecutionId(active.run.id)).toBe(executionId);
      expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toHaveLength(
        turnCount
      );
      expect(starts).toHaveLength(1);
    } finally {
      releaseDirectoryGate();
      coordinator.clear();
    }
  });
});
