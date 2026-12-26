import { operation } from './support/node-workbench-session-watch-runtime-fixture.js';
import { createTestSessionWatch } from './support/conversation-watch.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { type ConversationHistoryService } from '../../src/service/conversation-history-service.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { RunEventService } from '../../src/service/run-event-service.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import type { RunAttachmentService } from '../../src/service/run-attachment-service.js';

describe('Node Workbench external session observation', () => {
  it('keeps the confirmed Stop receipt when message preparation finishes afterwards', async () => {
    const database = new NodeDatabase(':memory:', 'node-stop-during-send-preparation');
    const workspace = database.saveWorkspace({
      path: process.cwd(),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      runAttachmentService: RunAttachmentService;
      conversationHistoryService: ConversationHistoryService;
      send(type: string, payload: unknown): void;
    };
    const { runtime, runAttachmentService, conversationHistoryService } = internals;
    const sent = vi.spyOn(internals, 'send').mockImplementation(() => undefined);
    vi.spyOn(conversationHistoryService, 'readOfficial').mockResolvedValue({
      turns: [],
      nextCursor: null
    });
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<readonly string[]>();
    vi.spyOn(runAttachmentService, 'persistFiles').mockImplementation(() => {
      preparing.resolve();
      return prepared.promise;
    });
    try {
      const session = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        nativeControl: 'MAR_MANAGED',
        externalSessionId: 'stopped-during-preparation',
        cwd: workspace.path
      });
      const message = {
        sessionId: session.id,
        clientMessageId: 'stop-early',
        content: 'Keep this draft'
      };
      const watch = (watchId: string) =>
        operation(connector, 'session.watch', {
          sessionId: session.id,
          workbenchConnectionId: watchId,
          watchId,
          mode: 'initial',
          unit: 'SEGMENT'
        });
      await watch('before-send');
      await vi.waitFor(() =>
        expect(sent).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.session.snapshot',
            watchId: 'before-send'
          })
        )
      );
      const sending = operation(connector, 'session.message', message);
      void sending.catch(preparing.reject);
      await preparing.promise;
      await watch('during-send');
      await vi.waitFor(() =>
        expect(sent).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.session.snapshot',
            watchId: 'during-send',
            payload: expect.objectContaining({
              runs: expect.arrayContaining([
                expect.objectContaining({ status: 'RUNNING', clientMessageId: 'stop-early' })
              ]),
              conversation: expect.objectContaining({ segments: [] })
            })
          })
        )
      );
      expect(
        JSON.stringify(sent.mock.calls.filter(([type]) => type === 'watch.event'))
      ).not.toContain('"kind":"user_message"');
      await operation(connector, 'session.interrupt', { sessionId: session.id });
      prepared.resolve([]);
      await expect(sending).rejects.toThrow('MESSAGE_SEND_CANCELLED');
      await expect(operation(connector, 'session.message', message)).rejects.toThrow(
        'MESSAGE_SEND_CANCELLED'
      );
      expect(runtime.conversationTail(session.id)).toEqual([]);
      expect(
        JSON.stringify(sent.mock.calls.filter(([type]) => type === 'watch.event'))
      ).not.toContain('"kind":"user_message"');
    } finally {
      prepared.resolve([]);
      await connector.stop();
    }
  });
  it('releases pending send receipts when shutdown suspends dispatch', async () => {
    const connector = new NodeConnector({ reconnect: false });
    const { continuousRunCoordinator } = connector as unknown as {
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
    };
    const receipt = continuousRunCoordinator.expectInitialInput('preparing-run');
    const stopped = connector.stop();
    await expect(receipt).resolves.toBe('MESSAGE_INPUT_NOT_CONFIRMED');
    await stopped;
  });
  it.each(['committed', 'handled', 'unconfirmed'] as const)(
    'publishes the initial user message only on SDK write confirmation (%s)',
    async (outcome) => {
      const database = new NodeDatabase(':memory:', 'node-initial-input-visibility');
      const workspace = database.saveWorkspace({
        path: process.cwd(),
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({ reconnect: false, database });
      const internals = connector as unknown as {
        runtime: NodeRuntimeState;
        runEventService: RunEventService;
        continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
        conversationHistoryService: ConversationHistoryService;
        send(type: string, payload: unknown): void;
      };
      const {
        runtime,
        continuousRunCoordinator: coordinator,
        runEventService,
        conversationHistoryService
      } = internals;
      const sent = vi.spyOn(internals, 'send').mockImplementation(() => undefined);
      const readOfficial = vi
        .spyOn(conversationHistoryService, 'readOfficial')
        .mockResolvedValue({ turns: [], nextCursor: null });
      try {
        const session = runtime.createAgentSession({
          workspaceId: workspace.id,
          runner: 'mar-agent',
          nativeControl: 'MAR_MANAGED',
          externalSessionId: 'input-visibility',
          cwd: workspace.path
        });
        const read = (unit: 'TURN' | 'SEGMENT') =>
          operation(connector, 'session.turns.list', { sessionId: session.id, unit });
        await operation(connector, 'session.watch', {
          sessionId: session.id,
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() =>
          expect(sent).toHaveBeenCalledWith(
            'watch.event',
            expect.objectContaining({ type: 'watch.session.snapshot' })
          )
        );

        const { run } = coordinator.accept({
          runId: 'input-visibility-run',
          sessionId: session.id,
          clientMessageId: 'pending-message',
          content: 'Show only a saved message',
          awaitInitialInputCommit: true
        });
        const receipt = coordinator.expectInitialInput(run.id);
        const execution = runtime.createExecution(run.id);
        const stagedTurn = runtime.conversationTurnForRun(run.id)!;
        runEventService.emit(execution.id, 'run.started', {}, 'RUNNING');
        runEventService.emit(execution.id, 'conversation.item', {
          itemId: 'preflight-tool',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { name: 'preflight' }
        });
        const segment = expect.objectContaining({ id: 'message:pending-message:segment:0' });
        expect(await read('SEGMENT')).toMatchObject({
          segments: [
            expect.objectContaining({
              id: 'message:pending-message:segment:0',
              items: [expect.objectContaining({ kind: 'tool_call' })]
            })
          ]
        });
        const publicTurns = await read('TURN');
        expect(JSON.stringify(publicTurns)).not.toContain('pendingInitialInput');
        expect(JSON.stringify(publicTurns)).not.toContain('"kind":"user_message"');
        await operation(connector, 'session.watch', {
          sessionId: session.id,
          workbenchConnectionId: 'turn-reader',
          watchId: 'turn-reader',
          mode: 'initial'
        });
        const turnSnapshot = () =>
          sent.mock.calls.find(
            ([type, event]) =>
              type === 'watch.event' &&
              (event as { type?: string; watchId?: string }).type === 'watch.session.snapshot' &&
              (event as { watchId?: string }).watchId === 'turn-reader'
          )?.[1];
        await vi.waitFor(() =>
          expect(turnSnapshot()).toMatchObject({
            payload: { turns: [expect.objectContaining({ id: stagedTurn.id })] }
          })
        );
        expect(JSON.stringify(turnSnapshot())).not.toContain('pendingInitialInput');
        const watchEvents = () =>
          JSON.stringify(sent.mock.calls.filter(([type]) => type === 'watch.event'));
        expect(watchEvents()).not.toContain('"kind":"user_message"');

        const receivedAt = Date.parse('2026-12-19T14:09:08.987Z');
        coordinator.settleSdkInitialInput(execution.id, outcome, 'before:native-turn', receivedAt);
        if (outcome === 'committed')
          expect(
            runtime
              .conversationTurnForRun(run.id)
              ?.items.find((item) => item.kind === 'user_message')?.startedAt
          ).toBe(receivedAt);
        await expect(receipt).resolves.toBe(
          outcome === 'unconfirmed' ? 'MESSAGE_INPUT_NOT_CONFIRMED' : undefined
        );
        expect(JSON.stringify(await read('SEGMENT')).includes('"kind":"user_message"')).toBe(
          outcome === 'committed'
        );
        expect(watchEvents().includes('"kind":"user_message"')).toBe(outcome === 'committed');

        expect(watchEvents().includes('before:native-turn')).toBe(outcome === 'committed');
        runtime.transitionRun(run.id, 'CANCELLING');
        runEventService.emit(execution.id, 'run.cancelled', { status: 'CANCELLED' }, 'CANCELLED');
        if (outcome === 'unconfirmed') {
          const { pendingInitialInput: _pending, ...native } = stagedTurn;
          readOfficial.mockResolvedValue({
            turns: [{ ...native, runId: null, status: 'INTERRUPTED' }],
            nextCursor: null
          });
        }
        const afterStop = await read('SEGMENT');
        expect(afterStop).toMatchObject({ segments: [segment] });
        expect(JSON.stringify(afterStop).includes('"kind":"user_message"')).toBe(
          outcome !== 'handled'
        );
        expect(JSON.stringify(afterStop)).toContain('"kind":"tool_call"');
      } finally {
        await connector.stop();
      }
    }
  );
  it.each([
    'uncommitted',
    'before Execution',
    'before Runner',
    'unknown',
    'native read unavailable'
  ])('settles a stopped MAR Agent input (%s)', async (outcome) => {
    const database = new NodeDatabase(':memory:', 'node-stopped-input-watch');
    const workspace = database.saveWorkspace({
      path: '/workspace/stopped-input-watch',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      runEventService: RunEventService;
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
      conversationHistoryService: ConversationHistoryService;
      send(type: string, payload: unknown): void;
    };
    const { runtime, runEventService, conversationHistoryService } = internals;
    const sent = vi.spyOn(internals, 'send').mockImplementation(() => undefined);
    try {
      const session = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        nativeControl: 'MAR_MANAGED',
        externalSessionId: 'stopped-input-native',
        cwd: workspace.path
      });
      const earlier = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'earlier',
        content: 'Earlier message stays'
      }).run;
      runtime.finishRun(earlier.id, 'SUCCEEDED');
      const earlierTurn = runtime.conversationTurnForRun(earlier.id)!;
      const readOfficial = vi.spyOn(conversationHistoryService, 'readOfficial').mockResolvedValue({
        turns: [earlierTurn],
        nextCursor: null
      });
      const run = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'stopped',
        content: 'Stop this message'
      }).run;
      const initialInput = internals.continuousRunCoordinator.expectInitialInput(run.id);
      const execution =
        outcome === 'before Execution' ? undefined : runtime.createExecution(run.id);
      const beforeDispatch = outcome === 'before Execution' || outcome === 'before Runner';
      if (outcome === 'before Runner') {
        internals.continuousRunCoordinator.prepare(execution!.id, {
          runId: execution!.id,
          workspaceId: workspace.id,
          sessionId: session.id,
          clientMessageId: 'stopped',
          input: 'Stop this message',
          attachments: [],
          attachmentPaths: [],
          cwd: workspace.path,
          externalSessionId: session.externalSessionId,
          modelId: null,
          effort: null,
          access: null,
          collaborationMode: 'default',
          secretEnvironment: {},
          executionContext: { runner: 'mar-agent' }
        });
      }
      const stoppedTurn = runtime.conversationTurnForRun(run.id)!;
      const queued = runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'queued',
        content: 'Queued message stays'
      }).item;
      if (!beforeDispatch) runtime.pauseSessionQueue(session.id);
      const queue = runtime.sessionQueue(session.id);
      await operation(connector, 'session.watch', {
        sessionId: session.id,
        watchId: 'stop-observer',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() =>
        expect(sent).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.session.snapshot',
            watchId: 'stop-observer',
            payload: expect.objectContaining({
              conversation: expect.objectContaining({
                segments: expect.arrayContaining([
                  expect.objectContaining({ turnId: stoppedTurn.id })
                ])
              })
            })
          })
        )
      );
      if (outcome === 'native read unavailable') readOfficial.mockResolvedValue(undefined);
      if (beforeDispatch) {
        await operation(connector, 'session.interrupt', { sessionId: session.id });
      } else {
        runtime.transitionRun(run.id, 'CANCELLING');
        if (outcome === 'unknown')
          internals.continuousRunCoordinator.settleSdkInitialInput(execution!.id, 'unconfirmed');
        runEventService.emit(
          execution!.id,
          'run.cancelled',
          { status: 'CANCELLED', ...(outcome === 'unknown' ? { code: 'FIXTURE_RUN_ERROR' } : {}) },
          'CANCELLED',
          outcome === 'unknown' ? undefined : 'stopped'
        );
      }
      expect(runtime.sessionQueue(session.id)).toEqual(
        beforeDispatch ? { ...queue, paused: true, version: queue.version + 1 } : queue
      );
      const receiptCode =
        outcome === 'unknown' ? 'MESSAGE_INPUT_NOT_CONFIRMED' : 'MESSAGE_SEND_CANCELLED';
      await expect(initialInput).resolves.toBe(receiptCode);
      expect(runtime.messagePreparationFailure(session.id, 'stopped')).toBe(receiptCode);
      expect(runtime.getQueueItem(queued.id)).toEqual(queued);
      const history = await conversationHistoryService.read(session, {});
      const items = history.turns.flatMap((turn) => turn.items);
      expect(items.some((item) => item.id === earlierTurn.userItemId)).toBe(true);
      expect(items.some((item) => item.id === stoppedTurn.userItemId)).toBe(outcome === 'unknown');
      if (outcome !== 'unknown') {
        await vi.waitFor(() =>
          expect(sent).toHaveBeenCalledWith(
            'watch.event',
            expect.objectContaining({
              type: 'watch.session.snapshot',
              watchId: 'stop-observer',
              historyReset: true,
              payload: expect.objectContaining({
                conversation: expect.objectContaining({
                  segments: [expect.objectContaining({ turnId: earlierTurn.id })]
                })
              })
            })
          )
        );
      }
    } finally {
      await connector.stop();
    }
  });
  it('projects the latest active Run metrics on each initial Watch and omits terminal metrics', async () => {
    const database = new NodeDatabase(':memory:', 'node-performance-watch');
    const workspace = database.saveWorkspace({
      path: '/workspace/performance-watch',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      runEventService: RunEventService;
      conversationHistoryService: ConversationHistoryService;
      send(type: string, payload: unknown): void;
    };
    const emitted = vi.spyOn(internals, 'send').mockImplementation(() => undefined);
    try {
      const bootstrap = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        title: 'Performance Watch'
      });
      const session = internals.runtime.promoteSessionIdentity(bootstrap.id, 'performance-session');
      const run = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'performance',
        content: 'Test metrics',
        initiatedByUserId: 7
      }).run;
      const execution = internals.runtime.createExecution(run.id);
      vi.spyOn(internals.conversationHistoryService, 'readHistoryPage').mockResolvedValue({
        source: 'runtime',
        turns: [],
        nextCursor: null
      } as never);
      vi.spyOn(internals.conversationHistoryService, 'read').mockResolvedValue({
        source: 'runtime',
        turns: [],
        nextCursor: null
      } as never);
      const subscribe = async (watchId: string) => {
        await operation(connector, 'session.watch', {
          sessionId: session.id,
          watchId,
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() =>
          expect(emitted).toHaveBeenCalledWith(
            'watch.event',
            expect.objectContaining({ type: 'watch.session.snapshot', watchId })
          )
        );
        return emitted.mock.calls.find(
          ([type, value]) =>
            type === 'watch.event' &&
            (value as { type?: string; watchId?: string }).type === 'watch.session.snapshot' &&
            (value as { watchId?: string }).watchId === watchId
        )?.[1] as { payload: { performance?: unknown } };
      };
      internals.runEventService.emit(execution.id, 'run.performance', { latencyMs: 420 });
      expect((await subscribe('first')).payload.performance).toEqual({
        runId: run.id,
        latencyMs: 420
      });
      internals.runEventService.emit(execution.id, 'run.performance', {
        latencyMs: 80,
        tokensPerSecond: 42
      });
      internals.runEventService.emit(execution.id, 'text.delta', { text: 'hello' });
      internals.runEventService.emit(execution.id, 'run.performance', { latencyMs: 70 });
      expect((await subscribe('return')).payload.performance).toEqual({
        runId: run.id,
        lastVisibleResponseAt: expect.any(Number),
        latencyMs: 70,
        tokensPerSecond: 42
      });
      internals.runtime.finishRun(run.id, 'SUCCEEDED');
      expect((await subscribe('terminal')).payload.performance).toBeUndefined();
    } finally {
      connector.stop();
    }
  });
  it('reads a fresh idle page for each initial subscription instead of replaying the previous Watch cache', async () => {
    const session = {
      id: 'session-reopen',
      workspaceId: 'workspace-reopen',
      externalSessionId: 'external-reopen'
    } as NodeAgentSession;
    let currentTurnId = 'first-turn';
    const readPage = vi.fn(async () => ({
      source: 'official' as const,
      turns: [{ id: currentTurnId }],
      nextCursor: null,
      snapshotSequence: 1,
      readAt: 1,
      latestVisibleAt: 1
    }));
    const emitted: Array<{
      type?: string;
      watchId?: string;
      payload?: { turns?: { id: string }[] };
    }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage: readPage as never,
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number])
    });
    try {
      const subscribe = async (watchId: string) => {
        await service.operations()['session.watch']!({
          sessionId: session.id,
          workbenchConnectionId: `browser-${watchId}`,
          watchId,
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() =>
          expect(emitted).toContainEqual(
            expect.objectContaining({ type: 'watch.session.snapshot', watchId })
          )
        );
      };
      await subscribe('watch-first');
      currentTurnId = 'second-turn';
      await subscribe('watch-second');
      expect(readPage).toHaveBeenCalledTimes(2);
      expect(
        emitted
          .find((event) => event.watchId === 'watch-second')
          ?.payload?.turns?.map((turn) => turn.id)
      ).toEqual(['second-turn']);
      expect(
        emitted.filter(
          (event) =>
            event.watchId === 'watch-first' &&
            event.payload?.turns?.some((turn) => turn.id === 'second-turn')
        )
      ).toHaveLength(1);
    } finally {
      service.clear();
    }
  });
  it('uses the converged full window for a renewed initial while official history trails the Runtime', async () => {
    const session = {
      id: 'session-lagging-initial',
      workspaceId: 'workspace-lagging-initial',
      externalSessionId: 'external-lagging-initial'
    } as NodeAgentSession;
    const old = {
      id: 'old',
      sessionId: session.id,
      runId: null,
      items: [{ id: 'old-user', kind: 'user_message', payload: { clientMessageId: 'old' } }]
    };
    const live = {
      id: 'live',
      sessionId: session.id,
      runId: 'run-live',
      items: [{ id: 'live-user', kind: 'user_message', payload: { clientMessageId: 'live' } }]
    };
    let reads = 0;
    const emitted: Array<{
      type?: string;
      watchId?: string;
      payload?: { turns?: Array<{ id: string }>; snapshotSequence?: number };
    }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage: async () =>
        ({
          source: ++reads === 1 ? 'runtime' : 'official',
          turns: reads === 1 ? [old, live] : [old],
          snapshotSequence: reads === 1 ? 10 : 11,
          readAt: reads,
          nextCursor: null
        }) as never,
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number])
    });
    try {
      for (const watchId of ['first', 'second']) {
        await service.operations()['session.watch']!({
          sessionId: session.id,
          workbenchConnectionId: `browser-${watchId}`,
          watchId,
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() =>
          expect(
            emitted.some(
              (event) => event.type === 'watch.session.snapshot' && event.watchId === watchId
            )
          ).toBe(true)
        );
      }
      const snapshot = emitted.find(
        (event) => event.type === 'watch.session.snapshot' && event.watchId === 'second'
      )?.payload;
      expect(snapshot?.turns?.map((turn) => turn.id)).toEqual(['old', 'live']);
      expect(snapshot?.snapshotSequence).toBe(10);
    } finally {
      service.clear();
    }
  });
  it('does not rebroadcast an initial read invalidated by a live event to existing leases', async () => {
    const session = {
      id: 'session-inflight-initial',
      workspaceId: 'workspace-inflight-initial',
      externalSessionId: 'external-inflight-initial'
    } as NodeAgentSession;
    let reads = 0;
    let releaseRead!: () => void;
    let readStarted!: () => void;
    const readPending = new Promise<void>((resolve) => (releaseRead = resolve));
    const started = new Promise<void>((resolve) => (readStarted = resolve));
    const emitted: Array<{
      type?: string;
      watchId?: string;
      event?: { sequence?: number };
      payload?: { turns?: Array<{ id: string }> };
    }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage: async () => {
        if (++reads === 2) {
          readStarted();
          await readPending;
        }
        return {
          source: 'official',
          turns: [{ id: reads === 1 ? 'first-turn' : 'lagging-turn' }],
          snapshotSequence: 1,
          nextCursor: null
        };
      },
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number])
    });
    try {
      await service.operations()['session.watch']!({
        sessionId: session.id,
        workbenchConnectionId: 'browser-existing',
        watchId: 'existing-watch',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() =>
        expect(emitted.some((event) => event.type === 'watch.session.snapshot')).toBe(true)
      );
      emitted.length = 0;
      await service.operations()['session.watch']!({
        sessionId: session.id,
        workbenchConnectionId: 'browser-new',
        watchId: 'new-watch',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await started;
      service.emitRealtime(session.id, {
        sequence: 2,
        category: 'conversation',
        payload: { turn: { id: 'live-turn' } }
      });
      releaseRead();
      await vi.waitFor(() =>
        expect(emitted.some((event) => event.watchId === 'new-watch')).toBe(true)
      );
      expect(
        emitted.filter((event) => event.watchId === 'existing-watch').map((event) => event.type)
      ).toEqual(['watch.session.event']);
      expect(
        emitted.filter((event) => event.watchId === 'new-watch').map((event) => event.type)
      ).toEqual(['watch.session.snapshot', 'watch.session.event']);
    } finally {
      releaseRead();
      service.clear();
    }
  });
  it('reads a fresh bounded Segment page after an in-flight periodic refresh', async () => {
    const session = {
      id: 'session-periodic-reopen',
      workspaceId: 'workspace-periodic-reopen',
      externalSessionId: 'external-periodic-reopen'
    } as NodeAgentSession;
    const turns = Array.from({ length: 30 }, (_, index) => ({ id: `turn-${index}` }));
    let releasePeriodic!: () => void;
    let periodicStarted!: () => void;
    const periodicPending = new Promise<void>((resolve) => {
      releasePeriodic = resolve;
    });
    const periodicStartedPromise = new Promise<void>((resolve) => {
      periodicStarted = resolve;
    });
    const readPage = vi.fn(async (_session: NodeAgentSession, limit: number) => {
      const snapshot = turns.slice(-limit);
      if (readPage.mock.calls.length === 2) {
        periodicStarted();
        await periodicPending;
      }
      return { source: 'official' as const, turns: snapshot };
    });
    const emitted: Array<{ watchId?: string; payload?: { turns?: { id: string }[] } }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage: readPage as never,
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number])
    });
    try {
      await service.operations()['session.watch']!({
        sessionId: session.id,
        workbenchConnectionId: 'browser-one',
        watchId: 'watch-one',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() =>
        expect(emitted.some((event) => event.watchId === 'watch-one')).toBe(true)
      );
      const periodic = service.refresh(session.id);
      await periodicStartedPromise;
      turns.push({ id: 'new-turn' });
      await service.operations()['session.watch']!({
        sessionId: session.id,
        workbenchConnectionId: 'browser-two',
        watchId: 'watch-two',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      releasePeriodic();
      await periodic;
      await vi.waitFor(() =>
        expect(emitted.some((event) => event.watchId === 'watch-two')).toBe(true)
      );
      expect(readPage.mock.calls.map((call) => call[1])).toEqual([6, 10, 10]);
      expect(
        emitted
          .find((event) => event.watchId === 'watch-two')
          ?.payload?.turns?.map((turn) => turn.id)
      ).toEqual(turns.slice(-10).map((turn) => turn.id));
    } finally {
      releasePeriodic();
      service.clear();
    }
  });
  it('does not join a background refresh before the first initial page exists', async () => {
    const session = {
      id: 'session-first-refresh',
      workspaceId: 'workspace-first-refresh',
      externalSessionId: 'external-first-refresh'
    } as NodeAgentSession;
    let releaseRead!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let currentTurn = 'previous-turn';
    const readPage = vi.fn(async () => {
      const turn = { id: currentTurn };
      if (readPage.mock.calls.length === 1) await pendingRead;
      return { source: 'official' as const, turns: [turn] };
    });
    const emitted: Array<{ type?: string; payload?: { turns?: { id: string }[] } }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage: readPage as never,
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number])
    });
    try {
      service.watch(session);
      const background = service.refresh(session.id);
      await vi.waitFor(() => expect(readPage).toHaveBeenCalledOnce());
      currentTurn = 'latest-turn';
      await service.operations()['session.watch']!({
        sessionId: session.id,
        workbenchConnectionId: 'browser-first',
        watchId: 'watch-first',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      releaseRead();
      await background;
      await vi.waitFor(() =>
        expect(emitted.some((event) => event.type === 'watch.session.snapshot')).toBe(true)
      );
      expect(readPage).toHaveBeenCalledTimes(2);
      expect(emitted.at(-1)?.payload?.turns?.map((turn) => turn.id)).toEqual(['latest-turn']);
    } finally {
      releaseRead();
      service.clear();
    }
  });
  it('when the Runtime first snapshot has not completed, a send failure still releases events from the final history snapshot and returns to Idle', async () => {
    const session = {
      id: 'session-short-failed-run',
      workspaceId: 'workspace-short-failed-run',
      externalSessionId: 'external-short-failed-run'
    } as NodeAgentSession;
    let hasActiveRun = false;
    let historyReads = 0;
    let runtimeReads = 0;
    let releaseRuntime!: () => void;
    const runtimePending = new Promise<void>((resolve) => {
      releaseRuntime = resolve;
    });
    const emitted: Array<{
      type?: string;
      payload?: { turns?: Array<{ id: string }> };
    }> = [];
    const service = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => hasActiveRun,
      refreshActivity: async () => undefined,
      present: () => ({ activity: hasActiveRun ? 'RUNNING' : 'IDLE' }),
      readPage: async () => {
        if (hasActiveRun) {
          runtimeReads += 1;
          await runtimePending;
          return { turns: [{ id: 'visible-send-error' }], source: 'runtime' };
        }
        historyReads += 1;
        return {
          turns:
            historyReads === 1
              ? [{ id: 'history-turn' }]
              : [{ id: 'history-turn' }, { id: 'visible-send-error' }],
          source: 'official'
        };
      },
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => emitted.push(event as (typeof emitted)[number]),
      nodeGeneration: () => 'test-generation'
    });
    const initial = service.operations()['session.watch']!({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: 'connection-short-run',
      watchId: 'watch-short-run',
      mode: 'initial',
      unit: 'SEGMENT'
    });
    await initial;
    await vi.waitFor(() => expect(historyReads).toBe(1));
    emitted.length = 0;

    hasActiveRun = true;
    service.emitRealtime(session.id, {
      sequence: 1,
      category: 'run',
      payload: { run: { status: 'RUNNING' } }
    });
    await vi.waitFor(() => expect(runtimeReads).toBe(1));
    hasActiveRun = false;
    service.emitRealtime(session.id, {
      sequence: 2,
      category: 'session',
      payload: { session: { activity: 'IDLE' } }
    });
    releaseRuntime();

    await vi.waitFor(() => expect(historyReads).toBe(2));
    await vi.waitFor(() =>
      expect(emitted.map((event) => event.type)).toEqual([
        'watch.session.snapshot',
        'watch.session.event',
        'watch.session.event'
      ])
    );
    expect(emitted[0]?.payload?.turns?.map((turn) => turn.id)).toEqual([
      'history-turn',
      'visible-send-error'
    ]);
    service.emitRealtime(session.id, { sequence: 3, category: 'conversation', payload: {} });
    expect(emitted.map((event) => event.type)).toEqual([
      'watch.session.snapshot',
      'watch.session.event',
      'watch.session.event',
      'watch.session.event'
    ]);
    service.clear();
  });
  it.each(['success', 'failure'] as const)(
    'discards obsolete history hydration %s while the next Run snapshot is pending',
    async (outcome) => {
      const session = {
        id: 'session-hydration-generation',
        workspaceId: 'workspace-hydration-generation',
        externalSessionId: 'external-hydration-generation'
      } as NodeAgentSession;
      let active = true;
      let runtimeTurn = 'first-live';
      let runtimeReads = 0;
      let releaseRuntime!: () => void;
      const runtimePending = new Promise<void>((resolve) => {
        releaseRuntime = resolve;
      });
      let releaseHistory!: () => void;
      const historyPending = new Promise<void>((resolve) => {
        releaseHistory = resolve;
      });
      const snapshots: Array<{ payload?: { turns?: Array<{ id: string }> } }> = [];
      const events: Array<{ event?: { sequence?: number } }> = [];
      const log = vi.fn();
      const service = createTestSessionWatch({
        resolve: async () => session,
        hasActiveRun: () => active,
        refreshActivity: async () => undefined,
        present: () => session,
        readPage: async () => {
          if (++runtimeReads > 1) await runtimePending;
          return {
            turns: [{ id: active ? runtimeTurn : 'first-live' }],
            source: active ? 'runtime' : 'official'
          };
        },
        readHistoryPage: async () => {
          await historyPending;
          if (outcome === 'failure') throw new Error('OBSOLETE_HISTORY_FAILED');
          return { turns: [{ id: 'stale-history' }], source: 'official' };
        },
        projectInitialPage: (_session, page) => page,
        emitSession: vi.fn(),
        emitPage: vi.fn(),
        log,
        emitWatchEvent: (event) => {
          if ((event as { type?: string }).type === 'watch.session.snapshot')
            snapshots.push(event as (typeof snapshots)[number]);
          else if ((event as { type?: string }).type === 'watch.session.event')
            events.push(event as (typeof events)[number]);
        }
      });
      try {
        await service.operations()['session.watch']!({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          workbenchConnectionId: 'connection-hydration-generation',
          watchId: 'watch-hydration-generation',
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() => expect(snapshots).toHaveLength(1));
        active = false;
        service.emitRealtime(session.id, {
          sequence: 1,
          category: 'session',
          payload: { session: { ...session, activity: 'IDLE' } }
        });
        active = true;
        runtimeTurn = 'next-live';
        service.emitRealtime(session.id, {
          sequence: 2,
          category: 'session',
          payload: { session: { ...session, activity: 'RUNNING' } }
        });
        await vi.waitFor(() => expect(runtimeReads).toBe(2));
        service.emitRealtime(session.id, { sequence: 3, category: 'conversation', payload: {} });
        releaseHistory();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(snapshots).toHaveLength(1);
        expect(events).toHaveLength(0);
        expect(log).not.toHaveBeenCalled();
        releaseRuntime();
        await vi.waitFor(() => expect(snapshots).toHaveLength(2));
        expect(snapshots).toHaveLength(2);
        expect(snapshots.at(-1)?.payload?.turns?.map((turn) => turn.id)).toEqual(['next-live']);
        expect(events.map((event) => event.event?.sequence)).toEqual([1, 2, 3]);
      } finally {
        releaseHistory();
        releaseRuntime();
        service.clear();
      }
    }
  );
  it.each(['success', 'failure'] as const)(
    'does not reuse an earlier Run Runtime read %s for the next Run snapshot',
    async (outcome) => {
      const session = {
        id: 'session-runtime-read-generation',
        workspaceId: 'workspace-runtime-read-generation',
        externalSessionId: 'external-runtime-read-generation'
      } as NodeAgentSession;
      let activeRun: string | undefined;
      let releaseOldRead!: () => void;
      const oldReadPending = new Promise<void>((resolve) => {
        releaseOldRead = resolve;
      });
      const readPage = vi.fn(async () => {
        const run = activeRun;
        if (run === undefined) return { turns: [{ id: 'history' }], source: 'official' };
        if (run === 'old-live') {
          await oldReadPending;
          if (outcome === 'failure') throw new Error('OBSOLETE_RUNTIME_FAILED');
        }
        return { turns: [{ id: run }], source: 'runtime' };
      });
      const snapshots: Array<{ payload?: { turns?: Array<{ id: string }> } }> = [];
      const events: Array<{ event?: { sequence?: number } }> = [];
      const log = vi.fn();
      const service = createTestSessionWatch({
        resolve: async () => session,
        hasActiveRun: () => activeRun !== undefined,
        refreshActivity: async () => undefined,
        present: () => ({ activity: activeRun === undefined ? 'IDLE' : 'RUNNING' }),
        readPage,
        projectInitialPage: (_session, page) => page,
        emitSession: vi.fn(),
        emitPage: vi.fn(),
        log,
        emitWatchEvent: (event) => {
          if ((event as { type?: string }).type === 'watch.session.snapshot')
            snapshots.push(event as (typeof snapshots)[number]);
          else if ((event as { type?: string }).type === 'watch.session.event')
            events.push(event as (typeof events)[number]);
        }
      });
      try {
        await service.operations()['session.watch']!({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          workbenchConnectionId: 'connection-runtime-read-generation',
          watchId: 'watch-runtime-read-generation',
          mode: 'initial',
          unit: 'SEGMENT'
        });
        await vi.waitFor(() => expect(snapshots).toHaveLength(1));
        activeRun = 'old-live';
        service.emitRealtime(session.id, {
          sequence: 1,
          category: 'run',
          payload: { run: { status: 'RUNNING' } }
        });
        expect(readPage).toHaveBeenCalledTimes(2);
        activeRun = undefined;
        service.emitRealtime(session.id, {
          sequence: 2,
          category: 'session',
          payload: { session: { activity: 'IDLE' } }
        });
        activeRun = 'next-live';
        service.emitRealtime(session.id, {
          sequence: 3,
          category: 'run',
          payload: { run: { status: 'RUNNING' } }
        });
        service.emitRealtime(session.id, { sequence: 4, category: 'conversation', payload: {} });
        releaseOldRead();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(snapshots.at(-1)?.payload?.turns?.map((turn) => turn.id)).toEqual([
          'history',
          'next-live'
        ]);
        expect(snapshots).toHaveLength(2);
        expect(events.map((event) => event.event?.sequence)).toEqual([1, 2, 3, 4]);
        expect(readPage).toHaveBeenCalledTimes(3);
        expect(log).not.toHaveBeenCalled();
      } finally {
        releaseOldRead();
        service.clear();
      }
    }
  );
});
