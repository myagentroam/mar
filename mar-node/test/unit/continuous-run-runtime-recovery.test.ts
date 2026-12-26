import { fixture, prepared } from './support/continuous-run-runtime-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { resolveMarctlCaller } from '../../src/service/marctl-caller.js';
import { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import { RunWorkbenchService } from '../../src/service/run-workbench-service.js';

describe('Node continuous Run lifecycle', () => {
  it('resumes the FIFO after a paused queue and continues the existing QueueItem', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const emitQueue = vi.fn((_workspaceId: string, sessionId: string) =>
      runtime.sessionQueue(sessionId)
    );
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => {
        if (operation === 'run.start') starts.push(String(payload.runId));
      },
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const previous = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'previous-run',
      content: 'previous message'
    }).run;
    runtime.finishRun(previous.id, 'INTERRUPTED');
    runtime.removeTerminalRun(previous.id);
    const waiting = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'waiting-message',
      content: 'original queued message'
    }).item;
    coordinator.prepare(waiting.id, prepared(waiting.id, session.id));
    runtime.pauseSessionQueue(session.id);
    const pausedVersion = runtime.sessionQueue(session.id).version;
    const resumed = coordinator.accept({
      runId: 'new-run-after-pause',
      sessionId: session.id,
      clientMessageId: 'new-message',
      content: 'continue sending'
    });
    coordinator.prepare(resumed.run.id, prepared(resumed.run.id, session.id));

    expect(
      coordinator.settle({
        submissionId: resumed.run.id,
        intent: 'QUEUE',
        queuePauseVersion: pausedVersion,
        queueBefore: { paused: true, itemIds: [waiting.id] }
      })
    ).toBe('STARTED');
    expect(runtime.sessionQueue(session.id).paused).toBe(false);
    expect(emitQueue).toHaveBeenCalledExactlyOnceWith(session.workspaceId, session.id);
    expect(emitQueue).toHaveLastReturnedWith({
      version: pausedVersion + 1,
      paused: false,
      itemIds: [waiting.id]
    });
    await coordinator.dispatch(session.id);
    expect(starts).toHaveLength(1);
    const resumedExecutionId = starts[0]!;
    runtime.appendRunEvent({
      runId: resumedExecutionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(resumedExecutionId);
    await coordinator.dispatch(session.id);
    expect(starts).toHaveLength(2);
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
  });
  it('lets the coordinator claim the queue head and create the next Execution after the current Execution terminates', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const projectedTurns: unknown[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: (turn) => projectedTurns.push(turn),
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => {
        if (operation === 'run.start' && typeof payload.runId === 'string')
          starts.push(payload.runId);
      },
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'run-1',
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'first message'
    });
    coordinator.prepare(first.run.id, prepared(first.run.id, session.id));
    const second = coordinator.accept({
      runId: 'queue-1',
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'second message',
      attachments: [{ name: 'diagram.png', mime: 'image/png', dataBase64: 'cG5n' }]
    });
    coordinator.prepare(second.queueItem!.id, prepared(second.queueItem!.id, session.id));

    await coordinator.dispatch(session.id);
    const firstExecutionId = starts[0]!;
    runtime.appendRunEvent({
      runId: firstExecutionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(firstExecutionId);
    await coordinator.dispatch(session.id);

    expect(starts).toHaveLength(2);
    expect(starts[1]).not.toBe(firstExecutionId);
    expect(projectedTurns.at(-1)).toMatchObject({
      items: [
        expect.objectContaining({
          payload: expect.objectContaining({
            attachments: [expect.objectContaining({ runId: starts[1], imageIndex: 0 })]
          })
        })
      ]
    });
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toMatchObject([
      { runId: first.run.id, status: 'SUCCEEDED' },
      { runId: first.run.id, status: 'PREPARING' }
    ]);
  });
  it('waits for queue-head preparation to finish before claiming it when the current Execution finishes first', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => {
        if (operation === 'run.start' && typeof payload.runId === 'string')
          starts.push(payload.runId);
      },
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'run-1',
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'first message'
    });
    coordinator.prepare(first.run.id, prepared(first.run.id, session.id));
    const second = coordinator.accept({
      runId: 'queue-1',
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'second message'
    });

    await coordinator.dispatch(session.id);
    const firstExecutionId = starts[0]!;
    runtime.appendRunEvent({
      runId: firstExecutionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(firstExecutionId);

    await expect(coordinator.dispatch(session.id)).resolves.toBeUndefined();
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([second.queueItem!.id]);
    expect(starts).toHaveLength(1);

    coordinator.prepare(second.queueItem!.id, prepared(second.queueItem!.id, session.id));
    await coordinator.dispatch(session.id);
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(starts).toHaveLength(2);
  });
  it('settles the continuous Run when the last QueueItem fails preparation after the current Execution ended', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const terminal: { runId: string; status?: string }[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: (runId, _eventType, _payload, status) =>
        terminal.push({ runId, ...(status === undefined ? {} : { status }) }),
      control: (operation, payload) => {
        if (operation === 'run.start' && typeof payload.runId === 'string')
          starts.push(payload.runId);
      },
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'run-1',
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'first message'
    });
    coordinator.prepare(first.run.id, prepared(first.run.id, session.id));
    const second = coordinator.accept({
      runId: 'queue-1',
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'second message'
    });

    await coordinator.dispatch(session.id);
    const firstExecutionId = starts[0]!;
    runtime.appendRunEvent({
      runId: firstExecutionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(firstExecutionId);

    coordinator.failPreparation(second.queueItem!.id, 'MESSAGE_PREPARATION_FAILED');

    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(terminal).toEqual([{ runId: first.run.id, status: 'FAILED' }]);
  });
  it('claims multiple QueueItems in order within one Run without changing runId or startedAt', () => {
    const { runtime, session } = fixture();
    const first = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'first message',
      initiatedByUserId: 7
    }).run;
    const firstExecution = runtime.createExecution(first.id);
    runtime.appendRunEvent({
      runId: firstExecution.id,
      sequence: 1,
      eventType: 'run.running',
      payload: {},
      status: 'RUNNING'
    });
    const second = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'second message',
      initiatedByUserId: 7
    }).item;

    runtime.appendRunEvent({
      runId: firstExecution.id,
      sequence: 2,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    expect(runtime.currentExecutionId(first.id)).toBeUndefined();
    const claimed = runtime.claimNextQueueItem(session.id);
    expect(claimed?.item.id).toBe(second.id);
    expect(runtime.findMessageSubmission(session.id, 'message-2')).toMatchObject({
      kind: 'run',
      run: { id: first.id }
    });
    const secondExecution = runtime.createExecution(first.id);

    expect(secondExecution.id).not.toBe(firstExecution.id);
    expect(runtime.conversationTurnForRun(first.id)?.id).toBe(claimed?.turn.id);
    expect(runtime.conversationTurnForRun(firstExecution.id)?.id).toBe(claimed?.turn.id);
    expect(runtime.conversationTurnForRun(secondExecution.id)?.id).toBe(claimed?.turn.id);
    expect(runtime.conversationTurnForExecution(firstExecution.id)?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'user_message',
          payload: expect.objectContaining({ text: 'first message' })
        })
      ])
    );
    expect(runtime.conversationTurnForExecution(secondExecution.id)?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'user_message',
          payload: expect.objectContaining({ text: 'second message' })
        })
      ])
    );
    expect(runtime.activeSessionRun(session.id)).toMatchObject({
      id: first.id,
      startedAt: first.startedAt,
      status: 'RUNNING'
    });
    expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toMatchObject([
      { runId: first.id, status: 'SUCCEEDED' },
      { runId: first.id, status: 'PREPARING' }
    ]);
  });
  it('preserves the Execution association of a bounded historical Turn after Run cleanup', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'message-terminal',
      content: 'terminal history'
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

    expect(runtime.getRun(run.id)).toBeUndefined();
    expect(runtime.conversationTurnForRun(run.id)).toMatchObject({
      runId: run.id,
      status: 'SUCCEEDED'
    });
    expect(runtime.conversationTurnForRun('unknown-run')).toBeUndefined();
    expect(runtime.conversationTurnForExecution(execution.id)).toMatchObject({
      runId: run.id,
      status: 'SUCCEEDED'
    });

    runtime.resetAgentSessionHistory(session.id, 1_000);
    expect(runtime.conversationTurnForRun(run.id)).toBeUndefined();
    expect(runtime.conversationTurnForExecution(execution.id)).toBeUndefined();
  });
  it('interrupts the current Execution and keeps the same Run when a QueueItem is run immediately', async () => {
    const { runtime, session } = fixture();
    const interrupted: string[] = [];
    const controls: { operation: string; payload: Record<string, unknown> }[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => controls.push({ operation, payload }),
      stopped: () => false,
      markInterrupted: (executionId) => interrupted.push(executionId),
      mcps: () => []
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'active',
      content: 'running'
    }).run;
    const execution = runtime.createExecution(run.id);
    const queued = coordinator.accept({
      runId: 'queued',
      sessionId: session.id,
      clientMessageId: 'queued',
      content: 'run with priority'
    });
    coordinator.prepare(queued.queueItem!.id, prepared(queued.queueItem!.id, session.id));

    await expect(coordinator.executeQueueItem(queued.queueItem!.id)).resolves.toMatchObject({
      run: { id: run.id },
      delivery: 'ACCEPTED'
    });
    expect(interrupted).toEqual([execution.id]);
    expect(controls).toEqual([{ operation: 'run.interrupt', payload: { runId: execution.id } }]);
  });
  it('rejects additional input from another user during an active Run', () => {
    const { runtime, session } = fixture();
    runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'owner-message',
      content: 'start',
      initiatedByUserId: 7
    });

    expect(() =>
      runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'other-message',
        content: 'unauthorized append',
        initiatedByUserId: 8
      })
    ).toThrow('RUN_OWNED_BY_ANOTHER_USER');
  });
  it('rejects additional queue entries from another user after the first user claims an ownerless Run', () => {
    const { runtime, session } = fixture();
    runtime.adoptRun({
      runId: 'ownerless-run-with-queue',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'ownerless-session-with-queue'
    });
    runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'owner-queued-message',
      content: 'run later',
      initiatedByUserId: 7
    });

    expect(() =>
      runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'other-queued-message',
        content: 'unauthorized queue entry',
        initiatedByUserId: 8
      })
    ).toThrow('RUN_OWNED_BY_ANOTHER_USER');
  });
  it('prioritizes queued input after stopping an immediate command Run with no Execution and waits for command completion', async () => {
    const { runtime, session } = fixture();
    const control = vi.fn();
    const markInterrupted = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control,
      stopped: () => false,
      markInterrupted,
      mcps: () => []
    });
    const commandRun = runtime.adoptRun({
      runId: 'compact-command-run',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'thread-command'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 1,
      eventType: 'run.running',
      payload: {},
      status: 'RUNNING'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 2,
      eventType: 'conversation.item',
      payload: {
        itemId: 'compact-command',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED', summary: null },
        merge: true
      }
    });
    const queued = coordinator.accept({
      runId: 'replacement-message',
      sessionId: session.id,
      clientMessageId: 'replacement-message',
      content: 'prioritize after compaction completes'
    });
    coordinator.prepare(queued.queueItem!.id, prepared(queued.queueItem!.id, session.id));

    expect(
      coordinator.settle({
        submissionId: queued.queueItem!.id,
        intent: 'REPLACE_CURRENT',
        queueBefore: { paused: false, itemIds: [] },
        activeRunId: commandRun.id
      })
    ).toBe('QUEUED');
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([queued.queueItem!.id]);
    expect(runtime.getRun(commandRun.id)?.status).toBe('RUNNING');
    expect(markInterrupted).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();

    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 3,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    await coordinator.dispatch(session.id);

    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(control).toHaveBeenCalledWith(
      'run.start',
      expect.objectContaining({ input: 'message' })
    );
  });
  it('allows the user who claims a QueueItem in an ownerless Run to interrupt later Executions', async () => {
    const { runtime, session } = fixture();
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control,
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const commandRun = runtime.adoptRun({
      runId: 'ownerless-command-run',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'ownerless-command-session'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 1,
      eventType: 'run.running',
      payload: {},
      status: 'RUNNING'
    });
    const queued = coordinator.accept({
      runId: 'owned-queued-message',
      sessionId: session.id,
      clientMessageId: 'owned-queued-message',
      content: 'continue after command completion',
      initiatedByUserId: 7
    });
    coordinator.prepare(queued.queueItem!.id, prepared(queued.queueItem!.id, session.id));

    await coordinator.dispatch(session.id);

    expect(runtime.getRun(commandRun.id)?.initiatedByUserId).toBe(7);
    const executionId = runtime.currentExecutionId(commandRun.id);
    expect(executionId).toBeDefined();
    const service = new RunWorkbenchService({
      runtime,
      readImage: async () => undefined,
      respondUserInput: vi.fn(),
      pauseQueue: vi.fn(),
      runInterrupted: vi.fn(),
      emitRun: vi.fn(),
      control,
      markInterrupted: vi.fn()
    });
    const interrupt = service.operations()['run.interrupt'];
    expect(() =>
      interrupt?.({
        runId: commandRun.id,
        __requestUserId: 8
      })
    ).toThrow('RUN_OWNED_BY_ANOTHER_USER');
    expect(() =>
      interrupt?.({
        runId: commandRun.id,
        __requestUserId: 7
      })
    ).not.toThrow();
    expect(control).toHaveBeenCalledWith('run.interrupt', { runId: executionId });
  });
  it('stops the current Session execution while preserving the existing user ownership check', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'new-task',
      content: 'new objective',
      initiatedByUserId: 7
    }).run;
    const execution = runtime.createExecution(run.id);
    const clearGoal = vi.fn(() => ({ goalExit: { status: 'stopped' } }));
    const control = vi.fn();
    const service = new RunWorkbenchService({
      runtime,
      readImage: async () => undefined,
      respondUserInput: vi.fn(),
      pauseQueue: vi.fn(),
      runInterrupted: clearGoal,
      emitRun: vi.fn(),
      control,
      markInterrupted: vi.fn()
    });
    expect(() => service.stopAgentSession({ sessionId: session.id, requestUserId: 8 })).toThrow(
      'RUN_OWNED_BY_ANOTHER_USER'
    );
    expect(clearGoal).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(runtime.getRun(run.id)?.status).toBe('RUNNING');
    expect(service.stopAgentSession({ sessionId: session.id, requestUserId: 7 })).toMatchObject({
      goalExit: { status: 'stopped' }
    });
    expect(clearGoal).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledWith('run.cancel', { runId: execution.id });
  });
  it('uses the root Run ID to interrupt the Runner after an immediate command creates an item-only Turn', () => {
    const { runtime, session } = fixture();
    const control = vi.fn();
    const commandRun = runtime.adoptRun({
      runId: 'item-only-command-run',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'item-only-command-session',
      initiatedByUserId: 7
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 1,
      eventType: 'conversation.item',
      payload: {
        itemId: 'command-compaction',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED', summary: null }
      }
    });
    expect(runtime.conversationTurnForRun(commandRun.id)?.userItemId).toBeNull();
    const service = new RunWorkbenchService({
      runtime,
      readImage: async () => undefined,
      respondUserInput: vi.fn(),
      pauseQueue: vi.fn(),
      runInterrupted: vi.fn(),
      emitRun: vi.fn(),
      control,
      markInterrupted: vi.fn()
    });

    expect(() =>
      service.operations()['run.interrupt']?.({
        runId: commandRun.id,
        __requestUserId: 7
      })
    ).not.toThrow();
    expect(control).toHaveBeenCalledWith('run.interrupt', { runId: commandRun.id });
  });
  it('does not terminate the command Run when queued-message preparation fails during an immediate command', () => {
    const { runtime, session } = fixture();
    const emitRun = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun,
      control: () => undefined,
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const commandRun = runtime.adoptRun({
      runId: 'compact-command-preparation-failure',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'thread-command-failure'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 1,
      eventType: 'run.running',
      payload: {},
      status: 'RUNNING'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 2,
      eventType: 'conversation.item',
      payload: {
        itemId: 'compact-command-failure',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED', summary: null },
        merge: true
      }
    });
    const queued = coordinator.accept({
      runId: 'failed-replacement-message',
      sessionId: session.id,
      clientMessageId: 'failed-replacement-message',
      content: 'attachment preparation failed'
    });

    coordinator.failPreparation(queued.queueItem!.id, 'COMPOSER_ATTACHMENT_UNAVAILABLE');

    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(runtime.getRun(commandRun.id)?.status).toBe('RUNNING');
    expect(emitRun).not.toHaveBeenCalled();
  });
  it('releases the Run according to the command result when the last QueueItem fails after command completion', () => {
    const { runtime, session } = fixture();
    const emitRun = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun,
      control: () => undefined,
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const commandRun = runtime.adoptRun({
      runId: 'completed-compact-command',
      sessionId: session.id,
      runner: session.runner,
      cwd: session.cwd,
      externalSessionId: 'completed-command-session'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 1,
      eventType: 'run.running',
      payload: {},
      status: 'RUNNING'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 2,
      eventType: 'conversation.item',
      payload: {
        itemId: 'completed-compact-item',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED', summary: null },
        merge: true
      }
    });
    const queued = coordinator.accept({
      runId: 'failed-after-command-completion',
      sessionId: session.id,
      clientMessageId: 'failed-after-command-completion',
      content: 'attachment preparation failed'
    });
    runtime.appendRunEvent({
      runId: commandRun.id,
      sequence: 3,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });

    coordinator.failPreparation(queued.queueItem!.id, 'COMPOSER_ATTACHMENT_UNAVAILABLE');

    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(emitRun).toHaveBeenCalledWith(commandRun.id, 'run.completed', {}, 'SUCCEEDED');
  });
  it('creates a new Run from the queue head when a paused queue resumes', () => {
    const { runtime, session } = fixture();
    const initial = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'initial',
      content: 'initial task',
      initiatedByUserId: 7
    }).run;
    const queued = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'queued',
      content: 'retained task',
      initiatedByUserId: 7
    }).item;
    runtime.pauseSessionQueue(session.id);
    runtime.finishRun(initial.id, 'INTERRUPTED');

    runtime.resumeSessionQueue(session.id);
    const resumed = runtime.startRunFromQueueItem(queued.id);

    expect(resumed.run.id).not.toBe(initial.id);
    expect(resumed.run.clientMessageId).toBe('queued');
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
  });
  it('settles a late terminal state on the old Turn without replacing the current Execution', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'first',
      content: 'first message'
    }).run;
    const first = runtime.createExecution(run.id);
    runtime.appendRunEvent({
      runId: first.id,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'second',
      content: 'second message'
    });
    runtime.claimNextQueueItem(session.id);
    expect(runtime.latestSessionExecution(session.id)).toBeUndefined();
    const current = runtime.createExecution(run.id);

    runtime.appendRunEvent({
      runId: first.id,
      sequence: 2,
      eventType: 'run.completed',
      payload: { duplicate: true },
      status: 'SUCCEEDED'
    });

    expect(runtime.currentExecutionId(run.id)).toBe(current.id);
    expect(runtime.activeSessionRun(session.id)?.id).toBe(run.id);
    expect(runtime.latestSessionExecution(session.id)).toMatchObject({
      executionId: current.id,
      runId: run.id,
      status: 'RUNNING'
    });
    expect(runtime.executionSnapshot(first.id)).toMatchObject({
      executionId: first.id,
      runId: run.id,
      status: 'SUCCEEDED'
    });
  });
  it('projects only a controlled image reference when an active Run claims an image-bearing queue message', () => {
    const { runtime, session } = fixture();
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'first',
      content: 'first message'
    }).run;
    runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'image',
      content: 'view image',
      attachments: [{ name: 'diagram.png', mime: 'image/png', dataBase64: 'cG5n' }]
    });

    const claimed = runtime.claimNextQueueItem(session.id);

    expect(claimed?.turn.items[0]?.payload).toMatchObject({
      attachments: [
        {
          name: 'diagram.png',
          mime: 'image/png',
          byteSize: 3,
          runId: run.id,
          imageIndex: 0
        }
      ]
    });
    expect(JSON.stringify(claimed?.turn)).not.toContain('dataBase64');
  });
});
describe('external QUEUE recovery', () => {
  function setup(goalActive = false) {
    const { runtime, session } = fixture();
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      control,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      goalActive: () => goalActive
    });
    const add = (id: string) => {
      const before = runtime.sessionQueue(session.id);
      const pauseVersion = runtime.sessionQueuePauseVersion(session.id);
      const accepted = coordinator.accept({
        runId: id,
        sessionId: session.id,
        clientMessageId: id,
        content: id
      });
      const submissionId = accepted.queueItem?.id ?? accepted.run.id;
      coordinator.prepare(submissionId, { ...prepared(id, session.id), input: id });
      return {
        sessionId: session.id,
        submissionId,
        queueBefore: before,
        ...(pauseVersion === undefined ? {} : { queuePauseVersion: pauseVersion }),
        intent: 'QUEUE' as const,
        externalInput: true,
        accepted
      };
    };
    return { runtime, session, coordinator, control, add };
  }

  it.each([false, true])(
    'keeps active input running and recovers a paused FIFO=%s',
    async (paused) => {
      const { runtime, session, coordinator, control, add } = setup();
      const initial = add('initial');
      await coordinator.settle(initial);
      await coordinator.dispatch(session.id);
      const first = add('old-first');
      await coordinator.settle(first);
      const second = add('old-second');
      await coordinator.settle(second);
      if (paused) runtime.pauseSessionQueue(session.id);
      const next = add('new');
      expect(await coordinator.settle(next)).toBe('QUEUED');
      expect(runtime.sessionQueue(session.id)).toMatchObject({
        paused: false,
        itemIds: [first.submissionId, second.submissionId, next.submissionId]
      });
      expect(control.mock.calls.map((call) => call[0])).toEqual(['run.start']);
      coordinator.suspend();
    }
  );

  it('starts a new external QUEUE ahead of the stopped FIFO and retains old relative order', async () => {
    const { runtime, session, coordinator, control, add } = setup();
    const initial = add('initial');
    await coordinator.settle(initial);
    await coordinator.dispatch(session.id);
    const first = add('old-first');
    await coordinator.settle(first);
    const second = add('old-second');
    await coordinator.settle(second);
    runtime.pauseSessionQueue(session.id);
    runtime.finishRun(initial.accepted.run.id, 'INTERRUPTED');
    runtime.removeTerminalRun(initial.accepted.run.id);
    const next = add('new');
    expect(await coordinator.settle(next)).toBe('STARTED');
    await coordinator.dispatch(session.id);
    expect(runtime.sessionQueue(session.id)).toMatchObject({
      paused: false,
      itemIds: [first.submissionId, second.submissionId]
    });
    expect(
      control.mock.calls.filter((call) => call[0] === 'run.start').map((call) => call[1].input)
    ).toEqual(['initial', 'new']);
    coordinator.suspend();
  });

  it.each([false, true])(
    'defers cancellation recovery and honors a later explicit pause=%s',
    async (pauseAgain) => {
      const { runtime, session, coordinator, control, add } = setup();
      const initial = add('initial');
      await coordinator.settle(initial);
      await coordinator.dispatch(session.id);
      const old = add('old');
      await coordinator.settle(old);
      runtime.pauseSessionQueue(session.id);
      runtime.transitionRun(initial.accepted.run.id, 'CANCELLING');
      const next = add('new');
      expect(await coordinator.settle(next)).toBe('QUEUED');
      const duplicate = coordinator.accept({
        runId: 'duplicate',
        sessionId: session.id,
        clientMessageId: 'new',
        content: 'new'
      });
      expect(duplicate.created).toBe(false);
      expect(duplicate.queueItem?.id).toBe(next.submissionId);
      await coordinator.dispatch(session.id);
      expect(runtime.sessionQueue(session.id).paused).toBe(true);
      expect(control).toHaveBeenCalledTimes(1);
      if (pauseAgain) runtime.pauseSessionQueue(session.id);
      runtime.finishRun(initial.accepted.run.id, 'INTERRUPTED');
      runtime.removeTerminalRun(initial.accepted.run.id);
      coordinator.runTerminated(session.id);
      if (pauseAgain) {
        await coordinator.dispatch(session.id);
        expect(runtime.sessionQueue(session.id)).toMatchObject({
          paused: true,
          itemIds: [old.submissionId, next.submissionId]
        });
        expect(control).toHaveBeenCalledTimes(1);
      } else {
        await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
        expect(control.mock.calls[1]?.[1].input).toBe('new');
        expect(runtime.sessionQueue(session.id)).toMatchObject({
          paused: false,
          itemIds: [old.submissionId]
        });
      }
      coordinator.suspend();
    }
  );

  it('retains Goal FIFO admission and does not resume for internal QUEUE input', async () => {
    const { runtime, session, coordinator, add } = setup(true);
    const initial = add('initial');
    await coordinator.settle(initial);
    await coordinator.dispatch(session.id);
    const old = add('old');
    await coordinator.settle(old);
    runtime.pauseSessionQueue(session.id);
    const internal = add('goal:next');
    expect(await coordinator.settle({ ...internal, externalInput: false })).toBe('QUEUED');
    expect(runtime.sessionQueue(session.id).paused).toBe(true);
    const next = add('user');
    expect(await coordinator.settle(next)).toBe('QUEUED');
    expect(runtime.sessionQueue(session.id)).toMatchObject({
      paused: false,
      itemIds: [old.submissionId, internal.submissionId, next.submissionId]
    });
    coordinator.suspend();
  });
});
describe('explicit queue recovery during cancellation', () => {
  it('dispatches resumed input after a cancellation-time dispatch returns without starting work', async () => {
    const { runtime, session } = fixture();
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      control,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      markInterrupted: vi.fn(),
      mcps: () => [],
      stopped: () => false
    });
    const initial = coordinator.accept({
      runId: 'initial',
      sessionId: session.id,
      clientMessageId: 'initial',
      content: 'initial'
    });
    coordinator.prepare(initial.run.id, prepared(initial.run.id, session.id));
    await coordinator.dispatch(session.id);
    const executionId = runtime.currentExecutionId(initial.run.id)!;
    runtime.pauseSessionQueue(session.id);
    runtime.transitionRun(initial.run.id, 'CANCELLING');
    const dispatch = vi.spyOn(coordinator, 'dispatch');
    await coordinator.resume(session.id);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    const queueBefore = runtime.sessionQueue(session.id);
    const next = coordinator.accept({
      runId: 'next',
      sessionId: session.id,
      clientMessageId: 'next',
      content: 'next'
    });
    coordinator.prepare(next.queueItem!.id, { ...prepared('next', session.id), input: 'next' });
    expect(
      await coordinator.settle({
        submissionId: next.queueItem!.id,
        intent: 'QUEUE',
        externalInput: true,
        queueBefore
      })
    ).toBe('QUEUED');
    expect(control).toHaveBeenCalledOnce();
    runtime.appendRunEvent({
      runId: executionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'INTERRUPTED'
    });
    coordinator.remove(executionId);
    runtime.finishRun(initial.run.id, 'INTERRUPTED');
    runtime.removeTerminalRun(initial.run.id);
    coordinator.runTerminated(session.id);
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
    expect(control.mock.calls[1]![1].input).toBe('next');
    coordinator.suspend();
  });
});
describe('public Run approval decisions', () => {
  it.each(['APPROVED', 'REJECTED'] as const)(
    'delivers %s to the actual Execution and preserves ownership checks',
    (decision) => {
      const { runtime, session, advance } = fixture();
      const run = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'approval',
        content: 'Please work',
        initiatedByUserId: 7
      }).run;
      const execution = runtime.createExecution(run.id);
      const approval = runtime.createApproval({
        runId: execution.id,
        approvalId: 'approval',
        expiresAt: 10_000,
        payload: { toolName: 'exec', input: 'private' }
      });
      const control = vi.fn();
      const service = new RunWorkbenchService({
        runtime,
        control,
        readImage: async () => undefined,
        respondUserInput: vi.fn(),
        pauseQueue: vi.fn(),
        runInterrupted: vi.fn(),
        emitRun: vi.fn(),
        markInterrupted: vi.fn()
      });
      const decide = service.operations()['run.approval.decide']!;
      const input = { runId: run.id, approvalId: approval.id, decision, __requestUserId: 7 };
      expect(() => decide({ ...input, __requestUserId: 8 })).toThrow('RUN_OWNED_BY_ANOTHER_USER');
      expect(control).not.toHaveBeenCalled();
      expect(() => decide({ ...input, runId: 'wrong-run' })).toThrow('APPROVAL_NOT_FOUND');
      expect(() => decide({ ...input, workspaceId: 'foreign' })).toThrow('APPROVAL_NOT_FOUND');
      expect(() => decide({ ...input, sessionId: 'foreign' })).toThrow('APPROVAL_NOT_FOUND');
      expect(runtime.getApproval(approval.id)?.status).toBe('PENDING');
      expect(control).not.toHaveBeenCalled();
      expect(decide(input)).toMatchObject({ approval: { id: approval.id, status: decision } });
      expect(control).toHaveBeenCalledWith('run.approval.decision', {
        runId: execution.id,
        approvalId: approval.id,
        decision
      });
      expect(() => decide(input)).toThrow();
      expect(control).toHaveBeenCalledTimes(1);
      const expired = runtime.createApproval({
        runId: execution.id,
        approvalId: 'expired',
        expiresAt: 10_000,
        payload: {}
      });
      advance(20_000);
      expect(() => decide({ ...input, approvalId: expired.id })).toThrow('APPROVAL_EXPIRED');
      const pending = runtime.createApproval({
        runId: execution.id,
        approvalId: 'pending',
        expiresAt: 50_000,
        payload: {}
      });
      runtime.appendRunEvent({
        runId: execution.id,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'next',
        content: 'Next',
        initiatedByUserId: 7
      });
      runtime.claimNextQueueItem(session.id);
      runtime.createExecution(run.id);
      expect(() => decide({ ...input, approvalId: pending.id })).toThrow('APPROVAL_NOT_FOUND');
    }
  );
});
it('resolves only the current owned marctl Execution, rejecting forged and stale callers', () => {
  const { runtime, session } = fixture();
  const inputs = new Map<string, ReturnType<typeof prepared>>();
  const coordinator = {
    pending: (id: string) => inputs.get(id)
  } as unknown as ContinuousRunCoordinator<unknown>;
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'first',
    content: 'work',
    initiatedByUserId: 7
  }).run;
  const first = runtime.createExecution(run.id);
  inputs.set(first.id, prepared(run.id, session.id));
  const caller = { type: 'execution', sessionId: session.id, executionId: first.id };
  const check = (value = caller, userId = 7, workspaceId = session.workspaceId) =>
    resolveMarctlCaller({ caller: value, userId, data: { workspaceId }, runtime, coordinator });
  expect(check()).toEqual(caller);
  expect(check(caller, 8)).toBeUndefined();
  expect(check(caller, 7, 'other-workspace')).toBeUndefined();
  expect(check({ ...caller, sessionId: 'forged' })).toBeUndefined();
  runtime.appendRunEvent({
    runId: first.id,
    sequence: 1,
    eventType: 'run.completed',
    payload: {},
    status: 'SUCCEEDED'
  });
  runtime.createQueueItem({
    sessionId: session.id,
    clientMessageId: 'next',
    content: 'next',
    initiatedByUserId: 7
  });
  runtime.claimNextQueueItem(session.id);
  const next = runtime.createExecution(run.id);
  inputs.set(next.id, prepared(run.id, session.id));
  expect(check()).toBeUndefined();
  expect(check({ ...caller, executionId: next.id })).toEqual({
    type: 'execution',
    sessionId: session.id,
    executionId: next.id
  });
  expect(
    resolveMarctlCaller({ caller: { type: 'terminal' }, userId: 7, data: {}, runtime, coordinator })
  ).toEqual({ type: 'terminal' });
});
