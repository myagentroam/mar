import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupConversationRuntimeFixtures,
  createConversation,
  createRequest,
  deferredRun,
  conversationHistoryPage,
  modelOne,
  runtimeFixture
} from './support/conversation-runtime-fixture.js';

afterEach(cleanupConversationRuntimeFixtures);

describe('Node hosted conversation runtime', () => {
  it.each(['user_message', 'assistant_message'] as const)(
    'branches at a verified %s into an isolated home with only preferences',
    async (kind) => {
      const fixture = await runtimeFixture();
      const source = await createConversation(fixture);
      const paths = fixture.store.pathsForConversation(7, source.id);
      await writeFile(join(paths.filesDirectory, 'AGENTS.md'), 'Remember this.\n');
      await writeFile(join(paths.filesDirectory, 'result.txt'), 'private output');
      const turn = conversationTurn('turn-2', 'Branch here', 'turn-1');
      const item = {
        ...turn.items[0]!,
        id: 'answer',
        kind: 'assistant_message',
        payload: { text: 'Done', format: 'markdown', model: 'model-1' }
      };
      fixture.runtime.history.mockResolvedValueOnce(
        conversationHistoryPage([{ ...turn, items: [...turn.items, item] }])
      );
      fixture.runtime.createSession.mockResolvedValueOnce({ sessionId: 'branch-session' });
      const request = {
        ...createRequest(),
        clientRequestId: 'branch-request',
        fork: {
          conversationId: source.id,
          turnId: turn.id,
          itemId: kind === 'user_message' ? turn.userItemId : item.id
        }
      };
      const create = fixture.service.operations()['conversation.runtime.create']!;
      const { conversation: branch } = (await create(request)) as { conversation: typeof source };
      const destination = fixture.store.pathsForConversation(7, branch.id);
      expect(branch.id).not.toBe(source.id);
      expect(fixture.runtime.createSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          homeDirectory: destination.homeDirectory,
          fork: {
            homeDirectory: paths.homeDirectory,
            sessionId: source.sessionId,
            boundaryTurnId: turn.id,
            beforeTurn: kind === 'user_message'
          }
        })
      );
      expect(await readFile(join(destination.filesDirectory, 'AGENTS.md'), 'utf8')).toBe(
        'Remember this.\n'
      );
      await expect(readFile(join(destination.filesDirectory, 'result.txt'))).rejects.toMatchObject({
        code: 'ENOENT'
      });
      await expect(create(request)).resolves.toMatchObject({ conversation: { id: branch.id } });
      expect(fixture.runtime.createSession).toHaveBeenCalledTimes(2);
      await expect(create({ ...request, clientRequestId: 'stale' })).rejects.toThrow(
        'CONVERSATION_INPUT_INVALID'
      );
      expect(fixture.runtime.createSession).toHaveBeenCalledTimes(2);
    }
  );

  it('validates the authoritative terminal user turn and atomically rolls back the assigned Session', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversation.id);
    await writeFile(join(paths.filesDirectory, 'keep-after-rollback.txt'), 'keep');
    const files = async () =>
      (await fixture.store.filePage(7, { conversationId: conversation.id, path: '' })).files;
    const [retainedFile] = await files();
    const original = fixture.store.requireConversation(7, conversation.id);
    const target = conversationTurn('turn-2', 'Rollback this message.', 'turn-1');
    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([conversationTurn('turn-1', 'Keep this message.', null), target])
    );
    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([conversationTurn('turn-1', 'Keep this message.', null)])
    );
    const historyCallsBeforeRollback = fixture.runtime.history.mock.calls.length;

    const snapshot = (await fixture.service.operations()['conversation.runtime.rollback']!({
      conversationId: conversation.id,
      turnId: 'turn-2',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    })) as {
      nodeAppVersion: string;
      conversation: typeof conversation;
      turns: Array<{ id: string }>;
      files: Array<{ id: string; relativePath: string }>;
    };

    expect(fixture.runtime.rollback).toHaveBeenCalledWith({
      conversationId: conversation.id,
      sessionId: conversation.sessionId,
      homeDirectory: expect.stringMatching(/\/home$/u),
      modelId: conversation.modelId,
      boundaryTurnId: 'turn-1'
    });
    expect(fixture.runtime.history).toHaveBeenCalledTimes(historyCallsBeforeRollback + 2);
    expect(snapshot.nodeAppVersion).toBe('0.9.55');
    expect(snapshot.turns.map((turn) => turn.id)).toEqual(['turn-1']);
    expect(snapshot).toMatchObject({ fileListing: 'paged', files: [] });
    expect(await files()).toEqual([
      expect.objectContaining({
        id: retainedFile!.id,
        relativePath: 'keep-after-rollback.txt'
      })
    ]);
    await expect(
      readFile(join(paths.filesDirectory, 'keep-after-rollback.txt'), 'utf8')
    ).resolves.toBe('keep');
    expect(snapshot.conversation).toMatchObject({
      id: original.id,
      sessionId: original.sessionId,
      templateId: original.templateId,
      activeVersionId: original.activeVersionId,
      modelId: original.modelId,
      status: original.status,
      lastActivityAt: original.lastActivityAt
    });
  });

  it.each(['recent', 'older', 'stale'] as const)(
    'stops reading history at the page containing the rollback target (%s)',
    async (position) => {
      const fixture = await runtimeFixture();
      const conversation = await createConversation(fixture);
      const retained = conversationTurn('turn-1', 'Keep this message.', null);
      const target = conversationTurn('turn-2', 'Remove this message.', retained.id);
      const newer = conversationTurn('turn-3', 'Remove this too.', target.id);
      fixture.runtime.history.mockClear();
      fixture.runtime.history.mockImplementation(async ({ cursor }) => {
        if (fixture.runtime.rollback.mock.calls.length > 0)
          return conversationHistoryPage([retained], 'retained-history');
        if (cursor === undefined)
          return conversationHistoryPage(
            position === 'recent' ? [target, newer] : [newer],
            'older-page'
          );
        if (cursor === 'older-page' && position !== 'recent')
          return conversationHistoryPage([retained, target], 'unneeded-page');
        throw new Error('Rollback read history older than the target');
      });

      const rollback = fixture.service.operations()['conversation.runtime.rollback']!({
        conversationId: conversation.id,
        turnId: target.id,
        itemId: target.userItemId,
        boundary: position === 'stale' ? 'stale-boundary' : target.rewind.before,
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      });
      if (position === 'stale') {
        await expect(rollback).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');
        expect(fixture.runtime.rollback).not.toHaveBeenCalled();
      } else {
        await expect(rollback).resolves.toMatchObject({
          turns: [{ id: retained.id }],
          historyNextCursor: 'retained-history'
        });
        expect(fixture.runtime.rollback).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ boundaryTurnId: retained.id })
        );
      }
      expect(
        fixture.runtime.history.mock.calls.map(([{ cursor, limit }]) => [cursor, limit])
      ).toEqual([
        [undefined, 6],
        ...(position === 'recent' ? [] : [['older-page', 100]]),
        ...(position === 'stale' ? [] : [[undefined, 6]])
      ]);
    }
  );

  it('forwards the selected steered user identity to the Hosted SDK runtime', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const target = conversationTurn('turn-2', 'Original message.', 'turn-1');
    const steeredItem = {
      ...target.items[0]!,
      id: 'steered-user-item',
      payload: { ...target.items[0]!.payload, clientMessageId: 'steered-message' }
    };
    const turn = { ...target, items: [...target.items, steeredItem] };
    fixture.runtime.history.mockResolvedValueOnce(conversationHistoryPage([turn]));

    await fixture.service.operations()['conversation.runtime.rollback']!({
      conversationId: conversation.id,
      turnId: 'turn-2',
      itemId: 'steered-user-item',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    });

    expect(fixture.runtime.rollback).toHaveBeenCalledWith({
      conversationId: conversation.id,
      sessionId: conversation.sessionId,
      homeDirectory: expect.stringMatching(/\/home$/u),
      modelId: conversation.modelId,
      boundaryTurnId: 'turn-1',
      beforeInput: { turnId: 'turn-2', clientMessageId: 'steered-message' }
    });
  });

  it('rejects ambiguous or invalid Hosted message selectors before calling the SDK runtime', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const target = conversationTurn('turn-2', 'Original message.', 'turn-1');
    const steeredItem = {
      ...target.items[0]!,
      id: 'steered-user-item',
      payload: { ...target.items[0]!.payload, clientMessageId: 'steered-message' }
    };
    const assistantItem = {
      ...target.items[0]!,
      id: 'assistant-item',
      kind: 'assistant_message' as const,
      payload: { text: 'Assistant response.', format: 'markdown', model: null }
    };
    const multiInputTurn = {
      ...target,
      items: [...target.items, steeredItem, assistantItem]
    };
    const missingIdentityTurn = {
      ...multiInputTurn,
      items: multiInputTurn.items.map((item) =>
        item.id === steeredItem.id
          ? { ...item, payload: { ...steeredItem.payload, clientMessageId: null } }
          : item
      )
    };
    const crossTurnUser = { ...target.items[0]!, id: 'user-from-another-turn', turnId: 'turn-3' };
    const otherTurn = {
      ...target,
      id: 'turn-3',
      userItemId: crossTurnUser.id,
      rewind: { before: 'turn-2', after: 'turn-3' },
      items: [crossTurnUser]
    };
    const rollback = fixture.service.operations()['conversation.runtime.rollback']!;
    const cases = [
      { turns: [multiInputTurn], itemId: undefined },
      { turns: [multiInputTurn], itemId: 'forged-item' },
      { turns: [multiInputTurn], itemId: 'assistant-item' },
      { turns: [multiInputTurn, otherTurn], itemId: 'user-from-another-turn' },
      { turns: [missingIdentityTurn], itemId: 'steered-user-item' }
    ];

    for (const { turns, itemId } of cases) {
      fixture.runtime.history.mockResolvedValueOnce(conversationHistoryPage(turns));
      await expect(
        rollback({
          conversationId: conversation.id,
          turnId: 'turn-2',
          ...(itemId === undefined ? {} : { itemId }),
          boundary: 'turn-1',
          __requestUserId: 7,
          __marAgentModels: [modelOne]
        })
      ).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');
    }

    expect(fixture.runtime.rollback).not.toHaveBeenCalled();
  });

  it('rejects rollback while the authoritative activity remains non-idle', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const pending = deferredRun('run-activity');
    let releaseStart!: () => void;
    let notifyStart!: () => void;
    const startBlocked = new Promise<void>((resolve) => (releaseStart = resolve));
    const startEntered = new Promise<void>((resolve) => (notifyStart = resolve));
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      notifyStart();
      await startBlocked;
      return pending.handle;
    });
    const operations = fixture.service.operations();
    const rollback = fixture.service.operations()['conversation.runtime.rollback']!;
    const input = {
      conversationId: conversation.id,
      turnId: 'turn-2',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    };
    const historyCallsBeforeRollback = fixture.runtime.history.mock.calls.length;

    const message = operations['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-activity',
      prompt: 'Start.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await startEntered;
    await expect(rollback(input)).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
    releaseStart();
    await message;
    await expect(rollback(input)).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
    expect(
      await operations['conversation.runtime.interrupt']!({
        conversationId: conversation.id,
        __requestUserId: 7
      })
    ).toEqual({ interrupted: true });
    await expect(rollback(input)).rejects.toThrow('CONVERSATION_RUN_ACTIVE');

    expect(fixture.runtime.history).toHaveBeenCalledTimes(historyCallsBeforeRollback);
    expect(fixture.runtime.rollback).not.toHaveBeenCalled();
    pending.complete({ status: 'INTERRUPTED', completedAt: 3_000 });
    await vi.waitFor(() =>
      expect(fixture.store.findMessage(7, conversation.id, 'message-activity')).toMatchObject({
        status: 'INTERRUPTED'
      })
    );
  });

  it('rejects forged, non-user, and non-terminal rollback targets before touching SDK history', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const rollback = fixture.service.operations()['conversation.runtime.rollback']!;
    const forged = conversationTurn('turn-2', 'Do not roll back.', 'turn-1');
    fixture.runtime.history.mockResolvedValueOnce(conversationHistoryPage([forged]));

    await expect(
      rollback({
        conversationId: conversation.id,
        turnId: 'turn-2',
        boundary: 'forged-boundary',
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      })
    ).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');

    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([
        {
          ...forged,
          status: 'RUNNING',
          completedAt: null
        }
      ])
    );
    await expect(
      rollback({
        conversationId: conversation.id,
        turnId: 'turn-2',
        boundary: 'turn-1',
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      })
    ).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');

    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([
        {
          ...forged,
          userItemId: null,
          items: forged.items.map((item) => ({
            ...item,
            kind: 'assistant_message',
            payload: { text: 'Agent output', format: 'markdown', model: null }
          }))
        }
      ])
    );
    await expect(
      rollback({
        conversationId: conversation.id,
        turnId: 'turn-2',
        boundary: 'turn-1',
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      })
    ).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');
    expect(fixture.runtime.rollback).not.toHaveBeenCalled();

    fixture.runtime.history.mockResolvedValueOnce(conversationHistoryPage([forged]));
    fixture.runtime.rollback.mockRejectedValueOnce(new Error('MAR_AGENT_ROLLBACK_TARGET_INVALID'));
    await expect(
      rollback({
        conversationId: conversation.id,
        turnId: 'turn-2',
        boundary: 'turn-1',
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      })
    ).rejects.toThrow('CONVERSATION_ROLLBACK_TARGET_INVALID');
  });

  it('serializes rollback against message admission and pushes the authoritative snapshot to Watch', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    await operations['conversation.runtime.watch']!({
      conversationId: conversation.id,
      mode: 'initial',
      workbenchConnectionId: 'connection-rollback',
      watchId: 'watch-rollback',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    });
    await vi.waitFor(() =>
      expect(
        fixture.watchFrames.filter(
          (frame) => (frame as { type?: string }).type === 'watch.conversation.snapshot'
        )
      ).toHaveLength(1)
    );

    let releaseHistory!: () => void;
    const historyBlocked = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    fixture.runtime.history.mockImplementationOnce(async () => {
      await historyBlocked;
      return conversationHistoryPage([
        conversationTurn('turn-1', 'Keep this message.', null),
        conversationTurn('turn-2', 'Rollback this message.', 'turn-1')
      ]);
    });
    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([conversationTurn('turn-1', 'Keep this message.', null)])
    );
    const rollback = operations['conversation.runtime.rollback']!({
      conversationId: conversation.id,
      turnId: 'turn-2',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    });

    await expect(
      operations['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId: 'message-during-rollback',
        prompt: 'This must not start.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: modelOne,
        __marAgentModels: [modelOne]
      })
    ).rejects.toThrow('CONVERSATION_STATE_INVALID');
    expect(fixture.runtime.startRun).not.toHaveBeenCalled();
    releaseHistory();
    await rollback;

    await vi.waitFor(() =>
      expect(
        fixture.watchFrames.filter(
          (frame) => (frame as { type?: string }).type === 'watch.conversation.snapshot'
        )
      ).toHaveLength(2)
    );
    expect(fixture.watchFrames.at(-1)).toMatchObject({
      type: 'watch.conversation.snapshot',
      conversationId: conversation.id,
      payload: {
        turns: [{ id: 'turn-1' }]
      }
    });
  });

  it('rejects deletion while rollback owns the conversation history mutation', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    let releaseHistory!: () => void;
    const historyBlocked = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    fixture.runtime.history.mockImplementationOnce(async () => {
      await historyBlocked;
      return conversationHistoryPage([
        conversationTurn('turn-1', 'Keep this message.', null),
        conversationTurn('turn-2', 'Rollback this message.', 'turn-1')
      ]);
    });
    const rollback = operations['conversation.runtime.rollback']!({
      conversationId: conversation.id,
      turnId: 'turn-2',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    });

    await expect(
      operations['conversation.runtime.delete']!({
        conversationId: conversation.id,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_STATE_INVALID');
    expect(fixture.store.requireConversation(7, conversation.id).id).toBe(conversation.id);

    releaseHistory();
    await rollback;
  });

  it('rejects rollback while a message is starting, active, or settling', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    const pending = deferredRun('run-rollback-blocked');
    let releaseStart!: () => void;
    const startBlocked = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      await startBlocked;
      fixture.pendingRuns.push(pending);
      return pending.handle;
    });
    const message = operations['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-rollback-blocked',
      prompt: 'Start.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await Promise.resolve();
    const rollbackInput = {
      conversationId: conversation.id,
      turnId: 'turn-2',
      boundary: 'turn-1',
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    };
    await expect(operations['conversation.runtime.rollback']!(rollbackInput)).rejects.toThrow(
      'CONVERSATION_RUN_ACTIVE'
    );

    releaseStart();
    await message;
    await expect(operations['conversation.runtime.rollback']!(rollbackInput)).rejects.toThrow(
      'CONVERSATION_RUN_ACTIVE'
    );
    pending.complete({ status: 'SUCCEEDED', completedAt: 6_000 });
    await vi.waitFor(() =>
      expect(
        fixture.store.findMessage(7, conversation.id, 'message-rollback-blocked')
      ).toMatchObject({ status: 'SUCCEEDED' })
    );
  });
});

function conversationTurn(id: string, text: string, before: string | null) {
  const userItemId = `${id}:user`;
  return {
    id,
    sessionId: 'session-1',
    runId: `run-${id}`,
    userItemId,
    status: 'SUCCEEDED' as const,
    model: 'model-1',
    effort: null,
    access: 'full-access' as const,
    rewind: { before, after: id },
    items: [
      {
        id: userItemId,
        sessionId: 'session-1',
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
