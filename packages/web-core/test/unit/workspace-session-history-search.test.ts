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
      {
        method: 'POST',
        body: JSON.stringify({ nodeId: 'node-a', query: 'needle' })
      }
    );
    expect(service.searchQuery.value).toBe('needle');
    expect(service.matches.value.map((match) => match.itemId)).toEqual(['item-1']);
    expect(service.partial.value).toBe(true);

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
    expect(service.partial.value).toBe(false);
  });

  it('ignores a stale response after a newer query has replaced it', async () => {
    let finishOld!: (value: unknown) => void;
    const request = vi.fn((_: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      if (body.query === 'old') return new Promise<unknown>((resolve) => (finishOld = resolve));
      return Promise.resolve(page([hit('new-result')]));
    });
    const { service } = createService(request);

    const oldSearch = service.search('old');
    expect(request).toHaveBeenCalledTimes(1);
    await service.search('new');
    finishOld(page([hit('old-result')]));
    await oldSearch;

    expect(service.searchQuery.value).toBe('new');
    expect(service.matches.value.map((match) => match.itemId)).toEqual(['new-result']);
    expect(service.loading.value).toBe(false);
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
    expect(service.partial.value).toBe(true);
    await service.loadMore();
    expect(request).toHaveBeenCalledTimes(2);

    finishRefresh(page([hit('fresh')]));
    await refreshing;
    expect(service.matches.value.map(({ itemId }) => itemId)).toEqual(['fresh']);
    expect(service.nextCursor.value).toBeNull();
    expect(service.partial.value).toBe(false);
  });

  it('clears results and ignores an in-flight response when Workspace readiness is revoked', async () => {
    let finishSearch!: (value: unknown) => void;
    const request = vi.fn(() => new Promise<unknown>((resolve) => (finishSearch = resolve)));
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
    expect(request).toHaveBeenCalledTimes(1);
    expect(service.searchQuery.value).toBe('');
  });

  it('uses the shared invalid-input code for oversized history queries', async () => {
    const request = vi.fn();
    const { service } = createService(request);

    await service.search('x'.repeat(257));

    expect(request).not.toHaveBeenCalled();
    expect(service.error.value).toMatchObject({ code: 'SESSION_HISTORY_INPUT_INVALID' });
  });
});
