import {
  model,
  watchFixture,
  createConversation,
  seedUpgradeVersion
} from './support/node-conversation-watch-fixture.js';
import { ConversationTemplates } from '../../src/hosting/conversation-templates.js';
import { ConversationWatch } from '../../src/hosting/conversation-watch.js';
import { createTestSessionWatch } from './support/conversation-watch.js';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WorkbenchEvent } from '../../../packages/protocol/src/index.js';
import { type NodeAgentSession } from '../../src/database.js';
import { SessionWatchSlotCoordinator } from '../../src/service/session-watch-slot-coordinator.js';

function rollbackTurn(id: string, text: string, before: string | null) {
  const userItemId = `${id}:user`;
  return {
    id,
    sessionId: 'session-hosted-1',
    runId: `run-${id}`,
    userItemId,
    status: 'SUCCEEDED' as const,
    model: 'model-1',
    effort: null,
    access: 'auto' as const,
    rewind: { before, after: id },
    items: [
      {
        id: userItemId,
        sessionId: 'session-hosted-1',
        turnId: id,
        runId: `run-${id}`,
        parentItemId: null,
        sourceSequence: null,
        revision: 0,
        kind: 'user_message' as const,
        status: 'COMPLETED' as const,
        payload: {
          clientMessageId: `message-${id}`,
          text,
          contexts: [],
          delivery: 'ACCEPTED'
        },
        startedAt: 1,
        completedAt: 2
      }
    ],
    startedAt: 1,
    completedAt: 2
  };
}
function directoryChanges(
  fixture: Awaited<ReturnType<typeof watchFixture>>,
  conversationId: string
) {
  return fixture.database.raw
    .prepare(
      'SELECT change_json FROM conversation_directory_changes WHERE conversation_id=? ORDER BY id'
    )
    .all(conversationId)
    .map(
      ({ change_json }) =>
        JSON.parse(String(change_json)) as {
          readonly kind: string;
          readonly title?: string;
          readonly final?: boolean;
          readonly version: number;
        }
    );
}

describe('Node hosted conversation watch', () => {
  it('keeps runtime snapshots title-free while first-message title candidates go to directory outbox', async () => {
    const fixture = await watchFixture(() => 2_000);
    const conversationId = await createConversation(fixture);
    const watch = fixture.service.operations()['conversation.runtime.watch']!;

    await expect(
      watch({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({
      accepted: true,
      watchId: 'watch-hosted-1',
      nodeGeneration: 'generation-hosted'
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    expect(
      fixture.frames.filter((frame) => String(frame.type).startsWith('watch.conversation.'))
    ).toEqual([expect.objectContaining({ templateId: 'template-1' })]);

    const title = Promise.withResolvers<string>();
    const startRun = fixture.runtime.startRun.getMockImplementation()!;
    fixture.runtime.startRun.mockImplementationOnce(async (input) => {
      await input.onEvent?.({
        kind: 'ITEM',
        executionId: 'run-1',
        turnId: 'turn-1',
        sequence: 1,
        createdAt: 2_050,
        payload: {
          item: {
            itemId: 'assistant-1',
            kind: 'assistant_message',
            status: 'IN_PROGRESS',
            payload: { text: 'started', format: 'markdown', model: null }
          }
        }
      });
      return { ...(await startRun(input)), automaticTitle: title.promise };
    });
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-watch-1',
      prompt: 'Stream this run.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    const acceptedEvents = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.event')
      .map((frame) => (frame.event as WorkbenchEvent).payload as { kind?: string });
    expect(acceptedEvents.findIndex((payload) => payload.kind === 'runtime')).toBeGreaterThan(
      acceptedEvents.findIndex((payload) => payload.kind === 'run')
    );
    const runInput = fixture.runtime.startRun.mock.calls[0]![0];
    runInput.onEvent!({
      kind: 'DELTA',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 2,
      createdAt: 2_100,
      payload: {
        itemId: 'assistant-1',
        text: 'partial',
        phase: 'commentary'
      }
    });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              category: 'conversation',
              payload: expect.objectContaining({
                kind: 'runtime',
                runtimeEvent: expect.objectContaining({ kind: 'DELTA' })
              })
            })
          })
        ])
      )
    );

    title.resolve('Generated streamed report');
    await vi.waitFor(() =>
      expect(
        directoryChanges(fixture, conversationId).some(
          (change) =>
            change.kind === 'title' && change.title === 'Generated streamed report' && change.final
        )
      ).toBe(true)
    );
    const runtimeConversation = fixture.store.requireConversation(7, conversationId);
    expect(runtimeConversation).not.toHaveProperty('title');
    expect(runtimeConversation).not.toHaveProperty('titleSource');
    expect(runtimeConversation).not.toHaveProperty('pinnedAt');

    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'result.txt'), 'result');
    const completedTurn = rollbackTurn('turn-1', 'Stream this run.', null);
    const historyStarted = Promise.withResolvers<void>();
    const historyMayFinish = Promise.withResolvers<void>();
    fixture.runtime.history.mockImplementationOnce(async () => {
      historyStarted.resolve();
      await historyMayFinish.promise;
      return { turns: [completedTurn], nextCursor: null };
    });
    fixture.completeRun({
      status: 'SUCCEEDED',
      completedAt: 2_200
    });
    await historyStarted.promise;
    historyMayFinish.resolve();
    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              category: 'conversation',
              payload: expect.objectContaining({
                kind: 'files',
                files: []
              })
            })
          })
        ])
      )
    );
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(2)
    );
    const terminalSnapshot = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.snapshot')
      .at(-1)?.payload as { conversation?: Record<string, unknown> };
    expect(terminalSnapshot).toMatchObject({
      conversation: { id: conversationId },
      run: null,
      turns: [expect.objectContaining({ id: completedTurn.id, status: 'SUCCEEDED' })]
    });
    expect(terminalSnapshot).toMatchObject({ fileListing: 'paged', files: [] });
    await expect(
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        path: '',
        __requestUserId: 7
      })
    ).resolves.toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({
          category: 'FILE',
          relativePath: 'result.txt',
          displayName: 'result.txt'
        })
      ])
    });
    expect(terminalSnapshot.conversation).not.toHaveProperty('title');
    expect(terminalSnapshot.conversation).not.toHaveProperty('titleSource');
    expect(terminalSnapshot.conversation).not.toHaveProperty('pinnedAt');

    const snapshotsBeforeRenew = fixture.frames.filter(
      (frame) => frame.type === 'watch.conversation.snapshot'
    ).length;
    await expect(
      watch({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({ accepted: true });
    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
    ).toHaveLength(snapshotsBeforeRenew);
  });
  it('retries a failed early automatic-title directory candidate before terminal settlement', async () => {
    const fixture = await watchFixture(() => 2_000);
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    await operations['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-title-recovery',
      watchId: 'watch-title-recovery',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(fixture.frames.some((frame) => frame.type === 'watch.conversation.snapshot')).toBe(
        true
      )
    );
    const saveTitle = vi
      .spyOn(fixture.store, 'recordTitleCandidate')
      .mockRejectedValueOnce(new Error('write unavailable'));
    const startRun = fixture.runtime.startRun.getMockImplementation()!;
    fixture.runtime.startRun.mockImplementationOnce(async (input) => ({
      ...(await startRun(input)),
      automaticTitle: Promise.resolve('Recovered title')
    }));
    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-title-recovery',
      prompt: 'First message.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(saveTitle).toHaveBeenCalledOnce());
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([expect.objectContaining({ title: 'First message.', final: false })]);

    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_200 });
    await vi.waitFor(() => expect(saveTitle).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot').at(-1)
          ?.payload
      ).toMatchObject({ conversation: { id: conversationId }, run: null })
    );
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([
      expect.objectContaining({ title: 'First message.', final: false }),
      expect.objectContaining({ title: 'Recovered title', final: true })
    ]);
    const terminalSnapshot = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.snapshot')
      .at(-1)?.payload as { conversation?: Record<string, unknown> };
    expect(terminalSnapshot.conversation).not.toHaveProperty('title');
  });
  it('lets only the latest settlement publish or fail an active Watch', async () => {
    const first = Promise.withResolvers<unknown>();
    const snapshot = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ turns: ['second'] })
      .mockRejectedValueOnce(new Error('Read failed'));
    const emit = vi.fn();
    const watch = new ConversationWatch({
      slots: new SessionWatchSlotCoordinator(),
      nodeId: () => 'node',
      nodeGeneration: undefined,
      initial: async () => ({ turns: [] }),
      snapshot,
      emit,
      nextEvent: () => undefined,
      mayRefresh: () => true
    });
    const input = {
      workbenchConnectionId: 'connection',
      watchId: 'watch',
      conversationId: 'conversation'
    };
    try {
      watch.watch(input, 'hash', 7, 'template', () => []);
      await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
      const slow = watch.refreshReadySnapshots(input.conversationId, 'first');
      await watch.refreshReadySnapshots(input.conversationId, 'second');
      first.resolve({ turns: ['first'] });
      await slow;
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.lastCall?.[0]).toMatchObject({ payload: { turns: ['second'] } });
      await watch.refreshReadySnapshots(input.conversationId, 'third');
      expect(emit.mock.lastCall?.[0]).toMatchObject({
        type: 'watch.failed',
        watchId: input.watchId,
        code: 'CONVERSATION_WATCH_FAILED'
      });
      expect(() =>
        watch.watch({ ...input, mode: 'renew' }, 'hash', 7, 'template', () => [])
      ).toThrow('SESSION_WATCH_NOT_FOUND');
    } finally {
      watch.close();
    }
  });
  it('drops a completed Run snapshot callback after a newer Run becomes active', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-newer-run',
      watchId: 'watch-newer-run',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    const service = fixture.service as unknown as {
      readonly runs: {
        accept(
          conversation: { id: string; modelId: string },
          handle: {
            readonly run: {
              readonly id: string;
              readonly status: 'RUNNING';
              readonly startedAt: number;
              readonly completedAt: null;
            };
          }
        ): void;
      };
      conversationWatch: {
        refreshReadySnapshots(conversationId: string, completedRunId: string): Promise<void>;
      };
    };
    service.runs.accept(
      { id: conversationId, modelId: 'model' },
      {
        run: {
          id: 'run-newer',
          status: 'RUNNING',
          startedAt: 3_000,
          completedAt: null
        }
      }
    );

    await service.conversationWatch.refreshReadySnapshots(conversationId, 'run-completed');

    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
    ).toHaveLength(1);
  });
  it('serially replaces an active Run while preserving its generated title without interruption notifications', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    await operations['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-title-interruption',
      watchId: 'watch-title-interruption',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    let finishFirst!: (completion: {
      status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      completedAt: number;
    }) => void;
    const firstCompletion = new Promise<{
      status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      completedAt: number;
    }>((resolve) => {
      finishFirst = resolve;
    });
    const firstCancel = vi.fn(() => true);
    const title = Promise.withResolvers<string>();
    fixture.runtime.startRun
      .mockImplementationOnce(async () => ({
        run: { id: 'run-replaced', status: 'RUNNING', startedAt: 2_000, completedAt: null },
        completion: firstCompletion,
        automaticTitle: title.promise,
        cancel: firstCancel
      }))
      .mockImplementationOnce(async () => ({
        run: { id: 'run-replacement', status: 'RUNNING', startedAt: 2_100, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_200 }),
        cancel: vi.fn(() => true)
      }));

    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-active',
      prompt: 'Initial Run.',
      attachmentIds: [],
      deliveryIntent: 'REPLACE_CURRENT',
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'oversized-steer',
        prompt: '<'.repeat(90_000),
        attachmentIds: [],
        deliveryIntent: 'REPLACE_CURRENT',
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('COMPOSER_TAG_INVALID');
    expect(firstCancel).not.toHaveBeenCalled();

    const replacement = operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-replace',
      prompt: 'Replace the initial Run.',
      attachmentIds: [],
      deliveryIntent: 'REPLACE_CURRENT',
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await vi.waitFor(() => expect(firstCancel).toHaveBeenCalledOnce());
    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-normal-while-active',
        prompt: 'Wait behind the replacement.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).resolves.toHaveProperty('queueItemId');
    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-second-replace',
        prompt: 'This must not replace concurrently.',
        attachmentIds: [],
        deliveryIntent: 'REPLACE_CURRENT',
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
    expect(fixture.runtime.startRun).toHaveBeenCalledTimes(1);
    expect(fixture.events).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          kind: 'activity',
          activity: expect.objectContaining({ status: 'CANCELLING' })
        })
      })
    );

    title.resolve('Generated initial task title');
    finishFirst({
      status: 'INTERRUPTED',
      completedAt: 2_050
    });

    await expect(replacement).resolves.toMatchObject({ run: { id: 'run-replacement' } });
    expect(fixture.recentRuns.projectConversation).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-replaced', status: 'INTERRUPTED', userStop: false })
    );
    expect(fixture.runtime.startRun).toHaveBeenCalledTimes(2);
    expect(fixture.runtime.startRun.mock.calls[0]?.[0]).toMatchObject({
      prompt: 'Initial Run.',
      userPrompt: 'Initial Run.'
    });
    expect(fixture.runtime.startRun.mock.calls[1]?.[0]).toMatchObject({
      prompt: expect.stringContaining('<mar_steer>'),
      userPrompt: 'Replace the initial Run.'
    });
    expect(fixture.store.requireConversation(7, conversationId)).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([
      expect.objectContaining({ title: 'Initial Run.', final: false }),
      expect.objectContaining({ title: 'Generated initial task title', final: true })
    ]);
    expect(
      fixture.events.some(
        (event) =>
          (event.payload as { kind?: string; event?: { payload?: { runId?: string } } }).kind ===
            'notification' &&
          (event.payload as { event?: { payload?: { runId?: string } } }).event?.payload?.runId ===
            'run-replaced'
      )
    ).toBe(false);
  });
  it('releases the Run gate after an already-resolved completion settles', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    fixture.runtime.startRun
      .mockImplementationOnce(async () => ({
        run: { id: 'run-immediate', status: 'RUNNING', startedAt: 2_000, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_100 }),
        cancel: vi.fn(() => true)
      }))
      .mockImplementationOnce(async () => ({
        run: { id: 'run-follow-up', status: 'RUNNING', startedAt: 2_200, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_300 }),
        cancel: vi.fn(() => true)
      }));

    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-immediate',
      prompt: 'Complete immediately.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await vi.waitFor(async () =>
      expect(
        await operations['conversation.runtime.get']!({
          conversationId,
          __requestUserId: 7,
          __marAgentModels: [model]
        })
      ).toMatchObject({ run: null })
    );

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-follow-up',
        prompt: 'Start after settlement.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({ run: { id: 'run-follow-up' } });
  });
  it('reconciles a settlement buffered during the initial history read', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.history.mockImplementationOnce(async () => {
      await gate.promise;
      return { turns: [], nextCursor: null };
    });
    try {
      await fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'initial-connection',
        watchId: 'initial-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'short-message',
        prompt: 'Finish before the Watch is ready.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2200 });
      await vi.waitFor(() => {
        const resume = fixture.service.prepareForDisable();
        expect(resume).toBeDefined();
        resume?.();
      });
      expect(fixture.frames).toEqual([]);
      gate.resolve();
      await vi.waitFor(() =>
        expect(
          fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
        ).toHaveLength(2)
      );
      expect(fixture.frames.at(-1)).toMatchObject({
        type: 'watch.conversation.snapshot',
        payload: { run: null }
      });
    } finally {
      gate.resolve();
      await fixture.service.dispose();
    }
  });
  it('emits the initial snapshot before buffered events and then publishes a fast terminal Run', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    let releaseHistory!: () => void;
    const historyReleased = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    fixture.runtime.history.mockImplementationOnce(async () => {
      await historyReleased;
      return { turns: [], nextCursor: null };
    });
    let reportReconcileStarted!: () => void;
    let releaseReconcile!: () => void;
    const reconcileStarted = new Promise<void>((resolve) => {
      reportReconcileStarted = resolve;
    });
    const reconcileReleased = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    vi.spyOn(fixture.store, 'invalidateFilePages').mockImplementationOnce(async () => {
      reportReconcileStarted();
      await reconcileReleased;
    });

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-fast-terminal',
      watchId: 'watch-fast-terminal',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-fast-terminal',
      prompt: 'Finish while the initial snapshot is loading.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_200 });
    await reconcileStarted;

    releaseHistory();
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    const snapshotIndex = fixture.frames.findIndex(
      (frame) => frame.type === 'watch.conversation.snapshot'
    );
    expect(fixture.frames[snapshotIndex]?.payload).toMatchObject({
      run: { id: 'run-1', status: 'RUNNING' }
    });
    expect(
      fixture.frames
        .slice(snapshotIndex + 1)
        .filter((frame) => frame.type === 'watch.conversation.event')
        .map((frame) => (frame.event as WorkbenchEvent).payload)
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'run',
          run: expect.objectContaining({ id: 'run-1', status: 'RUNNING' })
        })
      ])
    );

    expect(
      fixture.frames.some(
        (frame) =>
          frame.type === 'watch.conversation.event' &&
          ((frame.event as WorkbenchEvent).payload as { run?: { status?: string } }).run?.status ===
            'SUCCEEDED'
      )
    ).toBe(false);
    releaseReconcile();
    await vi.waitFor(() =>
      expect(fixture.frames).toContainEqual(
        expect.objectContaining({
          type: 'watch.conversation.event',
          event: expect.objectContaining({
            payload: expect.objectContaining({
              kind: 'run',
              run: expect.objectContaining({ id: 'run-1', status: 'SUCCEEDED', completedAt: 2200 })
            })
          })
        })
      )
    );
    const terminalIndex = fixture.frames.findIndex(
      (frame) =>
        frame.type === 'watch.conversation.event' &&
        ((frame.event as WorkbenchEvent).payload as { run?: { status?: string } }).run?.status ===
          'SUCCEEDED'
    );
    const filesIndex = fixture.frames.findIndex(
      (frame) =>
        frame.type === 'watch.conversation.event' &&
        ((frame.event as WorkbenchEvent).payload as { kind?: string }).kind === 'files'
    );
    expect(filesIndex).toBeGreaterThan(snapshotIndex);
    expect(terminalIndex).toBeGreaterThan(filesIndex);
  });
  it('re-reads an initial Watch snapshot when rollback completes during its history read', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const retained = rollbackTurn('turn-retained', 'Keep this message.', null);
    const removed = rollbackTurn('turn-removed', 'Remove this message.', 'turn-retained');
    let releaseInitialHistory!: () => void;
    const initialHistoryBlocked = new Promise<void>((resolve) => {
      releaseInitialHistory = resolve;
    });
    fixture.runtime.history
      .mockImplementationOnce(async () => {
        await initialHistoryBlocked;
        return { turns: [retained, removed], nextCursor: null };
      })
      .mockResolvedValueOnce({ turns: [retained, removed], nextCursor: null })
      .mockResolvedValue({ turns: [retained], nextCursor: null });

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-rollback-during-initial',
      watchId: 'watch-rollback-during-initial',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));

    await fixture.service.operations()['conversation.runtime.rollback']!({
      conversationId,
      turnId: removed.id,
      boundary: removed.rewind.before,
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    expect(
      fixture.frames.filter(
        (frame) =>
          frame.type === 'watch.conversation.snapshot' &&
          frame.watchId === 'watch-rollback-during-initial'
      )
    ).toHaveLength(0);

    releaseInitialHistory();
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter(
          (frame) =>
            frame.type === 'watch.conversation.snapshot' &&
            frame.watchId === 'watch-rollback-during-initial'
        )
      ).toHaveLength(1)
    );
    expect(
      fixture.frames.find(
        (frame) =>
          frame.type === 'watch.conversation.snapshot' &&
          frame.watchId === 'watch-rollback-during-initial'
      )?.payload
    ).toMatchObject({
      historyVersion: expect.stringMatching(/:1$/u),
      turns: [{ id: retained.id }]
    });
    expect(fixture.runtime.history).toHaveBeenCalledTimes(5);
  });
  it('publishes the authoritative file list after a projected upload or output is deleted', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'remove.txt'), 'remove');
    const [file] = (await fixture.store.filePage(7, { conversationId, path: '' })).files;
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-file-delete',
      watchId: 'watch-file-delete',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await expect(
      fixture.service.operations()['conversation.runtime.file.delete']!({
        conversationId,
        fileId: file!.id,
        expectedRevision: file!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toEqual({
      deletedFileId: file!.id,
      files: []
    });
    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              payload: {
                conversationId,
                kind: 'files',
                files: [],
                error: null
              }
            })
          })
        ])
      )
    );
  });
  it('enforces smaller template limits before starting a Run and restores them on startup failure', async () => {
    const apply = vi.fn(async (_user: string, _key: string, _bytes: number) => {});
    const f = await watchFixture(undefined, { check: async () => {}, apply });
    try {
      const conversationId = await createConversation(f);
      expect(apply.mock.calls.map((c) => c[2])).toEqual([1_000_000]);
      await seedUpgradeVersion(f.database, f.store, {
        quotas: { maxStorageBytes: 500_000, maxUploadBytes: 100_000 }
      });
      const send = (clientMessageId: string) =>
        f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId,
          prompt: 'quota',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        });
      apply.mockRejectedValueOnce(new Error('CONVERSATION_QUOTA_EXCEEDED'));
      await expect(send('rejected')).rejects.toThrow('CONVERSATION_UPGRADE_FAILED');
      expect(f.runtime.startRun).not.toHaveBeenCalled();
      f.runtime.startRun.mockRejectedValueOnce(new Error('START_FAILED'));
      await expect(send('failed')).rejects.toThrow('CONVERSATION_UPGRADE_FAILED');
      expect(apply.mock.calls.slice(-2).map((c) => c[2])).toEqual([500_000, 1_000_000]);
      await send('accepted');
      expect(f.store.requireConversation(7, conversationId).quota.maxBytes).toBe(500_000);
      expect(apply.mock.calls.map((c) => c[2])).toEqual([
        1_000_000, 500_000, 500_000, 1_000_000, 500_000
      ]);
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });
  it('rejects a browser policy read across an accepted network downgrade', async () => {
    const fixture = await watchFixture(undefined, undefined, undefined, 'UNRESTRICTED');
    const conversationId = await createConversation(fixture);
    const previous = fixture.store.requireConversation(7, conversationId).activeVersionId;
    await seedUpgradeVersion(fixture.database, fixture.store, { networkMode: 'NONE' });
    const operations = fixture.service.operations();
    const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
    await expect(operations['conversation.runtime.get']!(target)).resolves.toMatchObject({
      browser: { apiVersion: 1 }
    });
    const original = ConversationTemplates.prototype.loadTemplateVersion;
    const load = vi
      .spyOn(ConversationTemplates.prototype, 'loadTemplateVersion')
      .mockImplementation(async function (this: ConversationTemplates, id, templateId) {
        const version = await original.call(this, id, templateId);
        if (id === previous) {
          load.mockRestore();
          await operations['conversation.runtime.message']!({
            ...target,
            clientMessageId: 'upgrade-during-read',
            prompt: 'Continue offline.',
            attachmentIds: []
          });
        }
        return version;
      });
    try {
      await expect(operations['conversation.runtime.get']!(target)).rejects.toThrow(
        'CONVERSATION_TEMPLATE_CONFLICT'
      );
      expect(fixture.store.requireConversation(7, conversationId).activeVersionId).toBe(
        'version-2'
      );
      const current = await operations['conversation.runtime.get']!(target);
      expect(current).not.toHaveProperty('browser');
    } finally {
      load.mockRestore();
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 4000 });
      await fixture.service.dispose();
    }
  });
  it('settles an accepted Run even if the offline upgrade cannot finish browser cleanup', async () => {
    const fixture = await watchFixture(undefined, undefined, undefined, 'UNRESTRICTED');
    const conversationId = await createConversation(fixture);
    await seedUpgradeVersion(fixture.database, fixture.store, { networkMode: 'NONE' });
    fixture.browserClose.mockRejectedValueOnce(new Error('BROWSER_CLOSE_FAILED'));
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'browser-close-failure',
      prompt: 'Continue offline.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    expect(fixture.browserClose).toHaveBeenCalledWith(conversationId);
    expect(fixture.store.requireConversation(7, conversationId).activeVersionId).toBe('version-2');
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 4000 });
    await vi.waitFor(() => expect(fixture.service.active).toBe(false));
  });
  it('publishes self-contained configuration and template upgrade events', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-state',
      watchId: 'watch-state-1',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await fixture.service.operations()['conversation.runtime.config.update']!({
      conversationId,
      modelId: 'model-1',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await seedUpgradeVersion(fixture.database, fixture.store);
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-upgrade-event',
      prompt: 'Use the upgraded template.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'configuration',
                conversation: expect.objectContaining({ id: conversationId, modelId: 'model-1' })
              })
            })
          }),
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'upgrade',
                upgrade: expect.objectContaining({
                  status: 'SUCCEEDED',
                  previousVersionId: 'version-1',
                  activeVersionId: 'version-2'
                })
              })
            })
          })
        ])
      )
    );
  });
  it('still publishes a terminal Run when file reconciliation fails safely', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-failed-files',
      watchId: 'watch-failed-files',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-failed-files',
      prompt: 'Finish despite an invalid file.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const outside = join(fixture.store.rootDirectory, '..', 'outside-file.txt');
    await writeFile(outside, 'outside');
    await symlink(outside, join(paths.filesDirectory, 'invalid.txt'));
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_300 });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'run',
                run: expect.objectContaining({ status: 'SUCCEEDED', completedAt: 2_300 })
              })
            })
          })
        ])
      )
    );
  });
  it('releases the active Hosted Watch when the conversation is permanently deleted', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const watch = fixture.service.operations()['conversation.runtime.watch']!;
    await watch({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-delete',
      watchId: 'watch-delete-1',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    expect(
      fixture.service.publishRuntimeEvent(conversationId, {
        kind: 'RUN',
        executionId: 'after-delete',
        sequence: 10,
        createdAt: 3_000,
        payload: { status: 'RUNNING' }
      })
    ).toBe(false);
    await expect(
      watch({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-delete',
        watchId: 'watch-delete-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
  });
  it('shares one Session Watch slot with native sessions and replaces leases in both directions', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const nativeFrames: unknown[] = [];
    const session = {
      id: 'session-native-1',
      workspaceId: 'workspace-1',
      externalSessionId: 'external-native-1'
    } as NodeAgentSession;
    const native = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => ({ activity: 'IDLE' }),
      readPage: async () => ({ turns: [] }),
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => nativeFrames.push(event),
      nodeId: () => 'node-1',
      nodeGeneration: () => 'generation-hosted',
      sessionWatchSlots: fixture.slots
    });
    const nativeWatch = native.operations()['session.watch']!;

    await nativeWatch({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-native-1',
      mode: 'initial',
      __workspaceWatchSessionHash: 'session-hash'
    });
    await vi.waitFor(() => expect(nativeFrames).toHaveLength(1));

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-hosted-2',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter(
          (frame) =>
            frame.type === 'watch.conversation.snapshot' &&
            frame.workbenchConnectionId === 'connection-shared'
        )
      ).toHaveLength(1)
    );
    expect(
      native.emitRealtime(session.id, {
        sequence: 1,
        category: 'run',
        payload: { run: { id: 'run-native' } }
      })
    ).toBe(false);

    await nativeWatch({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-native-2',
      mode: 'initial',
      __workspaceWatchSessionHash: 'session-hash'
    });
    const conversationEventCount = fixture.frames.filter(
      (frame) => frame.type === 'watch.conversation.event'
    ).length;
    fixture.service.publishRuntimeEvent(conversationId, {
      kind: 'RUN',
      executionId: 'run-2',
      sequence: 3,
      createdAt: 2_200,
      payload: { status: 'RUNNING' }
    });
    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')
    ).toHaveLength(conversationEventCount);
    await expect(
      fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-shared',
        watchId: 'watch-hosted-2',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('SESSION_WATCH_NOT_FOUND');
    native.clear();
  });
});
