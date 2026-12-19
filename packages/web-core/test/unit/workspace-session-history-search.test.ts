import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { SessionHistorySearchPage } from '@myagentroam/protocol';
import type { ScopedHttpService } from '../../src/service/scoped-http-service.js';
import { createWorkspaceSessionHistorySearchService } from '../../src/service/workspace-session-history-search-service.js';

const workspace = ref({ nodeId: 'node-a', workspaceId: 'workspace /a' });
const hit = (itemId: string) => ({
  sessionId: 'session-a',
  title: 'Session A',
  segmentId: 'segment-a',
  itemId,
  timestamp: 1_765_200_000_000,
  snippet: { before: 'before ', match: 'needle', after: ' after' }
});
const page = (
  matches: ReturnType<typeof hit>[],
  nextCursor: string | null = null,
  partial = false
): SessionHistorySearchPage => ({ matches, nextCursor, partial });

function createService(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  ready = ref(true),
  target = workspace
) {
  const http = { request: vi.fn(request) } as unknown as ScopedHttpService;
  return {
    http,
    ready,
    service: createWorkspaceSessionHistorySearchService({
      http,
      workspace: target,
      ready
    })
  };
}

describe('Workspace session history search service', () => {
  it('cancels the exact old session scan and ignores a late result after switching sessions', async () => {
    const sessionId = ref('session-a');
    const late = Promise.withResolvers<SessionHistorySearchPage>();
    const request = vi.fn((_path: string, init?: RequestInit) => {
      const { scan } = JSON.parse(String(init?.body));
      if (scan.cancel) return Promise.resolve({ ...page([]), scan: { offset: 0, done: true } });
      return late.promise;
    });
    const service = createWorkspaceSessionHistorySearchService({
      http: { request } as unknown as ScopedHttpService,
      workspace,
      sessionId,
      ready: ref(true)
    });
    const pending = service.search('needle');
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe('/api/workspaces/workspace%20%2Fa/session-history/session-a/search');
    sessionId.value = 'session-b';
    expect(init?.signal?.aborted).toBe(true);
    expect(request.mock.calls[1]?.[0]).toBe(path);
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body)).scan).toEqual({
      ...JSON.parse(String(init?.body)).scan,
      cancel: true
    });
    late.resolve({ ...page([hit('late')]), scan: { offset: 1, done: true } });
    await pending;
    expect(service.matches.value).toEqual([]);
    expect(service.hasSearched.value).toBe(false);
    expect(service.searchQuery.value).toBe('needle');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('posts the exact Workspace and query, validates the page, and appends cursor pages', async () => {
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(page([hit('item-1')], 'cursor-2', true))
      .mockResolvedValueOnce(page([hit('item-2')], null, false));
    const { service, http } = createService(request);

    await service.search('  needle  ');

    expect(http.request).toHaveBeenCalledTimes(1);
    expect(http.request).toHaveBeenNthCalledWith(
      1,
      '/api/workspaces/workspace%20%2Fa/session-history/search',
      expect.objectContaining({
        method: 'POST',
        signal: expect.any(AbortSignal)
      })
    );
    expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toEqual({
      nodeId: 'node-a',
      query: 'needle',
      scan: { id: expect.stringMatching(/^[0-9a-f]{32}$/u) }
    });
    expect(service.searchQuery.value).toBe('needle');
    expect(service.matches.value.map((match) => match.itemId)).toEqual(['item-1']);

    await service.loadMore();

    expect(http.request).toHaveBeenNthCalledWith(
      2,
      '/api/workspaces/workspace%20%2Fa/session-history/search',
      {
        method: 'POST',
        body: JSON.stringify({ nodeId: 'node-a', query: 'needle', cursor: 'cursor-2' })
      }
    );
    expect(service.matches.value.map((match) => match.itemId)).toEqual(['item-1', 'item-2']);
    expect(service.nextCursor.value).toBeNull();
  });

  it('publishes an early result, inserts a newer late hit, and cancels the matching scan on edit', async () => {
    let deliver!: (result: unknown) => void;
    let settleLast!: (result: unknown) => void;
    const older = hit('older');
    const newer = { ...hit('newer'), timestamp: older.timestamp + 10 };
    const request = vi.fn((_path: string, init?: RequestInit) => {
      const { scan } = JSON.parse(String(init?.body));
      if (scan.cancel) return Promise.resolve(page([]));
      if (scan.offset === 1)
        return new Promise((resolve) => {
          deliver = resolve;
        });
      if (scan.offset === 3)
        return new Promise((resolve) => {
          settleLast = resolve;
        });
      return Promise.resolve({ ...page([older]), scan: { offset: 1, done: false } });
    });
    const { service } = createService(request);
    const running = service.search('needle');
    await vi.waitFor(() => expect(service.matches.value).toEqual([older]));
    expect(service.scanning.value).toBe(true);
    expect(service.loading.value).toBe(false);
    deliver({ ...page([newer, older]), scan: { offset: 3, done: false } });
    await vi.waitFor(() => expect(service.matches.value).toEqual([newer, older]));
    const read = request.mock.calls[2]![1]!;
    service.setSearchQuery('different');
    const cancelled = JSON.parse(String(request.mock.calls[3]![1]!.body));
    expect(cancelled.scan).toEqual({ id: JSON.parse(String(read.body)).scan.id, cancel: true });
    expect(read.signal?.aborted).toBe(true);
    settleLast({ ...page([newer]), scan: { offset: 4, done: true } });
    await running;
    expect(service.matches.value).toEqual([]);
  });

  it('ignores a stale response after a newer query has replaced it', async () => {
    let finishOld!: (value: unknown) => void;
    const request = vi.fn((_: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; scan?: { cancel?: true } };
      if (body.scan?.cancel) return Promise.resolve(page([]));
      if (body.query === 'old') return new Promise<unknown>((resolve) => (finishOld = resolve));
      return Promise.resolve(page([hit('new-result')]));
    });
    const { service } = createService(request);

    const oldSearch = service.search('old');
    expect(request).toHaveBeenCalledTimes(1);
    await service.search('new');
    const initial = JSON.parse(String(request.mock.calls[0]![1]!.body));
    const cancellation = JSON.parse(String(request.mock.calls[1]![1]!.body));
    expect(cancellation.scan).toEqual({ id: initial.scan.id, cancel: true });
    expect(request.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    finishOld(page([hit('old-result')]));
    await oldSearch;

    expect(service.searchQuery.value).toBe('new');
    expect(service.matches.value.map((match) => match.itemId)).toEqual(['new-result']);
    expect(service.loading.value).toBe(false);
  });

  it('replaces the oldest of 100 displayed hits with a newer late hit while ignoring an older late hit', async () => {
    const hits = Array.from({ length: 100 }, (_, i) => ({
      ...hit(`item-${i + 1}`),
      timestamp: i + 1
    }));
    const newer = { ...hit('late-newer'), timestamp: 101 };
    const older = { ...hit('late-older'), timestamp: 0 };
    const { service } = createService(async (_path, init) => {
      const { scan } = JSON.parse(String(init?.body));
      if (scan.offset === undefined) return { ...page(hits), scan: { offset: 100, done: false } };
      expect(scan.offset).toBe(100);
      expect(service.matches.value).toHaveLength(100);
      expect(service.truncated.value).toBe(false);
      return { ...page([older, newer]), scan: { offset: 102, done: true } };
    });

    await service.search('needle');

    expect(service.matches.value.map((match) => match.itemId)).toEqual(
      [newer, ...hits.slice(1).reverse()].map((match) => match.itemId)
    );
    expect(service.truncated.value).toBe(true);
  });

  it('limits legacy pages to 100 results without claiming truncation at an unconfirmed boundary', async () => {
    const hits = Array.from({ length: 101 }, (_, i) => hit(`item-${i + 1}`));
    const { service } = createService(async (_path, init) => {
      const { cursor } = JSON.parse(String(init?.body));
      const start = Number(cursor ?? 0);
      return page(hits.slice(start, start + 20), String(start + 20), true);
    });
    await service.search('needle');
    for (let i = 0; i < 4; i++) await service.loadMore();
    expect(service.matches.value).toEqual(hits.slice(0, 100));
    expect(service.truncated.value).toBe(false);
    expect(service.nextCursor.value).toBe('100');

    await service.loadMore();
    expect(service.matches.value).toEqual(hits.slice(0, 100));
    expect(service.truncated.value).toBe(true);
    expect(service.nextCursor.value).toBeNull();
  });

  it('keeps Node window truncation when a later empty batch finishes with complete coverage', async () => {
    const matches = Array.from({ length: 100 }, (_, i) => hit(`item-${i + 1}`));
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ...page(matches),
        scan: { offset: 100, done: false, truncated: true }
      })
      .mockResolvedValueOnce({ ...page([]), scan: { offset: 100, done: true } });
    const { service } = createService(request);

    await service.search('needle');

    expect(request).toHaveBeenCalledTimes(2);
    expect(service.matches.value).toHaveLength(100);
    expect(service.truncated.value).toBe(true);
  });

  it('keeps the current query results during refresh and replaces them on success', async () => {
    let finishRefresh!: (value: unknown) => void;
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(page([hit('old')], 'more', true))
      .mockImplementationOnce(() => new Promise((resolve) => (finishRefresh = resolve)));
    const { service } = createService(request);
    await service.search('needle');

    const refreshing = service.search('needle');
    expect(service.hasSearched.value).toBe(true);
    expect(service.loading.value).toBe(true);
    expect(service.matches.value.map(({ itemId }) => itemId)).toEqual(['old']);
    await service.loadMore();
    expect(request).toHaveBeenCalledTimes(2);

    finishRefresh(page([hit('fresh')]));
    await refreshing;
    expect(service.matches.value.map(({ itemId }) => itemId)).toEqual(['fresh']);
    expect(service.nextCursor.value).toBeNull();
  });

  it.each([undefined, 'session-a'])(
    'keeps an interrupted scan retryable for scope %s',
    async (sessionId) => {
      const ready = ref(true);
      const late = Promise.withResolvers<unknown>();
      const first = hit('first');
      const second = hit('second');
      const request = vi
        .fn()
        .mockResolvedValueOnce({ ...page([first]), scan: { offset: 1, done: false } })
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce(page([]))
        .mockResolvedValueOnce({ ...page([first, second]), scan: { offset: 2, done: true } });
      const service = createWorkspaceSessionHistorySearchService({
        http: { request } as unknown as ScopedHttpService,
        workspace,
        ready,
        supported: ref(true),
        ...(sessionId ? { sessionId: ref(sessionId) } : {})
      });
      const running = service.search('needle');
      await vi.waitFor(() => expect(service.scanning.value).toBe(true));
      ready.value = false;
      ready.value = true;
      late.resolve({ ...page([second]), scan: { offset: 2, done: true } });
      await running;
      expect(service.matches.value).toEqual([first]);
      expect(service.scanning.value).toBe(false);
      expect(service.truncated.value).toBe(false);
      expect(service.error.value).toMatchObject({ code: 'SESSION_HISTORY_SEARCH_INTERRUPTED' });
      expect(request).toHaveBeenCalledTimes(3);
      await service.search(service.searchQuery.value);
      expect(service.matches.value).toHaveLength(2);
      ready.value = false;
      ready.value = true;
      expect(service.error.value).toBeUndefined();
      expect(service.matches.value).toHaveLength(2);
    }
  );

  it('does not let a late first batch settle a same-query retry after reconnect', async () => {
    const ready = ref(true);
    const original = Promise.withResolvers<SessionHistorySearchPage>();
    const retry = Promise.withResolvers<SessionHistorySearchPage>();
    const request = vi
      .fn()
      .mockReturnValueOnce(original.promise)
      .mockResolvedValueOnce(page([]))
      .mockReturnValueOnce(retry.promise);
    const service = createWorkspaceSessionHistorySearchService({
      http: { request } as unknown as ScopedHttpService,
      workspace,
      ready,
      supported: ref(true)
    });

    const abandoned = service.search('needle');
    ready.value = false;
    ready.value = true;
    expect(service.hasSearched.value).toBe(false);
    expect(service.error.value).toMatchObject({ code: 'SESSION_HISTORY_SEARCH_INTERRUPTED' });

    const current = service.search(service.searchQuery.value);
    original.resolve({ ...page([hit('stale')]), scan: { offset: 1, done: true } });
    await abandoned;
    expect(service.loading.value).toBe(true);
    expect(service.matches.value).toEqual([]);
    expect(service.hasSearched.value).toBe(false);

    retry.resolve({ ...page([]), scan: { offset: 0, done: true } });
    await current;
    expect(service.loading.value).toBe(false);
    expect(service.error.value).toBeUndefined();
    expect(service.hasSearched.value).toBe(true);
    expect(service.matches.value).toEqual([]);
  });

  it('keeps confirmed results offline without allowing searches or accepting a late refresh', async () => {
    const ready = ref(true);
    const supported = ref(true);
    const late = Promise.withResolvers<SessionHistorySearchPage>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(page([hit('first')]))
      .mockReturnValueOnce(late.promise);
    const service = createWorkspaceSessionHistorySearchService({
      http: { request } as unknown as ScopedHttpService,
      workspace,
      ready,
      supported
    });
    await service.search('needle');
    const refresh = service.search('needle');
    ready.value = false;
    expect(service.loading.value).toBe(false);
    const count = request.mock.calls.length;
    await service.search('offline');
    expect(request).toHaveBeenCalledTimes(count);
    ready.value = true;
    late.resolve(page([hit('late')]));
    await refresh;
    expect(service.searchQuery.value).toBe('needle');
    expect(service.matches.value.map((hit) => hit.itemId)).toEqual(['first']);
    supported.value = false;
    expect(service.matches.value).toEqual([]);
  });

  it('clears results and ignores an in-flight response when Workspace readiness is revoked', async () => {
    let finishSearch!: (value: unknown) => void;
    const request = vi.fn((_path: string, init?: RequestInit) => {
      if (JSON.parse(String(init?.body)).scan?.cancel) return Promise.resolve(page([]));
      return new Promise<unknown>((resolve) => (finishSearch = resolve));
    });
    const ready = ref(true);
    const { service } = createService(request, ready);
    const pending = service.search('needle');

    ready.value = false;
    expect(service.searchQuery.value).toBe('');
    expect(service.matches.value).toEqual([]);
    expect(service.loading.value).toBe(false);
    finishSearch(page([hit('stale')]));
    await pending;

    expect(service.matches.value).toEqual([]);
    expect(service.error.value).toBeUndefined();
  });

  it('marks only a current successful search as searched and resets on edits and target changes', async () => {
    let finishSearch!: (value: unknown) => void;
    const request = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
    request.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
    const target = ref({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    const ready = ref(true);
    const { service } = createService(request, ready, target);

    service.setSearchQuery('draft');
    expect(service.hasSearched.value).toBe(false);
    const staleSearch = service.search('pending');
    expect(service.loading.value).toBe(true);
    expect(service.hasSearched.value).toBe(false);

    service.setSearchQuery('new draft');
    expect(service.loading.value).toBe(false);
    expect(service.hasSearched.value).toBe(false);
    finishSearch(page([]));
    await staleSearch;
    expect(service.hasSearched.value).toBe(false);

    request.mockResolvedValue(page([]));
    await service.search('zero results');
    expect(service.matches.value).toEqual([]);
    expect(service.hasSearched.value).toBe(true);

    service.setSearchQuery('edited draft');
    expect(service.hasSearched.value).toBe(false);
    await service.search('zero results for edited draft');
    expect(service.hasSearched.value).toBe(true);

    target.value = { nodeId: 'node-b', workspaceId: 'workspace-b' };
    expect(service.searchQuery.value).toBe('');
    expect(service.hasSearched.value).toBe(false);

    await service.search('zero results in new target');
    expect(service.hasSearched.value).toBe(true);
    ready.value = false;
    expect(service.searchQuery.value).toBe('');
    expect(service.hasSearched.value).toBe(false);
  });

  it('rejects malformed responses and does not request an empty or unavailable search', async () => {
    const request = vi.fn().mockResolvedValue({ matches: [{ itemId: 1 }], nextCursor: null });
    const ready = ref(true);
    const { service } = createService(request, ready);

    await service.search('invalid response');
    expect(service.error.value).toBeInstanceOf(Error);
    expect(service.matches.value).toEqual([]);

    await service.search(' ');
    ready.value = false;
    await service.search('unavailable');
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(request.mock.calls[1]![1]!.body)).scan.cancel).toBe(true);
    expect(service.searchQuery.value).toBe('');
  });

  it('uses the shared invalid-input code for oversized history queries', async () => {
    const request = vi.fn();
    const { service } = createService(request);

    await service.search('x'.repeat(257));

    expect(request).not.toHaveBeenCalled();
    expect(service.error.value).toMatchObject({ code: 'SESSION_HISTORY_INPUT_INVALID' });
  });

  it('keeps a failed continuation retryable and rejects a page that does not advance', async () => {
    let finishRetry!: (value: unknown) => void;
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(page([hit('item-1')], 'more', true))
      .mockResolvedValueOnce(page([], 'more', true))
      .mockImplementationOnce(() => new Promise((resolve) => (finishRetry = resolve)));
    const { service } = createService(request);
    await service.search('needle');
    await service.loadMore();
    const failure = service.loadMoreError.value;
    expect(failure).toMatchObject({ message: 'NODE_RESPONSE_INVALID' });
    const retry = service.loadMore();
    expect(service.loadingMore.value).toBe(true);
    expect(service.loadMoreError.value).toBe(failure);
    expect(service.matches.value.map(({ itemId }) => itemId)).toEqual(['item-1']);
    await service.loadMore();
    expect(request).toHaveBeenCalledTimes(3);
    finishRetry(page([hit('item-2')]));
    await retry;
    expect(service.loadMoreError.value).toBeUndefined();
    expect(service.matches.value.map(({ itemId }) => itemId)).toEqual(['item-1', 'item-2']);
  });
});
