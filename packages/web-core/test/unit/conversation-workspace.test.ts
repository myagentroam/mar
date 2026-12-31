import {
  conversation,
  directoryItem,
  snapshot,
  deferred,
  service,
  recoveryHarness
} from './support/conversation-workspace-fixture.js';
import { unusedConversationFileDownloads } from '../support/conversation-file-downloads.js';
import { describe, expect, it, vi } from 'vitest';
import { ref, watch } from 'vue';
import { ApiError } from '../../src/util/api-error.js';
import { createConversationFilePreviewService } from '../../src/service/conversation-file-preview-service.js';
import { conversationFileUrl } from '../../src/util/conversation-file-reference.js';
import { createConversationWatchService } from '../../src/service/conversation-watch-service.js';
import {
  createConversationWorkspaceService,
  type ConversationRequest
} from '../../src/service/conversation-workspace-service.js';
import { conversationPreviewUrl } from '../../src/service/conversation-file-window.js';
import { previewTarget } from '../../src/service/preview-link.js';

it.each(['markdown', 'html'] as const)(
  'uses the persistent conversation site only for rendered %s files',
  (kind) => {
    const relativePath = 'reports/a #1.' + (kind === 'markdown' ? 'md' : 'html');
    const file = {
      id: 'listed',
      conversationId: 'chat',
      category: 'FILE',
      relativePath,
      displayName: 'report',
      mimeType: 'text/plain',
      size: 10,
      createdAt: 1,
      updatedAt: 1
    } as const;
    const url = (input: Parameters<typeof conversationPreviewUrl>[1], render?: typeof kind) =>
      new URL(conversationPreviewUrl('node', input, {}, render), 'https://example.test');
    expect(url(file).searchParams.get('fileId')).toBe(file.id);
    const linked = { ...file, logicalPath: 'files/' + relativePath, sitePath: relativePath };
    for (const source of [file, linked]) {
      expect(previewTarget(url(source, kind))).toMatchObject({
        base: '/api/nodes/node/conversations/chat',
        path: relativePath,
        html: kind === 'html'
      });
    }
    expect(
      previewTarget(url({ ...file, logicalPath: '/tmp/' + relativePath }, kind))
    ).toBeUndefined();
    expect(previewTarget(url({ ...file, category: 'ATTACHMENT' }, kind))).toBeUndefined();
  }
);

const scope = { kind: 'ungrouped' } as const;
it('isolates title search pagination and discards late pages after replacing the query', async () => {
  let finish!: (page: unknown) => void;
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [directoryItem], nextCursor: 'normal' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    )
    .mockResolvedValueOnce({
      items: [{ ...directoryItem, id: 'old', title: 'Archive', projectId: 'p' }],
      projects: [{ id: 'p', name: 'Archived', createdAt: 1, pinnedAt: null }],
      nextCursor: 'more'
    })
    .mockResolvedValueOnce({ items: [], projects: [], nextCursor: null });
  const workspace = service(request as ConversationRequest);
  await workspace.loadDirectoryPage(scope);
  const first = workspace.searchDirectory('old');
  await workspace.searchDirectory('Archive');
  finish({ items: [{ ...directoryItem, id: 'late' }], projects: [], nextCursor: null });
  await first;
  expect(workspace.searchItems.value.map((item) => item.id)).toEqual(['old']);
  expect(workspace.findProject('p')?.name).toBe('Archived');
  expect(workspace.projects.value).toHaveLength(0);
  await workspace.loadMoreDirectory(workspace.searchRange.value!.scope);
  expect(request.mock.calls[3]?.[0]).toContain('query=Archive');
  expect(request.mock.calls[3]?.[0]).toContain('cursor=more');
  await workspace.searchDirectory('');
  expect(workspace.searchItems.value).toEqual([]);
  expect(workspace.getRange(scope).nextCursor).toBe('normal');
  expect(workspace.directoryItems(scope)).toEqual([directoryItem]);
});
it('Retains the ready hosted directory and its cursor when refresh fails', async () => {
  const failure = new Error('Directory temporarily unavailable');
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [directoryItem], nextCursor: 'retained-cursor' })
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce({ items: [], nextCursor: null });
  const workspace = service(request as ConversationRequest);
  await workspace.loadDirectoryPage(scope);
  await expect(workspace.loadDirectoryPage(scope)).rejects.toBe(failure);
  expect(workspace.getRange(scope).loaded).toBe(true);
  expect(workspace.directoryItems(scope)).toHaveLength(1);
  expect(workspace.getRange(scope).nextCursor !== null).toBe(true);
  await workspace.loadMoreDirectory(scope);
  expect(request.mock.calls[2]?.[0]).toContain('cursor=retained-cursor');
  expect(workspace.getRange(scope).nextCursor !== null).toBe(false);
});
it('Discards the previous account directory cursor even if the next first page fails', async () => {
  const failure = new Error('Next account directory unavailable');
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [directoryItem], nextCursor: 'previous-account-cursor' })
    .mockRejectedValueOnce(failure);
  const workspace = service(request as ConversationRequest);
  await workspace.loadDirectoryPage(scope);
  expect(workspace.getRange(scope).nextCursor !== null).toBe(true);
  workspace.clear();
  expect(workspace.getRange(scope).nextCursor !== null).toBe(false);
  expect(workspace.directoryItems(scope)).toEqual([]);
  await expect(workspace.loadDirectoryPage(scope)).rejects.toBe(failure);
  await workspace.loadMoreDirectory(scope);
  expect(request).toHaveBeenCalledTimes(2);
  expect(workspace.getRange(scope).loaded).toBe(false);
  expect(workspace.getRange(scope).nextCursor !== null).toBe(false);
});

describe('Web Conversation Workspace Service', () => {
  it('keeps newer hosted metadata when Watch snapshots and buffered events arrive out of order', async () => {
    const h = recoveryHarness();
    await h.begin();
    const frame = h.frame();
    const renamed = {
      ...conversation,
      title: 'Manual report',
      titleSource: 'CUSTOM',
      updatedAt: 4
    };
    const older = { ...conversation, title: 'Generated report', titleSource: 'AUTO', updatedAt: 3 };
    const emitConversation = (summary: typeof renamed, sequence: number) =>
      h.workspace.handleWatchEvent({
        ...frame,
        type: 'watch.conversation.event',
        event: {
          category: 'conversation',
          sequence,
          payload: { kind: 'conversation', conversationId: conversation.id, conversation: summary }
        }
      });

    expect(emitConversation(renamed, 1)).toBe(true);
    expect(
      h.workspace.handleWatchEvent({
        ...frame,
        snapshotSequence: 2,
        payload: { ...snapshot, conversation: older }
      })
    ).toBe(true);
    expect(h.workspace.snapshot.value?.run).toBeNull();
    expect(h.workspace.snapshot.value?.conversation.title).toBe(renamed.title);

    const finalTitle = { ...renamed, title: 'Latest report', updatedAt: 5 };
    expect(
      h.workspace.handleWatchEvent({
        ...frame,
        snapshotSequence: 3,
        payload: { ...snapshot, conversation: finalTitle }
      })
    ).toBe(true);
    expect(emitConversation(older, 2)).toBe(true);
    expect(h.workspace.snapshot.value?.conversation.title).toBe(finalTitle.title);
    expect(h.workspace.findConversation(conversation.nodeId, conversation.id)?.title).toBe(
      finalTitle.title
    );
    h.workspace.stopSelectedConversationWatch();
  });
  it('retains the request timeout instead of a transport AbortError in inline diagnostics', async () => {
    vi.useFakeTimers();
    const workspace = createConversationWorkspaceService({
      downloads: unusedConversationFileDownloads,
      sendUploadBody: async () => {
        throw new Error('Unexpected Hosted upload');
      },
      request: (_path, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            { once: true }
          );
        }),
      workbenchConnectionId: () => 'connection-current',
      heartbeatMs: 100,
      requestTimeoutMs: 10,
      confirmationTimeoutMs: 100
    });
    workspace.selectConversation('node-1', 'conversation-1');
    try {
      const rejected = expect(workspace.beginSelectedConversationWatch()).rejects.toMatchObject({
        code: 'WATCH_REQUEST_TIMEOUT'
      });
      await vi.advanceTimersByTimeAsync(20);
      await rejected;
      expect(workspace.watchFailureCode.value).toBe('WATCH_REQUEST_TIMEOUT');
      expect(workspace.watchFailure.value).toBeInstanceOf(ApiError);
      expect(workspace.watchLoading.value).toBe(false);
    } finally {
      workspace.stopSelectedConversationWatch();
      vi.useRealTimers();
    }
  });
  it('retains initial Watch failure diagnostics for explicit retry without automatic requests', async () => {
    vi.useFakeTimers();
    const failure = new ApiError(
      'NODE_OFFLINE',
      'Node is offline.',
      {},
      'Reconnect the Node.',
      'history-request'
    );
    const request = vi.fn().mockRejectedValue(failure);
    const workspace = service(request);
    workspace.selectConversation('node-1', 'conversation-1');
    try {
      const opening = workspace.beginSelectedConversationWatch();
      expect(workspace.watchLoading.value).toBe(true);
      await expect(opening).rejects.toBe(failure);
      expect(workspace.watchLoading.value).toBe(false);
      expect(workspace.watchFailure.value).toBe(failure);
      expect(workspace.watchFailureCode.value).toBe('NODE_OFFLINE');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      workspace.stopSelectedConversationWatch();
      vi.useRealTimers();
    }
  });
  it('starts a fresh Hosted Watch when a new connection arrives during initial loading', async () => {
    const requests: RequestInit[] = [];
    const installSnapshot = vi.fn();
    let connection = 'connection-before-gap';
    const owner = createConversationWatchService({
      request: <T>(_path: string, init?: RequestInit) => {
        if (init?.method !== 'POST') return Promise.resolve(undefined as T);
        requests.push(init);
        if (requests.length === 1)
          return new Promise<T>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true
            });
          });
        const { watchId } = JSON.parse(String(init.body));
        return Promise.resolve({
          accepted: true,
          watchId,
          nodeGeneration: 'generation',
          expiresAt: 10
        } as T);
      },
      selectedNodeId: ref('node-1'),
      selectedConversationId: ref('conversation-1'),
      workbenchConnectionId: () => connection,
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      installSnapshot,
      applyConversationPayload: vi.fn()
    });
    try {
      const initial = owner.beginSelectedConversationWatch();
      const oldWatchId = owner.selectedWatchId();
      owner.pauseSelectedConversationWatch();
      expect(requests[0]?.signal?.aborted).toBe(true);
      connection = 'connection-after-gap';
      const recovered = owner.beginSelectedConversationWatch();
      const watchId = owner.selectedWatchId();
      expect(watchId).not.toBe(oldWatchId);
      expect(JSON.parse(String(requests[1]?.body))).toMatchObject({
        mode: 'initial',
        workbenchConnectionId: connection,
        watchId
      });
      expect(
        owner.handleWatchEvent({
          type: 'watch.conversation.snapshot',
          workbenchConnectionId: connection,
          watchId,
          nodeGeneration: 'generation',
          nodeId: 'node-1',
          conversationId: 'conversation-1',
          snapshotSequence: 1,
          payload: snapshot
        })
      ).toBe(true);
      await Promise.all([initial, recovered]);
      expect(owner.watchReady.value).toBe(true);
      expect(installSnapshot).toHaveBeenCalledOnce();
    } finally {
      owner.stopSelectedConversationWatch();
    }
  });
  it('does not let a late old Watch response cancel the new initial waiter', async () => {
    const requests = new Map<string, ReturnType<typeof deferred<unknown>>>();
    const node = ref<string | undefined>('node-1');
    const selected = ref<string | undefined>('conversation-1');
    const owner = createConversationWatchService({
      request: async (_path, init) => {
        if (init?.method === 'DELETE') return undefined as never;
        const { watchId } = JSON.parse(String(init?.body)) as { watchId: string };
        const response = deferred<unknown>();
        requests.set(watchId, response);
        return response.promise as never;
      },
      selectedNodeId: node,
      selectedConversationId: selected,
      workbenchConnectionId: () => 'connection-current',
      heartbeatMs: 60_000,
      requestTimeoutMs: 1_000,
      confirmationTimeoutMs: 60_000,
      installSnapshot: () => {},
      applyConversationPayload: () => {}
    });
    const first = owner.beginSelectedConversationWatch().catch(() => {});
    const oldId = owner.selectedWatchId()!;
    owner.stopSelectedConversationWatch();
    selected.value = 'conversation-2';
    const second = owner.beginSelectedConversationWatch();
    const newId = owner.selectedWatchId()!;
    const accept = (id: string) =>
      requests.get(id)!.resolve({
        accepted: true,
        watchId: id,
        nodeGeneration: 'generation-current',
        expiresAt: Date.now() + 45_000
      });
    accept(newId);
    await new Promise((resolve) => setImmediate(resolve));
    accept(oldId);
    await new Promise((resolve) => setImmediate(resolve));
    owner.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      workbenchConnectionId: 'connection-current',
      watchId: newId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-2',
      snapshotSequence: 1,
      payload: { ...snapshot, conversation: { ...conversation, id: 'conversation-2' } }
    });
    await expect(second).resolves.toBeUndefined();
    expect(owner.watchReady.value).toBe(true);
    owner.stopSelectedConversationWatch();
    await first;
  });
  it('does not publish old Watch readiness after snapshot installation synchronously changes selection', async () => {
    const node = ref<string | undefined>('node-1');
    const selected = ref<string | undefined>('conversation-1');
    let second: Promise<void> | undefined;
    const owner = createConversationWatchService({
      request: async (_path, init) => {
        if (init?.method === 'DELETE') return undefined as never;
        const { watchId } = JSON.parse(String(init?.body)) as { watchId: string };
        return {
          accepted: true,
          watchId,
          nodeGeneration: 'generation-current',
          expiresAt: Date.now() + 45_000
        } as never;
      },
      selectedNodeId: node,
      selectedConversationId: selected,
      workbenchConnectionId: () => 'connection-current',
      heartbeatMs: 60_000,
      requestTimeoutMs: 1_000,
      confirmationTimeoutMs: 60_000,
      installSnapshot: () => {
        owner.stopSelectedConversationWatch();
        selected.value = 'conversation-2';
        second = owner.beginSelectedConversationWatch();
      },
      applyConversationPayload: () => {}
    });
    const first = owner.beginSelectedConversationWatch().catch(() => {});
    const oldId = owner.selectedWatchId()!;
    owner.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      workbenchConnectionId: 'connection-current',
      watchId: oldId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      snapshotSequence: 1,
      payload: snapshot
    });
    expect(owner.selectedWatchId()).not.toBe(oldId);
    expect(owner.watchReady.value).toBe(false);
    let secondSettled = false;
    void second!.finally(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);
    owner.stopSelectedConversationWatch();
    await second;
    await first;
  });
  it('never pairs a newly selected hosted identity with the previous conversation snapshot', () => {
    const workspace = service(async () => undefined as never);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const mismatches: string[] = [];
    const stop = watch(
      [workspace.selectedConversationId, workspace.snapshot],
      ([selected, current]) => {
        if (selected !== undefined && current !== undefined && selected !== current.conversation.id)
          mismatches.push(`${selected}:${current.conversation.id}`);
      },
      { flush: 'sync' }
    );
    try {
      workspace.selectConversation('node-1', 'conversation-2');
      expect(mismatches).toEqual([]);
    } finally {
      stop();
    }
  });
  it('keeps parked windows until tab release without restoring Watch authority or losing independent drafts', () => {
    const workspace = service(async () => undefined as never);
    const open = (id: string) =>
      workspace.selectConversation('node-1', id, {
        ...snapshot,
        conversation: { ...snapshot.conversation, id }
      } as never);
    for (let i = 1; i <= 8; i++) open(String(i));
    workspace.composerDraft.forConversation('node-1', '2').text.value = 'second';
    workspace.selectConversation('node-1', '1');
    expect(workspace.snapshot.value?.conversation.id).toBe('1');
    expect(workspace.watchReady.value).toBe(false);
    open('9');
    workspace.clearSelectedConversation();
    workspace.selectConversation('node-1', '1');
    expect(workspace.snapshot.value?.conversation.id).toBe('1');
    expect(workspace.composerDraft.forConversation('node-1', '1').text.value).toBe('');
    workspace.selectConversation('node-1', '2');
    expect(workspace.snapshot.value?.conversation.id).toBe('2');
    workspace.clearSelectedConversation();
    workspace.releaseWindow('node-1', '2');
    expect(workspace.composerDraft.forConversation('node-1', '2').text.value).toBe('second');
    workspace.selectConversation('node-1', '2');
    expect(workspace.snapshot.value).toBeUndefined();
    workspace.clear();
    workspace.selectConversation('node-1', '1');
    expect(workspace.snapshot.value).toBeUndefined();
  });
  it('installs the supplied hosted snapshot before publishing its new identity', () => {
    const workspace = service(async () => undefined as never);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const observations: Array<string | undefined> = [];
    const stop = watch(
      workspace.selectedConversationId,
      (id) => {
        if (id === 'conversation-2') observations.push(workspace.snapshot.value?.conversation.id);
      },
      { flush: 'sync' }
    );
    try {
      workspace.selectConversation('node-1', 'conversation-2', {
        ...snapshot,
        conversation: { ...conversation, id: 'conversation-2' }
      } as never);
      expect(observations).toEqual(['conversation-2']);
    } finally {
      stop();
    }
  });
  it('exposes a read-only hosted conversation window', () => {
    const workspace = service(async () => undefined as never);
    // Keep these ownership checks type-only; executing them would mutate the fixture.
    const assertReadonly = () => {
      // @ts-expect-error Hosted consumers cannot replace the projection window.
      workspace.turns.value = [];
      // @ts-expect-error Hosted consumers cannot mutate the projected turn list.
      workspace.turns.value.push(workspace.turns.value[0]!);
      // @ts-expect-error Hosted consumers cannot replace the projection cursor.
      workspace.historyNextCursor.value = null;
    };
    expect(assertReadonly).toBeTypeOf('function');
    expect(workspace.turns.value).toEqual([]);
  });
  it.each([
    new ApiError('SESSION_WATCH_NOT_FOUND', 'The observation lease no longer exists.'),
    new ApiError('WATCH_REQUEST_TIMEOUT', 'The watch request timed out.'),
    new TypeError('Failed to fetch'),
    new DOMException('The request was aborted.', 'AbortError')
  ])(
    'Automatic solo rebuild initial after renewal failure and exit the run state with an authoritative snapshot: %s',
    async (error) => {
      vi.useFakeTimers();
      const h = recoveryHarness();
      try {
        await h.begin();
        const oldWatchId = h.requests[0]!.watchId;
        h.failRenew(error);
        await vi.advanceTimersByTimeAsync(100);
        expect(h.workspace.watchFailureCode.value).toBeDefined();
        expect(h.workspace.watchLoading.value).toBe(true);
        expect(h.workspace.watchFailure.value).toBe(error);
        expect(h.workspace.snapshot.value?.run?.status).toBe('RUNNING');
        await vi.advanceTimersByTimeAsync(100);
        expect(h.requests.map((request) => request.mode)).toEqual(['initial', 'renew', 'initial']);
        expect(h.requests[2]!.watchId).not.toBe(oldWatchId);
        expect(h.workspace.watchFailureCode.value).toBeDefined();
        expect(h.workspace.handleWatchEvent(h.frame(oldWatchId))).toBe(false);
        const completed = h.frame();
        expect(
          h.workspace.handleWatchEvent({
            ...completed,
            payload: {
              ...completed.payload,
              turns: [
                {
                  id: 'turn-1',
                  sessionId: 'session-1',
                  runId: 'run-1',
                  userItemId: null,
                  status: 'SUCCEEDED',
                  model: 'model-1',
                  effort: null,
                  access: 'full-access',
                  startedAt: 2,
                  completedAt: 3,
                  items: [
                    {
                      id: 'answer-1',
                      sessionId: 'session-1',
                      turnId: 'turn-1',
                      runId: 'run-1',
                      parentItemId: null,
                      kind: 'assistant_message',
                      status: 'COMPLETED',
                      startedAt: 2,
                      completedAt: 3,
                      sourceSequence: 2,
                      revision: 1,
                      payload: {
                        text: 'Completed while disconnected.',
                        format: 'markdown',
                        model: null
                      }
                    }
                  ]
                }
              ]
            }
          })
        ).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.workspace.snapshot.value?.run).toBeNull();
        expect(h.workspace.watchFailureCode.value).toBeUndefined();
        expect(h.workspace.watchLoading.value).toBe(false);
        expect(h.workspace.watchFailure.value).toBeUndefined();
        expect(h.workspace.turns.value[0]?.items[0]?.payload).toMatchObject({
          text: 'Completed while disconnected.'
        });
        h.failRenew(undefined);
        await vi.advanceTimersByTimeAsync(300);
        expect(h.requests.slice(3).every((request) => request.mode === 'renew')).toBe(true);
        expect(h.expired).not.toHaveBeenCalled();
      } finally {
        h.workspace.stopSelectedConversationWatch();
        vi.useRealTimers();
      }
    }
  );
  it('stops automatic initial-watch recovery after the consecutive-failure limit and retains inline failure', async () => {
    vi.useFakeTimers();
    const h = recoveryHarness();
    try {
      await h.begin();
      h.failRenew(new ApiError('SESSION_WATCH_NOT_FOUND', 'The lease is missing.'));
      h.failRecovery(new TypeError('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.requests.map((request) => request.mode)).toEqual([
        'initial',
        'renew',
        'initial',
        'initial',
        'initial'
      ]);
      expect(h.workspace.snapshot.value?.run?.status).toBe('RUNNING');
      expect(h.workspace.watchFailureCode.value).toBeDefined();
      expect(h.workspace.watchLoading.value).toBe(false);
      expect(h.workspace.watchFailure.value).toBeInstanceOf(TypeError);
      expect(h.expired).toHaveBeenCalledOnce();
    } finally {
      h.workspace.stopSelectedConversationWatch();
      vi.useRealTimers();
    }
  });
  it.each(['renew', 'recovery'] as const)(
    'Authorization failed Do not automatically restore and keep read-only content: %s',
    async (phase) => {
      vi.useFakeTimers();
      const h = recoveryHarness();
      try {
        await h.begin();
        const denied = new ApiError('CONVERSATION_TEMPLATE_NOT_AUTHORIZED', 'Access denied.');
        h.failRenew(phase === 'renew' ? denied : new TypeError('Failed to fetch'));
        h.failRecovery(denied);
        await vi.advanceTimersByTimeAsync(2000);
        expect(h.requests.map((request) => request.mode)).toEqual(
          phase === 'renew' ? ['initial', 'renew'] : ['initial', 'renew', 'initial']
        );
        expect(h.workspace.watchFailureCode.value).toBe('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
        expect(h.workspace.snapshot.value?.run?.status).toBe('RUNNING');
        expect(h.workspace.handleWatchEvent(h.frame())).toBe(false);
        expect(h.workspace.watchFailureCode.value).toBe('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
      } finally {
        h.workspace.stopSelectedConversationWatch();
        vi.useRealTimers();
      }
    }
  );
  it.each(['pause', 'stop', 'switch'] as const)(
    'Lifecycle Change Cancel Pending Recovery: %s',
    async (action) => {
      vi.useFakeTimers();
      const h = recoveryHarness();
      try {
        await h.begin();
        h.failRenew(new TypeError('Failed to fetch'));
        await vi.advanceTimersByTimeAsync(100);
        if (action === 'pause') h.workspace.pauseSelectedConversationWatch();
        else if (action === 'stop') h.workspace.stopSelectedConversationWatch();
        else h.workspace.selectConversation('node-1', 'conversation-2');
        await vi.advanceTimersByTimeAsync(1000);
        expect(h.requests.map((request) => request.mode)).toEqual(['initial', 'renew']);
      } finally {
        h.workspace.stopSelectedConversationWatch();
        vi.useRealTimers();
      }
    }
  );
  it('retries initial-watch recovery after an HTTP acknowledgment without a snapshot and does not restore writability prematurely', async () => {
    vi.useFakeTimers();
    const h = recoveryHarness();
    try {
      await h.begin();
      h.failRenew(new TypeError('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.requests.map((request) => request.mode)).toEqual([
        'initial',
        'renew',
        'initial',
        'initial',
        'initial'
      ]);
      expect(h.workspace.watchFailureCode.value).toBeDefined();
      expect(h.expired).toHaveBeenCalledOnce();
    } finally {
      h.workspace.stopSelectedConversationWatch();
      vi.useRealTimers();
    }
  });
  it('Restore initial Stop retrying after receiving illegal snapshot, late snapshot cannot be unread-only', async () => {
    vi.useFakeTimers();
    const h = recoveryHarness();
    try {
      await h.begin();
      h.failRenew(new TypeError('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(200);
      h.workspace.handleWatchEvent({ ...h.frame(), payload: {} });
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.requests.map((request) => request.mode)).toEqual(['initial', 'renew', 'initial']);
      expect(h.workspace.watchFailureCode.value).toBe('CONVERSATION_RESPONSE_INVALID');
      expect(h.workspace.handleWatchEvent(h.frame())).toBe(false);
    } finally {
      h.workspace.stopSelectedConversationWatch();
      vi.useRealTimers();
    }
  });
  it.each(['CONVERSATION_TEMPLATE_NOT_AUTHORIZED', 'REMOTE_SESSION_HISTORY_UNAVAILABLE'])(
    'retains received Watch failure code %s and diagnostics instead of a generic failure',
    async (code) => {
      vi.useFakeTimers();
      const h = recoveryHarness();
      try {
        await h.begin();
        h.failRenew(new TypeError('Failed to fetch'));
        await vi.advanceTimersByTimeAsync(200);
        expect(
          h.workspace.handleWatchEvent({
            ...h.frame(),
            type: 'watch.failed',
            watchType: 'conversation',
            code,
            message: 'The template is no longer authorized.',
            details: 'Access was revoked.',
            requestId: 'watch-failure-request'
          })
        ).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(h.requests.map((request) => request.mode)).toEqual(['initial', 'renew', 'initial']);
        expect(h.workspace.watchFailureCode.value).toBe(code);
        expect(h.workspace.watchFailure.value).toMatchObject({
          code,
          message: 'The template is no longer authorized.',
          details: 'Access was revoked.',
          requestId: 'watch-failure-request'
        });
        expect(h.workspace.watchLoading.value).toBe(false);
        expect(h.workspace.handleWatchEvent(h.frame())).toBe(false);
      } finally {
        h.workspace.stopSelectedConversationWatch();
        vi.useRealTimers();
      }
    }
  );
  it('keeps logical paths intact without a directory lookup or a revision parameter', () => {
    for (const path of [
      '/workspace/files/a b.png',
      '/tmp/a&b.png',
      '/workspace/scratch/图.png',
      'reports/result.txt',
      '/workspace/output/input.txt',
      '/workspace/inbox/input.txt'
    ]) {
      const content = conversationFileUrl(
        { nodeId: 'node-1', conversationId: 'conversation-1', path },
        'content'
      );
      const url = new URL(content, 'https://console.example');
      expect(url.pathname).toBe('/api/nodes/node-1/conversations/conversation-1/files/content');
      expect([...url.searchParams]).toEqual([['path', path]]);
    }
  });
  it('Binary previews and downloads use controlled content URLs without reading or stitching Base64 shards', async () => {
    const file = {
      id: 'file-large-image',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'artifacts/large-preview.png',
      displayName: 'large-preview.png',
      mimeType: 'image/png',
      size: 1_980_000,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    } as const;
    const readFile = vi.fn(async () => {
      throw new Error('BINARY_BASE64_READ_FORBIDDEN');
    });
    const contentUrl = vi.fn(
      (candidate: { readonly id: string }) =>
        `/api/nodes/node-1/conversations/conversation-1/files/${candidate.id}/content`
    );
    const downloadFile = vi.fn(async () => {});
    const previewObjectUrl = vi.fn();
    const preview = createConversationFilePreviewService({
      source: {
        selectedConversationId: ref('conversation-1'),
        readFile,
        contentUrl,
        downloadFile,
        previewObjectUrl
      }
    });

    await preview.openFile(file);

    expect(readFile).not.toHaveBeenCalled();
    expect(preview.visible.value).toBe(true);
    expect(preview.kind.value).toBe('image');
    expect(preview.contentUrl.value).toBe(
      '/api/nodes/node-1/conversations/conversation-1/files/file-large-image/content'
    );
    await preview.download();
    expect(downloadFile).toHaveBeenCalledExactlyOnceWith(file.id, expect.any(AbortSignal), {
      sharePreview: undefined,
      size: file.size
    });
    expect(contentUrl).toHaveBeenCalledExactlyOnceWith(file);
    expect(previewObjectUrl).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();

    const workspace = service(async () => undefined as never);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    expect(workspace.contentUrl(file)).toBe(
      '/api/nodes/node-1/conversations/conversation-1/files/file-large-image/content'
    );
  });
  it('shows the latest Hosted text after a same-size replacement and allows retry after a failed read', async () => {
    const file = {
      id: 'file-changing-text',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'reports/changing.txt',
      displayName: 'changing.txt',
      mimeType: 'text/plain',
      size: 8_000,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    } as const;
    const probe = {
      file,
      offset: 0,
      bytes: new TextEncoder().encode('before'),
      nextOffset: 6,
      eof: false
    };
    const readFile = vi
      .fn()
      .mockResolvedValueOnce(probe)
      .mockResolvedValueOnce({
        ...probe,
        file: { ...file, updatedAt: 2 },
        bytes: new TextEncoder().encode('after!')
      });
    const preview = createConversationFilePreviewService({
      source: {
        selectedConversationId: ref(file.conversationId),
        readFile,
        contentUrl: vi.fn(),
        downloadFile: vi.fn(),
        previewObjectUrl: vi.fn()
      }
    });

    await preview.openFile(file);

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(preview.error.value).toBeUndefined();
    expect(preview.content.value?.content).toBe('after!');
    readFile.mockRejectedValueOnce(new Error('READ_FAILED'));
    await preview.openFile(file);
    expect(preview.error.value).toEqual(new Error('READ_FAILED'));
    expect(preview.visible.value).toBe(true);
    expect(preview.loading.value).toBe(false);
    expect(preview.content.value?.content).toBe('');
    readFile.mockResolvedValue({
      ...probe,
      file: { ...file, updatedAt: 2 },
      bytes: new TextEncoder().encode('recovered'),
      eof: true,
      nextOffset: null
    });
    await preview.retry();
    expect(preview.error.value).toBeUndefined();
    expect(preview.content.value?.content).toBe('recovered');
    expect(preview.visible.value).toBe(true);

    let rejectRead!: (error: Error) => void;
    readFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        })
    );
    const reopening = preview.openFile(file);
    expect(preview.loading.value).toBe(true);
    preview.close();
    rejectRead(new Error('late read failure'));
    await reopening;
    expect(preview.error.value).toBeUndefined();
    expect(preview.loading.value).toBe(false);
    expect(preview.visible.value).toBe(false);
    expect(preview.content.value).toBeUndefined();
    preview.dispose();
  });
  it('probes 4 KiB before loading a larger read-only hosted text preview', async () => {
    const file = {
      id: 'file-large-text',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'reports/large.txt',
      displayName: 'large.txt',
      mimeType: 'text/plain',
      size: 700_000,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    } as const;
    const readFile = vi.fn(async () => ({
      file,
      offset: 0,
      bytes: new TextEncoder().encode('preview'),
      nextOffset: 7,
      eof: false
    }));
    const preview = createConversationFilePreviewService({
      source: {
        selectedConversationId: ref('conversation-1'),
        readFile,
        contentUrl: vi.fn(),
        downloadFile: vi.fn(),
        previewObjectUrl: vi.fn()
      }
    });

    await preview.openFile(file, 23, 7);

    expect(readFile).toHaveBeenNthCalledWith(1, file.id, 0, 4096, expect.any(AbortSignal));
    expect(readFile).toHaveBeenNthCalledWith(2, file.id, 0, 512 * 1024, expect.any(AbortSignal));
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(preview.content.value).toMatchObject({
      path: 'output/reports/large.txt',
      content: 'preview',
      truncated: true
    });
    expect(preview.targetLine.value).toBe(23);
    expect(preview.targetColumn.value).toBe(7);
  });
  it('uses the shared legacy text fallback for hosted source previews', async () => {
    const file = {
      id: 'legacy-source',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'DisplayBoard.c',
      displayName: 'DisplayBoard.c',
      mimeType: 'application/octet-stream',
      size: 7,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    } as const;
    const preview = createConversationFilePreviewService({
      source: {
        selectedConversationId: ref(file.conversationId),
        readFile: async () => ({
          file,
          offset: 0,
          bytes: Buffer.from([47, 47, 32, 0xd6, 0xd0, 0xce, 0xc4]),
          nextOffset: null,
          eof: true
        }),
        contentUrl: vi.fn(),
        downloadFile: vi.fn(),
        previewObjectUrl: vi.fn()
      }
    });
    await preview.openFile(file);
    expect(preview.kind.value).toBe('text');
    expect(preview.content.value).toMatchObject({ content: '// 中文', previewEncoding: 'gb18030' });
    preview.dispose();
  });
  it.each([
    [
      'script.mts',
      'application/octet-stream',
      new TextEncoder().encode('export const value = 1;'),
      true
    ],
    ['LICENSE', 'application/octet-stream', new TextEncoder().encode('license text'), true],
    ['notes.custom', 'application/octet-stream', new Uint8Array(), true],
    ['script.mts', 'text/plain', new Uint8Array([65, 0, 66]), false],
    ['script.cts', 'application/octet-stream', new Uint8Array([0xff]), false]
  ] as const)('detects hosted preview content for %s (%s)', async (path, mimeType, bytes, text) => {
    const file = {
      id: 'file-probe',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: path,
      displayName: path,
      mimeType,
      size: bytes.length,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    } as const;
    const readFile = vi.fn(async () => ({
      file,
      offset: 0,
      bytes: Buffer.from(bytes),
      nextOffset: null,
      eof: true
    }));
    const contentUrl = vi.fn(() => '/controlled-content');
    const preview = createConversationFilePreviewService({
      source: {
        selectedConversationId: ref('conversation-1'),
        readFile,
        contentUrl,
        downloadFile: vi.fn(),
        previewObjectUrl: vi.fn()
      }
    });

    await preview.openFile(file);

    expect(readFile).toHaveBeenCalledExactlyOnceWith(file.id, 0, 4096, expect.any(AbortSignal));
    expect(preview.visible.value).toBe(true);
    expect(preview.kind.value).toBe(text ? 'text' : 'unsupported');
    expect(preview.content.value?.content).toBe(text ? new TextDecoder().decode(bytes) : '');
    expect(contentUrl).not.toHaveBeenCalled();
    expect(preview.error.value).toBeUndefined();
  });
  it('Consume only a single opaque cursor for Server aggregation and reject unknown response fields', async () => {
    const requests: string[] = [];
    const workspace = service(async (path) => {
      requests.push(path);
      const page = path.includes('cursor=');
      return {
        items: page
          ? []
          : [
              {
                ...directoryItem,
                id: 'conversation-node-2',
                nodeId: 'node-2',
                lastActivityAt: 2
              },
              {
                ...directoryItem,
                id: 'conversation-node-1',
                nodeId: 'node-1',
                lastActivityAt: 1
              }
            ],
        nextCursor: page ? null : 'server+/cursor=='
      } as never;
    });

    await workspace.loadDirectoryPage(scope);
    await workspace.loadMoreDirectory(scope);

    expect(requests).toEqual([
      '/api/conversations?limit=20&scope=ungrouped',
      '/api/conversations?limit=20&scope=ungrouped&cursor=server%2B%2Fcursor%3D%3D'
    ]);
    expect(workspace.directoryItems(scope).map((item) => item.nodeId)).toEqual([
      'node-2',
      'node-1'
    ]);
    expect(workspace.getRange(scope).nextCursor !== null).toBe(false);

    const invalid = service(
      async () =>
        ({
          items: [{ ...directoryItem, leakedPath: '/srv/private' }],
          nextCursor: null
        }) as never
    );
    await expect(invalid.loadDirectoryPage(scope)).rejects.toThrow('CONVERSATION_RESPONSE_INVALID');
  });
  it('Retains hosted conversations and cursor on append failure or no progress, then retries', async () => {
    const error = new TypeError('Hosted conversation page unavailable');
    const added = { ...directoryItem, id: 'conversation-2' };
    let pageAttempt = 0;
    const appendRequests: string[] = [];
    const workspace = service(async (path) => {
      if (!path.includes('cursor='))
        return { items: [directoryItem], nextCursor: 'directory-cursor' } as never;
      appendRequests.push(path);
      pageAttempt += 1;
      if (pageAttempt === 1) throw error;
      if (pageAttempt === 2) return { items: [added], nextCursor: 'directory-cursor' } as never;
      return { items: [added], nextCursor: null } as never;
    });

    await workspace.loadDirectoryPage(scope);
    await workspace.loadMoreDirectory(scope);

    expect(workspace.directoryItems(scope).map((item) => item.id)).toEqual([conversation.id]);
    expect(workspace.getRange(scope).error).toBe(error);
    expect(workspace.getRange(scope).nextCursor !== null).toBe(true);
    expect(workspace.getRange(scope).loadingMore).toBe(false);

    const nonAdvancingPage = workspace.loadMoreDirectory(scope);
    expect(workspace.getRange(scope).error).toBeUndefined();
    expect(workspace.getRange(scope).loadingMore).toBe(true);
    await nonAdvancingPage;
    expect(workspace.directoryItems(scope).map((item) => item.id)).toEqual([conversation.id]);
    expect(workspace.getRange(scope).error).toMatchObject({
      message: 'SESSION_PAGINATION_NO_PROGRESS'
    });
    expect(workspace.getRange(scope).nextCursor !== null).toBe(true);

    const retry = workspace.loadMoreDirectory(scope);
    expect(workspace.getRange(scope).error).toBeUndefined();
    await retry;
    expect(workspace.directoryItems(scope).map((item) => item.id)).toEqual([
      conversation.id,
      added.id
    ]);
    expect(workspace.getRange(scope).error).toBeUndefined();
    expect(workspace.getRange(scope).nextCursor !== null).toBe(false);
    expect(workspace.getRange(scope).loadingMore).toBe(false);
    expect(appendRequests).toEqual([
      '/api/conversations?limit=20&scope=ungrouped&cursor=directory-cursor',
      '/api/conversations?limit=20&scope=ungrouped&cursor=directory-cursor',
      '/api/conversations?limit=20&scope=ungrouped&cursor=directory-cursor'
    ]);
  });
  it('Merge independent runtime projections by version, and the active state does not depend on ordinary Node directories', async () => {
    const page = deferred<unknown>();
    const workspace = service(async () => page.promise as never);
    const loading = workspace.loadDirectoryPage(scope);
    expect(
      workspace.applyDirectoryMessage({
        type: 'conversation.activity',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        activity: { status: 'RUNNING', version: 2, updatedAt: 2 }
      })
    ).toBe(true);
    page.resolve({
      items: [
        {
          ...directoryItem,
          activity: { status: 'IDLE', version: 0, updatedAt: 0 }
        }
      ],
      nextCursor: null
    });
    await loading;

    expect(workspace.directoryItems(scope)[0]?.activity).toEqual({
      status: 'RUNNING',
      version: 2,
      updatedAt: 2
    });
    expect(workspace.conversationHasActiveRun(workspace.directoryItems(scope)[0]!)).toBe(true);
    workspace.applyDirectoryMessage({
      type: 'conversation.activity',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      activity: { status: 'IDLE', version: 1, updatedAt: 3 }
    });
    expect(workspace.directoryItems(scope)[0]?.activity.status).toBe('RUNNING');
    workspace.applyDirectoryMessage({
      type: 'conversation.activity',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      activity: { status: 'IDLE', version: 3, updatedAt: 4 }
    });
    expect(workspace.directoryItems(scope)[0]?.activity.status).toBe('IDLE');
    expect(workspace.conversationHasActiveRun(workspace.directoryItems(scope)[0]!)).toBe(false);
  });
  it('A disconnected Node releases its old runtime version before the refreshed directory arrives', async () => {
    let loadCount = 0;
    const workspace = service(async () => {
      loadCount += 1;
      return {
        items: [
          {
            ...directoryItem,
            activity:
              loadCount === 1
                ? { status: 'RUNNING', version: 7, updatedAt: 7 }
                : { status: 'IDLE', version: 0, updatedAt: 0 }
          }
        ],
        nextCursor: null
      } as never;
    });
    await workspace.loadDirectoryPage(scope);
    workspace.applyDirectoryMessage({
      type: 'conversation.activity',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      activity: { status: 'RUNNING', version: 8, updatedAt: 8 }
    });

    workspace.clearActivity('node-1');
    await workspace.loadDirectoryPage(scope);

    expect(workspace.directoryItems(scope)[0]?.activity).toEqual({
      status: 'IDLE',
      version: 0,
      updatedAt: 0
    });
  });
  it('When refreshing the aggregated directory, the old list response must not overwrite the updated Server first screen', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    let requestCount = 0;
    const workspace = service(async () => {
      requestCount += 1;
      return (requestCount === 1 ? first.promise : second.promise) as never;
    });
    const secondConversation = {
      ...directoryItem,
      id: 'conversation-2',
      nodeId: 'node-2'
    };

    const firstLoad = workspace.loadDirectoryPage(scope);
    const secondLoad = workspace.loadDirectoryPage(scope);
    second.resolve({ items: [secondConversation], nextCursor: null });
    await secondLoad;
    first.resolve({ items: [directoryItem], nextCursor: null });
    await firstLoad;

    expect(workspace.directoryItems(scope)).toEqual([
      {
        ...secondConversation,
        activity: { status: 'IDLE', version: 0, updatedAt: 0 }
      }
    ]);
  });
  it('Show normal empty directory when Server aggregation first screen is empty, do not keep the failed Node state', async () => {
    let firstLoad = true;
    const secondConversation = {
      ...directoryItem,
      id: 'conversation-2',
      nodeId: 'node-2',
      lastActivityAt: 2
    };
    const workspace = service(async () => {
      if (firstLoad) {
        firstLoad = false;
        return { items: [secondConversation, directoryItem], nextCursor: null } as never;
      }
      return { items: [], nextCursor: null } as never;
    });

    await workspace.loadDirectoryPage(scope);
    workspace.selectConversation('node-1', conversation.id, snapshot as never);
    await expect(workspace.loadDirectoryPage(scope)).resolves.toBeUndefined();

    expect(workspace.directoryItems(scope)).toEqual([]);
    expect(workspace).not.toHaveProperty('directoryFailureNodeIds');
  });
  it.each(['resolve', 'reject'] as const)(
    'Directory refresh expires an old paging request when it later %s and does not block the current cursor',
    async (completion) => {
      const stalePage = deferred<unknown>();
      const requests: string[] = [];
      let firstPageCount = 0;
      const workspace = service(async (path) => {
        requests.push(path);
        if (!path.includes('cursor=')) {
          firstPageCount += 1;
          return {
            items: [directoryItem],
            nextCursor: firstPageCount === 1 ? 'cursor-stale' : 'cursor-current'
          } as never;
        }
        if (path.includes('cursor=cursor-stale')) return stalePage.promise as never;
        return { items: [], nextCursor: null } as never;
      });

      await workspace.loadDirectoryPage(scope);
      const staleLoadMore = workspace.loadMoreDirectory(scope);
      await workspace.loadDirectoryPage(scope);
      if (completion === 'resolve') stalePage.resolve({ items: [], nextCursor: null });
      else stalePage.reject(new Error('Stale page failed'));
      await staleLoadMore;
      await workspace.loadMoreDirectory(scope);

      expect(requests.at(-1)).toContain('cursor=cursor-current');
      expect(workspace.getRange(scope).error).toBeUndefined();
      expect(workspace.getRange(scope).loadingMore).toBe(false);
      expect(workspace.getRange(scope).nextCursor !== null).toBe(false);
    }
  );
  it('Keep selected follow-up page conversations when refreshing the first screen to avoid misjudging pagination absences as deleted', async () => {
    const selected = {
      ...conversation,
      id: 'conversation-selected',
      sessionId: 'session-selected',
      title: 'Selected conversation'
    };
    const firstPageConversation = {
      ...directoryItem,
      id: 'conversation-first-page',
      title: 'First page conversation',
      updatedAt: 2,
      lastActivityAt: 2
    };
    const workspace = service(
      async () => ({ items: [firstPageConversation], nextCursor: 'next-page' }) as never
    );
    workspace.selectConversation('node-1', selected.id, {
      ...snapshot,
      conversation: selected
    } as never);

    await workspace.loadDirectoryPage(scope);

    expect(workspace.directoryItems(scope).map((item) => item.id)).toEqual([
      firstPageConversation.id
    ]);
    expect(workspace.selectedConversationId.value).toBe(selected.id);
    expect(workspace.findConversation(selected.nodeId, selected.id)?.title).toBe(selected.title);
  });
  it('Catalog refresh must not override header and sticky updates completed during the request', async () => {
    const firstPage = deferred<unknown>();
    const workspace = service(async (path, init) => {
      if (path.includes('/conversations?')) return firstPage.promise as never;
      if (init?.method === 'PATCH')
        return {
          ...directoryItem,
          title: 'Updated while refreshing',
          pinnedAt: 3,
          directoryVersion: 2,
          updatedAt: 3
        } as never;
      throw new Error('UNEXPECTED_REQUEST');
    });
    workspace.selectConversation('node-1', conversation.id, snapshot as never);

    const refresh = workspace.loadDirectoryPage(scope);
    await workspace.updateMetadata({ title: 'Updated while refreshing', pinned: true });
    firstPage.resolve({
      items: [{ ...directoryItem, title: 'Stale directory title', updatedAt: 2 }],
      nextCursor: null
    });
    await refresh;

    expect(workspace.findConversation(conversation.nodeId, conversation.id)).toMatchObject({
      title: 'Updated while refreshing',
      pinnedAt: 3,
      updatedAt: 3
    });
  });
  it('Activity changes preserve Server order: pin time first and creation time second', async () => {
    const older = { ...directoryItem, id: 'conversation-older', lastActivityAt: 1 };
    const newer = {
      ...directoryItem,
      id: 'conversation-newer',
      createdAt: 2,
      updatedAt: 2,
      lastActivityAt: 2
    };
    const pinned = {
      ...directoryItem,
      id: 'conversation-pinned',
      pinnedAt: 4,
      lastActivityAt: 0
    };
    const workspace = service(async (path) => {
      if (path.includes('/conversations?'))
        return { items: [pinned, newer, older], nextCursor: null } as never;
      return {
        conversation: { ...conversation, ...older, updatedAt: 3, lastActivityAt: 3 }
      } as never;
    });

    await workspace.loadDirectoryPage(scope);
    workspace.selectConversation('node-1', older.id, {
      ...snapshot,
      conversation: { ...conversation, ...older }
    } as never);
    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    await workspace.updateConfiguration({ modelId: 'model-1' });

    expect(workspace.directoryItems(scope).map((item) => item.id)).toEqual([
      pinned.id,
      newer.id,
      older.id
    ]);
  });
  it('Hosted Watch events must match connection, watch, Node, Conversation and current lease', async () => {
    let watchBody:
      | {
          mode: 'initial';
          workbenchConnectionId: string;
          watchId: string;
        }
      | undefined;
    const workspace = service(async (path, init) => {
      if (!path.endsWith('/watch')) return { items: [], nextCursor: null } as never;
      watchBody = JSON.parse(String(init?.body));
      return {
        accepted: true,
        watchId: watchBody!.watchId,
        nodeGeneration: 'generation-current',
        expiresAt: Date.now() + 45_000
      } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();

    const frame = {
      type: 'watch.conversation.snapshot',
      workbenchConnectionId: 'connection-current',
      watchId: watchBody!.watchId,
      nodeGeneration: 'generation-current',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      revision: 1,
      snapshotSequence: 1,
      expiresAt: Date.now() + 45_000,
      payload: snapshot
    };

    expect(
      workspace.handleWatchEvent({ ...frame, workbenchConnectionId: 'connection-stale' })
    ).toBe(false);
    expect(workspace.handleWatchEvent({ ...frame, watchId: 'watch-stale' })).toBe(false);
    expect(workspace.handleWatchEvent({ ...frame, nodeId: 'node-2' })).toBe(false);
    expect(workspace.handleWatchEvent({ ...frame, conversationId: 'conversation-2' })).toBe(false);

    workspace.selectConversation('node-1', 'conversation-2');
    expect(workspace.handleWatchEvent(frame)).toBe(false);
    workspace.selectConversation('node-1', 'conversation-1');
    expect(workspace.handleWatchEvent(frame)).toBe(false);

    const restarted = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    const currentFrame = {
      ...frame,
      watchId: watchBody!.watchId
    };
    expect(workspace.handleWatchEvent(currentFrame)).toBe(true);
    await expect(restarted).resolves.toBeUndefined();
    await expect(initial).resolves.toBeUndefined();
  });
  it('keeps paged file publications through settlement but replaces them on history reset and reconnect', async () => {
    const { workspace, frame } = recoveryHarness();
    workspace.selectConversation('node-1', 'conversation-1');
    function publish(sequence: number, historyVersion: string) {
      expect(
        workspace.handleWatchEvent({
          ...frame(),
          snapshotSequence: sequence,
          payload: {
            ...snapshot,
            fileListing: 'paged',
            files: [],
            historyVersion,
            snapshotSequence: sequence
          }
        })
      ).toBe(true);
      return workspace.snapshot.value!.files;
    }
    try {
      const initial = workspace.beginSelectedConversationWatch();
      const files = publish(1, 'epoch-1');
      await initial;
      expect(publish(2, 'epoch-1')).toBe(files);
      const reset = publish(3, 'epoch-2');
      expect(reset).not.toBe(files);
      workspace.stopSelectedConversationWatch();
      const reconnect = workspace.beginSelectedConversationWatch();
      expect(publish(4, 'epoch-2')).not.toBe(reset);
      await reconnect;
    } finally {
      workspace.stopSelectedConversationWatch();
    }
  });
});
