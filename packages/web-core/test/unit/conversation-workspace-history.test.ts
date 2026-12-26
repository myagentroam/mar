import {
  conversation,
  snapshot,
  deferred,
  service,
  recoveryHarness
} from './support/conversation-workspace-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { conversationWorkProcessProjection } from '../../src/util/conversation-work-process.js';
import { type ConversationRequest } from '../../src/service/conversation-workspace-service.js';
function conversationTurn(id: string, at: number, text: string) {
  return {
    id,
    sessionId: 'session-1',
    runId: null,
    userItemId: `${id}:user`,
    status: 'SUCCEEDED' as const,
    model: 'model-1',
    effort: null,
    access: 'full-access' as const,
    rewind: { before: null, after: id },
    items: [
      {
        id: `${id}:user`,
        sessionId: 'session-1',
        turnId: id,
        runId: null,
        parentItemId: null,
        sourceSequence: null,
        revision: 0,
        kind: 'user_message' as const,
        status: 'COMPLETED' as const,
        payload: {
          text,
          contexts: [],
          delivery: 'ACCEPTED' as const,
          clientMessageId: null
        },
        startedAt: at,
        completedAt: at
      }
    ],
    startedAt: at,
    completedAt: at
  };
}

describe('Web Conversation Workspace Service', () => {
  it('accepts the previous answer without clearing a newer Run on an older settlement', async () => {
    const { workspace, frame, begin } = recoveryHarness();
    await begin();
    try {
      const run = { id: 'second', status: 'RUNNING', startedAt: 8, completedAt: null };
      const emitRun = (sequence: number) =>
        workspace.handleWatchEvent({
          ...frame(),
          type: 'watch.conversation.event',
          event: {
            sequence,
            category: 'conversation',
            payload: { conversationId: conversation.id, kind: 'run', run }
          }
        });
      emitRun(8);
      const settle = (order: number, watermark: number) =>
        workspace.handleWatchEvent({
          ...frame(),
          snapshotSequence: order,
          payload: {
            ...snapshot,
            snapshotSequence: watermark,
            turns: [conversationTurn('previous', 5, 'Prior')]
          }
        });
      settle(2, 7);
      expect(workspace.turns.value[0]?.id).toBe('previous');
      expect(workspace.snapshot.value?.run).toEqual(run);
      settle(3, 10);
      expect(workspace.snapshot.value?.run).toBeNull();
      emitRun(9);
      expect(workspace.snapshot.value?.run).toBeNull();
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
  it('makes a failed settlement read-only until a fresh Watch succeeds', async () => {
    const { workspace, frame, begin } = recoveryHarness();
    await begin();
    try {
      workspace.handleWatchEvent({
        ...frame(),
        type: 'watch.failed',
        watchType: 'conversation',
        code: 'CONVERSATION_WATCH_FAILED',
        message: 'Snapshot failed.'
      });
      expect(workspace.watchReady.value).toBe(false);
      expect(workspace.watchFailureCode.value).toBe('CONVERSATION_WATCH_FAILED');
      expect(workspace.handleWatchEvent({ ...frame(), snapshotSequence: 2 })).toBe(false);
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
  it('flushes queued text on Run settlement without a runtime completion and ignores late deltas', async () => {
    const { workspace, frame, begin } = recoveryHarness();
    await begin();
    try {
      const emit = (sequence: number, payload: object) =>
        workspace.handleWatchEvent({
          ...frame(),
          type: 'watch.conversation.event',
          event: {
            sequence,
            category: 'conversation',
            payload: { conversationId: 'conversation-1', ...payload }
          }
        });
      const delta = (sequence: number, text: string) =>
        emit(sequence, {
          kind: 'runtime',
          runtimeEvent: {
            kind: 'DELTA',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence,
            createdAt: sequence,
            payload: { itemId: 'answer', text }
          }
        });
      delta(2, 'Answer');
      emit(3, {
        kind: 'run',
        run: { id: 'run-1', status: 'SUCCEEDED', startedAt: 2, completedAt: 3 }
      });
      expect(workspace.turns.value).toMatchObject([
        {
          status: 'SUCCEEDED',
          completedAt: 3,
          items: [{ status: 'COMPLETED', payload: { text: 'Answer' } }]
        }
      ]);
      delta(4, ' stale');
      await Promise.resolve();
      expect(workspace.turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Answer' });
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
  it('shows running work and recovers a missed final Item from the settlement snapshot', async () => {
    const { workspace, frame, begin } = recoveryHarness();
    await begin();
    try {
      const turn = conversationTurn('turn-1', 2, 'Inspect');
      // A reconnect can see persisted input before the first live Item, without a Run ID.
      const active = frame(undefined, workspace.snapshot.value!.run);
      workspace.handleWatchEvent({
        ...active,
        snapshotSequence: 2,
        payload: {
          ...active.payload,
          turns: [{ ...turn, status: 'INTERRUPTED', completedAt: null }]
        }
      });
      const processGroup = { id: 'process-1', isStart: true };
      const reasoning = {
        ...turn.items[0],
        id: 'reasoning-1',
        kind: 'reasoning',
        processGroup,
        payload: { representation: 'summary', sections: [{ index: 0, text: 'Checking' }] }
      };
      workspace.handleWatchEvent({
        ...frame(),
        type: 'watch.conversation.event',
        event: {
          sequence: 42,
          category: 'conversation',
          payload: {
            conversationId: 'conversation-1',
            kind: 'runtime',
            runtimeEvent: {
              executionId: 'run-1',
              turnId: turn.id,
              sequence: 2,
              createdAt: 3,
              kind: 'ITEM',
              payload: { item: { ...reasoning, itemId: reasoning.id, status: 'IN_PROGRESS' } }
            }
          }
        }
      });
      const run = workspace.snapshot.value!.run!;
      expect(
        conversationWorkProcessProjection(workspace.turns.value, [], [run]).metadataBlocks
      ).toContainEqual(expect.objectContaining({ groupId: processGroup.id, status: 'running' }));
      const final = {
        ...turn.items[0],
        id: 'answer',
        kind: 'assistant_message',
        payload: { text: 'Final answer', format: 'markdown', model: null }
      };
      const settle = (order: number, watermark: number) =>
        workspace.handleWatchEvent({
          ...frame(),
          snapshotSequence: order,
          payload: {
            ...snapshot,
            snapshotSequence: watermark,
            turns: [{ ...turn, items: [...turn.items, reasoning, final] }]
          }
        });
      settle(3, 41);
      expect(workspace.snapshot.value?.run?.status).toBe('RUNNING');
      expect(workspace.turns.value[0]?.items).toHaveLength(2);
      settle(4, 44);
      expect(workspace.turns.value[0]?.items.at(-1)?.payload).toMatchObject({
        text: 'Final answer'
      });
      expect(workspace.snapshot.value?.run).toBeNull();
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
  it('preserves authoritative work process metadata when projecting a hosted snapshot', () => {
    const workspace = service(async () => {
      throw new Error('Unexpected request');
    });
    const turn = conversationTurn('turn-process', 20, 'Request');
    const processGroup = { id: 'process-hosted', isStart: true };
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: [
        {
          ...turn,
          items: [
            ...turn.items,
            {
              ...turn.items[0],
              id: 'reasoning-hosted',
              kind: 'reasoning',
              processGroup,
              payload: { representation: 'summary', sections: [{ index: 0, text: 'Inspect.' }] }
            }
          ]
        }
      ]
    } as never);
    expect(workspace.turns.value[0]?.items[1]?.processGroup).toEqual(processGroup);
  });
  it('repairs the cursor after overflow without losing a newer live reply to a delayed history read', async () => {
    const history = deferred<unknown>();
    let watchId = '';
    const workspace = service(async (path, init) => {
      if (path.includes('/history?')) return history.promise as never;
      if (init?.method === 'DELETE') return undefined as never;
      watchId = JSON.parse(String(init?.body)).watchId;
      return {
        accepted: true,
        watchId,
        nodeGeneration: 'generation-current',
        expiresAt: Date.now() + 45_000
      } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const ready = workspace.beginSelectedConversationWatch();
    const identity = {
      workbenchConnectionId: 'connection-current',
      watchId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1'
    };
    const turns = Array.from({ length: 30 }, (_, i) =>
      conversationTurn('history-' + i, i + 1, 'Prior')
    );
    workspace.handleWatchEvent({
      ...identity,
      type: 'watch.conversation.snapshot',
      snapshotSequence: 1,
      payload: { ...snapshot, turns }
    });
    await ready;
    try {
      const emit = (sequence: number, kind: string, payload: object) =>
        workspace.handleWatchEvent({
          ...identity,
          type: 'watch.conversation.event',
          event: {
            sequence,
            category: 'conversation',
            payload: {
              conversationId: identity.conversationId,
              kind: 'runtime',
              runtimeEvent: {
                executionId: 'run-live',
                turnId: 'turn-live',
                createdAt: 40,
                sequence,
                kind,
                payload
              }
            }
          }
        });
      emit(2, 'RUN', { status: 'RUNNING' });
      emit(3, 'ITEM', {
        item: {
          itemId: 'reply',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Latest reply' }
        }
      });
      history.resolve({ turns: turns.slice(-10), nextCursor: 'repaired' });
      await vi.waitFor(() => expect(workspace.historyNextCursor.value).toBe('repaired'));
      expect(workspace.turns.value.at(-1)).toMatchObject({
        id: 'turn-live',
        items: [{ payload: { text: 'Latest reply' } }]
      });
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
  it('requests three older turns per page and stops at the end of hosted history', async () => {
    const requests: { cursor: string | null; limit: number }[] = [];
    const turns = [1, 2, 3, 4, 5].map((id) => conversationTurn(`turn-${id}`, id, `Reply ${id}`));
    const workspace = service(async (path) => {
      const query = new URLSearchParams(path.split('?')[1]);
      const cursor = query.get('cursor');
      const limit = Number(query.get('limit'));
      requests.push({ cursor, limit });
      const end = Number(cursor);
      const start = Math.max(0, end - limit);
      return { turns: turns.slice(start, end), nextCursor: start ? String(start) : null } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: turns.slice(-1),
      historyNextCursor: '4'
    } as never);

    await workspace.loadOlderHistory();
    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(
      turns.slice(1).map((turn) => turn.id)
    );
    expect(workspace.historyNextCursor.value).toBe('1');
    await workspace.loadOlderHistory();
    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(turns.map((turn) => turn.id));
    expect(workspace.historyNextCursor.value).toBeNull();
    await workspace.loadOlderHistory();
    expect(requests).toEqual([
      { cursor: '4', limit: 3 },
      { cursor: '1', limit: 3 }
    ]);
  });
  it('loads older hosted turns by cursor and preserves them when a recent Watch snapshot arrives', async () => {
    let watchId = '';
    const latest = conversationTurn('turn-latest', 20, 'Latest');
    const older = conversationTurn('turn-older', 10, 'Older');
    const workspace = service(async (path, init) => {
      if (path.includes('/history?')) {
        const query = new URLSearchParams(path.split('?')[1]);
        expect(query.get('limit')).toBe('3');
        expect(query.get('cursor')).toBe('older-cursor');
        return { turns: [older], nextCursor: null } as never;
      }
      if (path.endsWith('/watch')) {
        if (init?.method === 'DELETE') return undefined as never;
        watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
        return {
          accepted: true,
          watchId,
          nodeGeneration: 'generation-current',
          expiresAt: Date.now() + 45_000
        } as never;
      }
      throw new Error(`unexpected request: ${path}`);
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: [latest],
      historyNextCursor: 'older-cursor'
    } as never);
    expect(workspace.watchReady.value).toBe(false);

    await workspace.loadOlderHistory();
    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(['turn-older', 'turn-latest']);
    expect(workspace.historyNextCursor.value).toBeNull();

    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    expect(workspace.watchReady.value).toBe(false);
    expect(
      workspace.handleWatchEvent({
        type: 'watch.conversation.snapshot',
        workbenchConnectionId: 'connection-current',
        watchId,
        nodeGeneration: 'generation-current',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        revision: 1,
        snapshotSequence: 2,
        expiresAt: Date.now() + 45_000,
        payload: {
          ...snapshot,
          turns: [{ ...latest, completedAt: 21 }],
          historyNextCursor: 'older-cursor',
          snapshotSequence: 2
        }
      })
    ).toBe(true);
    await initial;
    expect(workspace.watchReady.value).toBe(true);
    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(['turn-older', 'turn-latest']);
    expect(workspace.historyNextCursor.value).toBeNull();
    workspace.pauseSelectedConversationWatch();
    expect(workspace.watchReady.value).toBe(false);
  });
  it('Keeps older history errors scoped to the selected conversation and retries only on explicit load', async () => {
    let rejectOldHistory!: (error: Error) => void;
    const oldHistory = new Promise<never>((_resolve, reject) => {
      rejectOldHistory = reject;
    });
    const current = conversationTurn('turn-current-2', 20, 'Current');
    const older = conversationTurn('turn-older-2', 10, 'Older');
    const requests: string[] = [];
    let currentHistoryRequests = 0;
    const workspace = service(async (path) => {
      if (!path.includes('/history?')) throw new Error(`unexpected request: ${path}`);
      requests.push(path);
      if (path.includes('conversation-1')) return oldHistory as never;
      currentHistoryRequests += 1;
      if (currentHistoryRequests === 1) throw new Error('temporary history failure');
      return { turns: [older], nextCursor: null } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: [conversationTurn('turn-current-1', 30, 'Old selection')],
      historyNextCursor: 'cursor-one'
    } as never);

    const staleLoad = workspace.loadOlderHistory();
    workspace.selectConversation('node-1', 'conversation-2', {
      ...snapshot,
      conversation: { ...conversation, id: 'conversation-2' },
      turns: [current],
      historyNextCursor: 'cursor-two'
    } as never);
    rejectOldHistory(new Error('stale selection failed'));
    await staleLoad;

    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(['turn-current-2']);
    expect(workspace.historyNextCursor.value).toBe('cursor-two');
    expect(workspace.olderHistoryError.value).toBeUndefined();
    expect(requests).toHaveLength(1);

    await workspace.loadOlderHistory();
    expect(workspace.olderHistoryError.value).toBeInstanceOf(Error);
    expect(requests).toHaveLength(2);

    await workspace.loadOlderHistory();
    expect(requests).toHaveLength(3);
    expect(workspace.turns.value.map((turn) => turn.id)).toEqual([
      'turn-older-2',
      'turn-current-2'
    ]);
    expect(workspace.historyNextCursor.value).toBeNull();
    expect(workspace.olderHistoryError.value).toBeUndefined();
  });
  it('Clears hosted older loading when rollback replaces the authoritative history window', async () => {
    const olderResponse = deferred<unknown>();
    const rollbackResponse = deferred<unknown>();
    const current = conversationTurn('turn-current', 20, 'Current');
    const older = conversationTurn('turn-older', 10, 'Older');
    const request = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.includes('/history?')) return olderResponse.promise as never;
      if (path.endsWith('/rollback')) return rollbackResponse.promise as never;
      throw new Error(`unexpected request: ${path}`);
    });
    const workspace = service(request as ConversationRequest);
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: [current],
      historyNextCursor: 'older-cursor'
    } as never);

    const loading = workspace.loadOlderHistory();
    expect(workspace.loadingOlderHistory.value).toBe(true);
    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    const rollback = workspace.rollback(current.id, null, 'turn-current:user');
    rollbackResponse.resolve({
      ...snapshot,
      turns: [current],
      historyNextCursor: 'fresh-cursor',
      snapshotSequence: 2
    });
    await rollback;
    olderResponse.resolve({ turns: [older], nextCursor: null });
    await loading;

    expect(workspace.turns.value.map((turn) => turn.id)).toEqual(['turn-current']);
    expect(workspace.historyNextCursor.value).toBe('fresh-cursor');
    expect(workspace.loadingOlderHistory.value).toBe(false);
    const rollbackCall = request.mock.calls.find(([path]) => path.endsWith('/rollback'));
    expect(rollbackCall?.[0]).toBe('/api/nodes/node-1/conversations/conversation-1/rollback');
    expect(JSON.parse(rollbackCall?.[1]?.body as string)).toEqual({
      turnId: 'turn-current',
      boundary: null,
      itemId: 'turn-current:user'
    });
  });
  it.each(['initial', 'reset'] as const)(
    'does not replace newer text flushed after %s while a rollback response is pending',
    async (mode) => {
      const rollbackResponse = deferred<unknown>();
      let watchId = '';
      const workspace = service(async (path, init) => {
        if (path.endsWith('/watch')) {
          watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
          return {
            accepted: true,
            watchId,
            nodeGeneration: 'generation-current',
            expiresAt: Date.now() + 45_000
          } as never;
        }
        if (path.endsWith('/rollback')) return rollbackResponse.promise as never;
        throw new Error('UNEXPECTED_REQUEST');
      });
      workspace.selectConversation('node-1', 'conversation-1');
      const initial = workspace.beginSelectedConversationWatch();
      await Promise.resolve();
      const identity = {
        workbenchConnectionId: 'connection-current',
        watchId,
        nodeGeneration: 'generation-current',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        expiresAt: Date.now() + 45_000
      };
      workspace.handleWatchEvent({
        type: 'watch.conversation.snapshot',
        ...identity,
        revision: 1,
        snapshotSequence: 1,
        payload: { ...snapshot, historyVersion: 'epoch:0' }
      });
      await initial;
      const emitRuntime = (sequence: number, kind: string, payload: unknown) =>
        workspace.handleWatchEvent({
          type: 'watch.conversation.event',
          ...identity,
          event: {
            sequence,
            category: 'conversation',
            payload: {
              conversationId: 'conversation-1',
              kind: 'runtime',
              runtimeEvent: {
                kind,
                executionId: 'run-1',
                turnId: 'turn-1',
                sequence,
                createdAt: sequence,
                payload
              }
            }
          }
        });
      emitRuntime(2, 'RUN', { status: 'RUNNING' });
      emitRuntime(3, 'DELTA', {
        itemId: 'assistant-1',
        text: mode === 'reset' ? 'discarded text' : 'new text'
      });
      if (mode === 'reset') {
        await vi.waitFor(() =>
          expect(workspace.turns.value[0]?.items[0]?.payload).toMatchObject({
            text: 'discarded text'
          })
        );
        workspace.handleWatchEvent({
          type: 'watch.conversation.snapshot',
          ...identity,
          revision: 1,
          snapshotSequence: 2,
          payload: { ...snapshot, historyVersion: 'epoch:1', snapshotSequence: 3, pruned: true }
        });
        expect(workspace.turns.value).toEqual([]);
        expect(workspace.historyPruned.value).toBe(true);
        emitRuntime(4, 'RUN', { status: 'RUNNING' });
        emitRuntime(5, 'DELTA', { itemId: 'assistant-1', text: 'new text' });
      }
      const rollback = workspace.rollback('turn-1', null);
      await Promise.resolve();
      expect(workspace.turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'new text' });
      rollbackResponse.resolve({
        ...snapshot,
        historyVersion: mode === 'reset' ? 'epoch:1' : 'epoch:0',
        snapshotSequence: mode === 'reset' ? 4 : 2
      });
      await rollback;
      expect(workspace.turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'new text' });
    }
  );
  it('Merge by Stable Turn, Item, File ID and do not infer files from message text', async () => {
    let watchId = '';
    const workspace = service(async (path, init) => {
      if (!path.endsWith('/watch')) return { items: [], nextCursor: null } as never;
      watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
      return {
        accepted: true,
        watchId,
        nodeGeneration: 'generation-current',
        expiresAt: Date.now() + 45_000
      } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    const identity = {
      workbenchConnectionId: 'connection-current',
      watchId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      expiresAt: Date.now() + 45_000
    };
    workspace.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      ...identity,
      revision: 1,
      snapshotSequence: 1,
      payload: snapshot
    });
    await initial;

    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 2,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'ITEM',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 1,
            createdAt: 2,
            payload: {
              item: {
                itemId: 'item-1',
                kind: 'assistant_message',
                status: 'IN_PROGRESS',
                payload: {
                  text: 'See /conversation/output/fake.txt',
                  format: 'markdown',
                  model: null
                }
              }
            }
          }
        }
      }
    });
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 3,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'ITEM',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 2,
            createdAt: 3,
            payload: {
              item: {
                itemId: 'item-1',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text: 'Done', format: 'markdown', model: null }
              }
            }
          }
        }
      }
    });

    expect(workspace.snapshot.value?.turns).toHaveLength(1);
    expect(workspace.snapshot.value?.turns[0]?.items).toEqual([
      expect.objectContaining({
        id: 'item-1',
        status: 'COMPLETED',
        startedAt: 2,
        payload: expect.objectContaining({ text: 'Done' })
      })
    ]);
    expect(workspace.snapshot.value?.files).toEqual([]);

    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 4,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'ITEM',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 1,
            createdAt: 4,
            payload: {
              item: {
                itemId: 'item-1',
                kind: 'assistant_message',
                status: 'IN_PROGRESS',
                payload: { text: 'Stale', format: 'markdown', model: null }
              }
            }
          }
        }
      }
    });
    expect(workspace.snapshot.value?.turns[0]?.items[0]).toMatchObject({
      id: 'item-1',
      status: 'COMPLETED',
      payload: { text: 'Done' }
    });

    const file = {
      id: 'file-1',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'result.txt',
      displayName: 'result.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      turnId: 'turn-1',
      itemId: 'item-1',
      createdAt: 4,
      updatedAt: 4
    } as const;
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 5,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'files',
          files: [file, { ...file, size: 7, updatedAt: 5 }],
          error: null
        }
      }
    });

    expect(workspace.snapshot.value?.files).toEqual([{ ...file, size: 7, updatedAt: 5 }]);
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 6,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'files',
          files: [{ ...file, size: 7, updatedAt: 5 }],
          error: {
            code: 'CONVERSATION_FILE_RECONCILE_FAILED',
            message: 'Hosted conversation file projection failed.'
          }
        }
      }
    });
    expect(workspace.snapshot.value?.error).toEqual({
      code: 'CONVERSATION_FILE_RECONCILE_FAILED',
      message: 'Hosted conversation file projection failed.'
    });

    const upgradeFailed = {
      ...conversation,
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      updatedAt: 7,
      lastActivityAt: 7
    } as const;
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 7,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'upgrade',
          upgrade: {
            status: 'FAILED',
            previousVersionId: 'version-1',
            targetVersionId: 'version-2',
            activeVersionId: 'version-1',
            conversation: upgradeFailed,
            error: {
              code: 'CONVERSATION_UPGRADE_FAILED',
              message: 'The conversation template upgrade failed.'
            }
          }
        }
      }
    });
    expect(workspace.snapshot.value?.error?.code).toBe('CONVERSATION_UPGRADE_FAILED');
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 8,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'files',
          files: [{ ...file, size: 7, updatedAt: 5 }],
          error: null
        }
      }
    });
    expect(workspace.snapshot.value?.error).toBeNull();

    const upgraded = {
      ...upgradeFailed,
      activeVersionId: 'version-2',
      status: 'ACTIVE',
      updatedAt: 9,
      lastActivityAt: 9
    } as const;
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 9,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'upgrade',
          upgrade: {
            status: 'SUCCEEDED',
            previousVersionId: 'version-1',
            targetVersionId: 'version-2',
            activeVersionId: 'version-2',
            conversation: upgraded,
            browser: { apiVersion: 1, nodeGeneration: 'upgraded', ice: false },
            error: null
          }
        }
      }
    });
    expect(workspace.snapshot.value?.error).toBeNull();
    expect(workspace.snapshot.value?.browser?.nodeGeneration).toBe('upgraded');

    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 10,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'RUN',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 10,
            createdAt: 7,
            payload: { status: 'SUCCEEDED' }
          }
        }
      }
    });
    expect(workspace.snapshot.value?.turns[0]).toMatchObject({
      status: 'SUCCEEDED',
      completedAt: 7
    });
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 9,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'RUN',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 9,
            createdAt: 8,
            payload: { status: 'RUNNING' }
          }
        }
      }
    });
    expect(workspace.snapshot.value?.turns[0]).toMatchObject({
      status: 'SUCCEEDED',
      completedAt: 7
    });
    workspace.handleWatchEvent({
      type: 'watch.conversation.event',
      ...identity,
      event: {
        sequence: 12,
        category: 'conversation',
        payload: {
          conversationId: 'conversation-1',
          kind: 'runtime',
          runtimeEvent: {
            kind: 'DELTA',
            executionId: 'run-1',
            turnId: 'turn-1',
            sequence: 3,
            createdAt: 9,
            payload: { itemId: 'item-1', text: ' late' }
          }
        }
      }
    });

    expect(workspace.snapshot.value?.turns[0]).toMatchObject({
      status: 'SUCCEEDED',
      completedAt: 7
    });
    expect(workspace.snapshot.value?.turns[0]?.items[0]).toMatchObject({
      id: 'item-1',
      status: 'COMPLETED',
      payload: { text: 'Done' }
    });
  });
  it('Message responses must not override concurrent real-time snapshots or roll back the final state of the same run', async () => {
    const response = deferred<unknown>();
    let watchId = '';
    const workspace = service(async (path, init) => {
      if (path.endsWith('/watch')) {
        watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
        return {
          accepted: true,
          watchId,
          nodeGeneration: 'generation-current',
          expiresAt: Date.now() + 45_000
        } as never;
      }
      return response.promise as never;
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    const identity = {
      workbenchConnectionId: 'connection-current',
      watchId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      expiresAt: Date.now() + 45_000
    };
    workspace.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      ...identity,
      revision: 1,
      snapshotSequence: 1,
      payload: snapshot
    });
    await initial;
    const operation = workspace.sendMessage({
      prompt: 'Continue.',
      attachmentIds: [],
      clientMessageId: 'message-race'
    });
    const terminalRun = {
      id: 'run-race',
      status: 'SUCCEEDED',
      startedAt: 2,
      completedAt: 3
    } as const;
    const preservedError = {
      code: 'CONVERSATION_FILE_RECONCILE_FAILED',
      message: 'Hosted conversation file projection failed.'
    } as const;
    workspace.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      ...identity,
      revision: 2,
      snapshotSequence: 2,
      payload: {
        ...snapshot,
        run: terminalRun,
        files: [
          {
            id: 'file-race',
            conversationId: 'conversation-1',
            category: 'OUTPUT',
            relativePath: 'race.txt',
            displayName: 'race.txt',
            mimeType: 'text/plain',
            size: 4,
            source: 'AGENT',
            createdAt: 3,
            updatedAt: 3
          }
        ],
        error: preservedError
      }
    });
    response.resolve({
      conversation: { ...conversation, updatedAt: 2, lastActivityAt: 2 },
      run: { id: 'run-race', status: 'RUNNING', startedAt: 2, completedAt: null }
    });

    await expect(operation).resolves.toEqual({
      id: 'run-race',
      status: 'RUNNING',
      startedAt: 2,
      completedAt: null
    });
    expect(workspace.snapshot.value).toMatchObject({
      run: terminalRun,
      files: [{ id: 'file-race' }],
      error: preservedError
    });
  });
  async function assertStreamingCompletion(completion: 'ITEM' | 'RUN') {
    const response = deferred<unknown>();
    let watchId = '';
    const workspace = service(async (path, init) => {
      if (path.endsWith('/watch')) {
        watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
        return {
          accepted: true,
          watchId,
          nodeGeneration: 'generation-current',
          expiresAt: Date.now() + 45_000
        } as never;
      }
      if (path.endsWith('/messages')) return response.promise as never;
      throw new Error('UNEXPECTED_REQUEST');
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    const identity = {
      workbenchConnectionId: 'connection-current',
      watchId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      expiresAt: Date.now() + 45_000
    };
    workspace.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      ...identity,
      revision: 1,
      snapshotSequence: 1,
      payload: snapshot
    });
    await initial;

    const operation = workspace.sendMessage({
      prompt: 'Stream this answer.',
      attachmentIds: [],
      clientMessageId: 'message-stream'
    });

    expect(workspace.messageSubmitting.value).toBe(true);
    expect(workspace.turns.value).toEqual([]);
    expect(workspace.snapshot.value?.run).toBeNull();

    const runtimeEvent = (
      sourceSequence: number,
      runtime: {
        readonly kind: 'RUN' | 'ITEM' | 'DELTA';
        readonly sequence: number;
        readonly payload: unknown;
      }
    ) =>
      workspace.handleWatchEvent({
        type: 'watch.conversation.event',
        ...identity,
        event: {
          sequence: sourceSequence,
          category: 'conversation',
          payload: {
            conversationId: 'conversation-1',
            kind: 'runtime',
            runtimeEvent: {
              ...runtime,
              executionId: 'run-stream',
              turnId: 'turn-stream',
              createdAt: sourceSequence
            }
          }
        }
      });

    runtimeEvent(2, {
      kind: 'RUN',
      sequence: 1,
      payload: { status: 'RUNNING' }
    });
    runtimeEvent(3, {
      kind: 'ITEM',
      sequence: 1,
      payload: {
        item: {
          itemId: 'turn-stream:user',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: {
            clientMessageId: 'message-stream',
            text: 'Stream this answer.',
            contexts: [],
            delivery: 'ACCEPTED'
          }
        }
      }
    });

    expect(workspace.turns.value).toHaveLength(1);
    expect(workspace.turns.value[0]).toMatchObject({
      id: 'turn-stream',
      runId: 'run-stream',
      items: [
        {
          id: 'turn-stream:user',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: expect.objectContaining({
            clientMessageId: 'message-stream',
            delivery: 'ACCEPTED'
          })
        }
      ]
    });

    runtimeEvent(4, {
      kind: 'DELTA',
      sequence: 2,
      payload: { itemId: 'message:assistant-1', text: 'Partial ' }
    });
    runtimeEvent(5, {
      kind: 'DELTA',
      sequence: 3,
      payload: { itemId: 'message:assistant-1', text: 'answer' }
    });
    await vi.waitFor(() =>
      expect(workspace.turns.value[0]?.items[1]).toMatchObject({
        id: 'message:assistant-1',
        status: 'IN_PROGRESS',
        payload: { text: 'Partial answer' }
      })
    );
    expect(workspace.snapshot.value?.turns).toBe(workspace.turns.value);

    runtimeEvent(6, {
      kind: 'DELTA',
      sequence: 4,
      payload: { itemId: 'message:assistant-1', text: '.' }
    });
    runtimeEvent(7, {
      kind: completion,
      sequence: 5,
      payload:
        completion === 'RUN'
          ? { status: 'SUCCEEDED' }
          : {
              item: {
                itemId: 'message:assistant-1',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text: 'Partial answer.', format: 'markdown', model: null }
              }
            }
    });
    expect(workspace.turns.value[0]?.items[1]).toMatchObject({
      id: 'message:assistant-1',
      status: 'COMPLETED',
      payload: { text: 'Partial answer.' }
    });
    if (completion === 'RUN')
      expect(workspace.turns.value[0]).toMatchObject({ status: 'SUCCEEDED', completedAt: 7 });
    expect(workspace.messageSubmitting.value).toBe(true);

    response.resolve({
      conversation: { ...conversation, updatedAt: 2, lastActivityAt: 2 },
      run: {
        id: 'run-stream',
        status: 'RUNNING',
        startedAt: 2,
        completedAt: null
      }
    });
    await operation;

    expect(
      workspace.turns.value.flatMap((turn) =>
        turn.items.filter(
          (item) =>
            item.kind === 'user_message' &&
            (item.payload as { clientMessageId?: string }).clientMessageId === 'message-stream'
        )
      )
    ).toHaveLength(1);
    expect(
      (
        workspace.turns.value[0]?.items.find((item) => item.kind === 'assistant_message')
          ?.payload as { text?: string }
      ).text
    ).toBe('Partial answer.');
  }
  it.each(['ITEM', 'RUN'] as const)(
    'projects authoritative user items and %s streaming completion while the message POST is pending',
    assertStreamingCompletion
  );
  it.each([null, 'different-run'])(
    'reconciles a runtime status with the exact persisted Turn only if its Run is compatible (%s)',
    async (runId) => {
      const { workspace, frame, requests } = recoveryHarness();
      workspace.selectConversation('node-1', 'conversation-1');
      const ready = workspace.beginSelectedConversationWatch();
      const identity = frame(requests[0]!.watchId);
      const persisted = {
        ...conversationTurn('turn-stream', 1, 'Persisted user message'),
        runId,
        status: 'INTERRUPTED',
        completedAt: null
      };
      workspace.handleWatchEvent({
        ...identity,
        payload: { ...snapshot, turns: [persisted], historyNextCursor: 'older' }
      });
      await ready;

      workspace.handleWatchEvent({
        ...identity,
        type: 'watch.conversation.event',
        event: {
          sequence: 2,
          category: 'conversation',
          payload: {
            conversationId: 'conversation-1',
            kind: 'runtime',
            runtimeEvent: {
              kind: 'RUN',
              sequence: 1,
              executionId: 'run-stream',
              turnId: persisted.id,
              createdAt: 3,
              payload: { status: 'SUCCEEDED' }
            }
          }
        }
      });

      expect(workspace.turns.value).toMatchObject([
        {
          id: persisted.id,
          runId: runId ?? 'run-stream',
          status: runId === null ? 'SUCCEEDED' : 'INTERRUPTED',
          completedAt: runId === null ? 3 : null,
          items: [{ payload: { text: 'Persisted user message' } }]
        }
      ]);
      expect(workspace.snapshot.value?.historyNextCursor).toBe('older');
      workspace.stopSelectedConversationWatch();
    }
  );
  it('reconciles hosted queue changes without restoring stale items or leaking them to another chat', async () => {
    const { workspace, begin, frame } = recoveryHarness();
    await begin();
    const queue = {
      version: 3,
      paused: true,
      items: [{ queueItemId: 'item', content: 'Waiting' }]
    };
    const event = (sequence: number, value: unknown) =>
      workspace.handleWatchEvent({
        ...frame(),
        type: 'watch.conversation.event',
        event: {
          sequence,
          category: 'conversation',
          payload: { kind: 'queue', conversationId: 'conversation-1', queue: value }
        }
      });
    event(2, queue);
    event(3, { ...queue, version: 2, items: [] });
    expect(workspace.snapshot.value?.queue).toEqual(queue);
    workspace.selectConversation('node-1', 'other');
    expect(workspace.snapshot.value?.queue).toBeUndefined();
    workspace.clear();
  });
  it('acknowledges a queued message without synthesizing a Run or Turn', async () => {
    const workspace = service(
      vi.fn().mockResolvedValue({ conversation: snapshot.conversation, queueItemId: 'item-1' })
    );
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    const previous = workspace.snapshot.value?.run;
    await expect(
      workspace.sendMessage({ prompt: 'Next', attachmentIds: [], clientMessageId: 'queued' })
    ).resolves.toEqual({ queueItemId: 'item-1' });
    expect(workspace.snapshot.value?.run).toBe(previous);
    expect(workspace.turns.value).toEqual([]);
  });
  it.each(['SEND', 'REPLACE_CURRENT'] as const)(
    'maps %s to the Hosted wire contract and leaves history untouched on failure',
    async (deliveryIntent) => {
      const request = vi.fn(async (_path: string, _init?: RequestInit) => {
        throw new Error('NETWORK_FAILED');
      });
      const workspace = service(request);
      workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
      vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);

      await expect(
        workspace.sendMessage({
          prompt: 'Retry me.',
          attachmentIds: [],
          clientMessageId: 'message-failed',
          deliveryIntent
        })
      ).rejects.toThrow('NETWORK_FAILED');

      const [, init] = request.mock.calls[0]!;
      const body = JSON.parse(String(init?.body));
      if (deliveryIntent === 'SEND') expect(body).not.toHaveProperty('deliveryIntent');
      else expect(body).toHaveProperty('deliveryIntent', 'REPLACE_CURRENT');
      expect(workspace.turns.value).toEqual([]);
    }
  );
  it('releases the previous account submission without letting its settlement release a new one', async () => {
    const old = deferred<unknown>();
    const current = deferred<unknown>();
    const request = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const workspace = service(request as ConversationRequest);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    const previous = workspace.sendMessage({
      prompt: 'Old',
      attachmentIds: [],
      clientMessageId: 'old'
    });
    const previousResult = expect(previous).rejects.toThrow('OLD_ACCOUNT');
    workspace.clear();
    expect(workspace.messageSubmitting.value).toBe(false);
    expect(workspace.messageSubmissionContext.value).toBeUndefined();
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const next = workspace.sendMessage({
      prompt: 'New',
      attachmentIds: [],
      clientMessageId: 'new'
    });
    const nextResult = expect(next).rejects.toThrow('NEW_ACCOUNT');
    old.reject(new Error('OLD_ACCOUNT'));
    await previousResult;
    expect(workspace.messageSubmitting.value).toBe(true);
    current.reject(new Error('NEW_ACCOUNT'));
    await nextResult;
    expect(workspace.messageSubmitting.value).toBe(false);
  });
  it.each(['accepted', 'failed', 'switched', 'expired', 'changed'])(
    'holds submission across edit and execute (%s)',
    async (outcome) => {
      const response = deferred<unknown>();
      const actions: string[] = [];
      const workspace = service(async (_path, init) => {
        actions.push(JSON.parse(String(init?.body)).action);
        return (actions.length === 1 ? response.promise : { accepted: true }) as never;
      });
      workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
      vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
      if (outcome === 'expired') vi.useFakeTimers();
      const operation = workspace.changeQueue(
        { action: 'execute', queueItemId: 'q' },
        { content: 'fixed', saved: () => outcome !== 'changed' }
      );
      expect(actions).toEqual(['edit']);
      expect(workspace.messageSubmitting.value).toBe(true);
      await expect(
        workspace.sendMessage({ prompt: 'new', attachmentIds: [], clientMessageId: 'other' })
      ).rejects.toThrow('CONVERSATION_MESSAGE_SUBMISSION_ACTIVE');
      if (outcome === 'expired') {
        try {
          vi.advanceTimersByTime(8100);
        } finally {
          vi.useRealTimers();
        }
      }
      if (outcome === 'switched') workspace.selectConversation('node-1', 'other');
      response.resolve({ accepted: outcome !== 'failed' });
      if (outcome === 'failed') await expect(operation).rejects.toThrow();
      else await operation;
      expect(actions).toEqual(outcome === 'accepted' ? ['edit', 'execute'] : ['edit']);
      expect(workspace.messageSubmitting.value).toBe(false);
      workspace.clear();
    }
  );
  it('settles the Hosted submission from HTTP without projecting its Run or user message', async () => {
    const response = deferred<unknown>();
    const workspace = service(async () => response.promise as never);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);

    const operation = workspace.sendMessage({
      prompt: 'Continue.',
      attachmentIds: [],
      clientMessageId: 'message-submission'
    });

    expect(workspace.messageSubmitting.value).toBe(true);
    expect(workspace.messageSubmissionContext.value).toBe('node-1\u0000conversation-1');
    response.resolve({
      conversation: {
        ...conversation,
        title: 'Continue.',
        updatedAt: 2,
        lastActivityAt: 2,
        activity: { status: 'RUNNING', updatedAt: 2, version: 1 }
      },
      run: {
        id: 'run-submission',
        status: 'RUNNING',
        startedAt: 2,
        completedAt: null
      }
    });
    await operation;

    expect(workspace.messageSubmitting.value).toBe(false);
    expect(workspace.messageSubmissionContext.value).toBeUndefined();
    expect(workspace.snapshot.value?.run).toBeNull();
    expect(workspace.turns.value).toEqual([]);
    expect(workspace.snapshot.value?.conversation.title).toBe('Continue.');
    expect(workspace.snapshot.value?.conversation.activity).toEqual(conversation.activity);
    expect(workspace.findConversation(conversation.nodeId, conversation.id)?.activity).toEqual(
      conversation.activity
    );
  });
});
