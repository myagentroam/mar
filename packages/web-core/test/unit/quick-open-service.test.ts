import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createQuickOpenQueryService,
  type QuickOpenTab
} from '../../src/service/quick-open-service.js';
import type { ScopedHttpService } from '../../src/service/scoped-http-service.js';
import { ApiError } from '../../src/util/api-error.js';

const services: ReturnType<typeof createQuickOpenQueryService>[] = [];
const ready = {
  state: 'READY',
  targets: [{ path: 'src/foo.ts', line: 2 }],
  references: [],
  paths: [],
  truncated: false,
  referenceTruncated: false
};
const building = { ...ready, state: 'BUILDING', targets: [] };

function fixture(initialTab: QuickOpenTab = 'SYMBOL', deadlineMs = 30_000) {
  let group: 'MAIN' | 'CHILD' | undefined;
  let query = 'foo';
  let tab = initialTab;
  let filesReady = true;
  let symbolsReady = true;
  const request = vi.fn(async (_path: string, _init?: RequestInit): Promise<unknown> => ({
    definition: building
  }));
  const service = createQuickOpenQueryService({
    canSearch: () => true,
    sessionSearch: () => (group ? { group, untitled: 'New session' } : undefined),
    query: () => query,
    tab: () => tab,
    nodeId: () => 'node',
    workspaceId: () => 'workspace',
    filesReady: () => filesReady,
    symbolsReady: () => symbolsReady,
    nodes: () => [],
    workspaceTabs: () => [],
    origin: () => 'http://localhost',
    http: { request: request as ScopedHttpService['request'] },
    deadlineMs
  });
  services.push(service);
  return {
    service,
    request,
    setGroup: (value: 'MAIN' | 'CHILD' | undefined) => {
      group = value;
      service.scheduleSearch();
    },
    setQuery: (value: string) => {
      query = value;
      service.scheduleSearch();
    },
    setTab: (value: QuickOpenTab) => {
      tab = value;
      service.scheduleSearch();
    },
    setAvailability: (files: boolean, symbols: boolean) => {
      filesReady = files;
      symbolsReady = symbols;
      service.scheduleSearch();
    }
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  services.splice(0).forEach((service) => service.dispose());
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('Quick Open progressive queries', () => {
  it('debounces one shared batch and starts applicable sources together without waiting for files', async () => {
    const { service, request, setQuery, setGroup } = fixture('ALL');
    setGroup('MAIN');
    request.mockImplementation(async (path) =>
      path.includes('symbols/definition') ? { definition: ready } : new Promise(() => {})
    );
    setQuery('f');
    await vi.advanceTimersByTimeAsync(80);
    setQuery('foo');
    await vi.advanceTimersByTimeAsync(119);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.map(([path]) => path.split('?')[0])).toContain('/api/agent-sessions');
    expect(service.symbolStatus.phase).toBe('READY');
    expect(service.fileStatus.phase).toBe('SEARCHING');
  });

  it('shows Quick Open hits immediately and replaces them once after discovery settles', async () => {
    const { service, request, setGroup } = fixture('SESSION');
    const completion = Promise.withResolvers<unknown>();
    const first = { id: 'fast', title: 'foo first', runner: 'codex', score: 700 };
    const second = { ...first, id: 'slow', title: 'foo', score: 1000 };
    request
      .mockResolvedValueOnce({ matches: [first], partial: true, pending: true, truncated: false })
      .mockReturnValueOnce(completion.promise);
    setGroup('CHILD');
    await vi.advanceTimersByTimeAsync(120);
    expect(service.sessions.value).toMatchObject([{ sessionId: 'fast' }]);
    expect(service.sessionStatus.phase).toBe('SEARCHING');
    expect(request.mock.calls[1]![0]).toContain('discovery=settle');
    expect(request.mock.calls[1]![0]).toContain('sessionGroup=CHILD');
    completion.resolve({ matches: [second, first], partial: false, truncated: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(service.sessions.value?.map(({ sessionId }) => sessionId)).toEqual(['slow', 'fast']);
    expect(service.sessionStatus).toMatchObject({ phase: 'READY', truncated: false });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps pending Session misses unconfirmed and ignores a late completion after switching groups', async () => {
    const { service, request, setGroup } = fixture('SESSION');
    const completion = Promise.withResolvers<unknown>();
    const empty = { matches: [], partial: true, truncated: false };
    request
      .mockResolvedValueOnce({ ...empty, pending: true })
      .mockReturnValueOnce(completion.promise)
      .mockResolvedValueOnce(empty);
    setGroup('MAIN');
    await vi.advanceTimersByTimeAsync(120);
    expect(service.sessionStatus.phase).toBe('SEARCHING');
    setGroup('CHILD');
    expect(request.mock.calls[1]![1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120);
    completion.resolve({ ...empty, partial: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.sessionStatus).toMatchObject({ phase: 'READY', truncated: true });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('isolates Session groups, ignores late results and preserves partial results on a failed retry', async () => {
    const { service, request, setGroup, setQuery } = fixture('SESSION');
    const main = Promise.withResolvers<unknown>();
    const match = { id: 'outside', title: 'Foo', runner: 'codex', score: 1000 };
    request
      .mockReturnValueOnce(main.promise)
      .mockResolvedValueOnce({ matches: [match], partial: true, truncated: false });
    setGroup('MAIN');
    await vi.advanceTimersByTimeAsync(120);
    setGroup('CHILD');
    expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120);
    expect(request.mock.calls[1]![0]).toContain('sessionGroup=CHILD');
    main.resolve({ matches: [], partial: false, truncated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.sessions.value).toMatchObject([
      { sessionId: 'outside', title: 'Foo', score: 1000 }
    ]);
    expect(service.sessionStatus).toMatchObject({ phase: 'READY', truncated: true });
    request.mockRejectedValueOnce(new Error('offline'));
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.sessionStatus).toMatchObject({ phase: 'FAILED', truncated: true });
    expect(service.sessions.value).toHaveLength(1);
    setQuery('');
    await vi.advanceTimersByTimeAsync(120);
    expect(service.sessions.value).toBeUndefined();
    setGroup(undefined);
    setQuery('foo');
    await vi.advanceTimersByTimeAsync(120);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('still searches long file paths without sending an invalid Session request', async () => {
    const { service, request, setGroup, setQuery } = fixture('ALL');
    request.mockResolvedValue({ files: { entries: [], truncated: false } });
    setGroup('MAIN');
    setQuery('nested/'.repeat(24) + 'index.ts');
    await vi.advanceTimersByTimeAsync(120);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toContain('/files/search');
    expect(service.sessionStatus).toMatchObject({ phase: 'READY', truncated: true });
    expect(service.fileStatus.phase).toBe('READY');
  });

  it('treats an index limit as a local notice', async () => {
    const { service, request } = fixture();
    request.mockResolvedValueOnce({
      definition: { ...building, state: 'FAILED', failureCode: 'SYMBOL_INDEX_LIMIT_EXCEEDED' }
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.symbolStatus.phase).toBe('LIMITED');
    expect(service.symbolStatus.error).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

  it('keeps revalidated hits from a capacity-limited index without polling', async () => {
    const { service, request } = fixture();
    request.mockResolvedValueOnce({
      definition: {
        ...ready,
        state: 'FAILED',
        failureCode: 'SYMBOL_INDEX_LIMIT_EXCEEDED',
        truncated: true
      }
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(2000);
    expect(service.symbolStatus.phase).toBe('LIMITED');
    expect(service.symbols.value).toMatchObject([{ path: ready.targets[0]!.path }]);
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([false, true])('uses one ready request (has definitions: %s)', async (hasDefinitions) => {
    const targets = hasDefinitions ? ready.targets : [];
    const { service, request } = fixture();
    request.mockResolvedValueOnce({
      definition: {
        ...ready,
        targets,
        references: [{ path: 'src/import.py', line: 4, column: 2, preview: 'import foo' }]
      }
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.symbols.value.map((entry) => entry.source)).toEqual([
      ...targets.map(() => 'DEFINITION'),
      'REFERENCE'
    ]);
    expect(service.symbolStatus.phase).toBe('READY');
    expect(request).toHaveBeenCalledOnce();
    expect(
      new URL(request.mock.calls[0]![0], 'http://test.local').searchParams.get('references')
    ).toBe('indexed');
  });

  it('keeps stale hits usable through a timeout without calling them truncated', async () => {
    const { service, request } = fixture('SYMBOL', 800);
    request.mockResolvedValue({ definition: { ...ready, state: 'STALE' } });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.symbolStatus.phase).toBe('SEARCHING');
    expect(service.symbolStatus.truncated).toBe(false);
    expect(service.symbols.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(service.symbolStatus.phase).toBe('TIMED_OUT');
    expect(service.symbols.value).toHaveLength(1);
  });

  it('keeps verified candidates through BUILDING and replaces them with the next verified snapshot', async () => {
    const { service, request } = fixture();
    request
      .mockResolvedValueOnce({
        definition: {
          ...ready,
          state: 'STALE',
          referenceTruncated: true,
          references: [{ path: 'src/import.py', line: 4, column: 2, preview: 'import foo' }]
        }
      })
      .mockResolvedValueOnce({ definition: building })
      .mockResolvedValueOnce({ definition: { ...ready, targets: [] } });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.symbolStatus.phase).toBe('SEARCHING');
    expect(service.symbolStatus.truncated).toBe(true);
    expect(service.symbols.value).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(service.symbolStatus.phase).toBe('SEARCHING');
    expect(service.symbols.value).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(service.symbolStatus.phase).toBe('READY');
    expect(service.symbolStatus.truncated).toBe(false);
    expect(service.symbols.value).toEqual([]);
  });

  it('retains the displayed file limit during a retry, but not after a complete replacement', async () => {
    const { service, request, setQuery } = fixture('FILE');
    request
      .mockResolvedValueOnce({
        files: {
          entries: [{ path: 'foo.ts', name: 'foo.ts', kind: 'FILE' }],
          nextCursor: 'first-page',
          truncated: true
        }
      })
      .mockResolvedValueOnce({ files: { entries: [], nextCursor: null, truncated: false } });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    setQuery('foo ');
    setQuery('foo  ');
    expect(service.files.value.map(({ path }) => path)).toEqual(['foo.ts']);
    expect(service.fileStatus.truncated).toBe(true);
    expect(service.fileCursor.value).toBe('first-page');
    await vi.advanceTimersByTimeAsync(120);
    expect(service.files.value).toEqual([]);
    expect(service.fileStatus.truncated).toBe(false);
    expect(service.fileCursor.value).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('withdraws only the disabled source when availability changes in the same scope', async () => {
    const { service, request, setAvailability } = fixture('ALL');
    request
      .mockResolvedValueOnce({
        files: { entries: [{ path: 'foo.ts', name: 'foo.ts', kind: 'FILE' }] }
      })
      .mockResolvedValueOnce({ definition: { ...ready, truncated: true } });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(300);
    expect(service.files.value).toHaveLength(1);
    expect(service.symbols.value).toHaveLength(1);

    setAvailability(true, false);
    expect(service.files.value).toHaveLength(1);
    expect(service.symbols.value).toEqual([]);
    expect(service.symbolStatus.truncated).toBe(false);
    expect(service.symbolStatus.phase).toBe('UNAVAILABLE');

    setAvailability(false, false);
    expect(service.files.value).toEqual([]);
    expect(service.fileStatus.phase).toBe('UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not mark symbols unavailable in All for a path query', () => {
    const { service, setAvailability, setQuery } = fixture('ALL');
    setAvailability(false, false);
    setQuery('src/foo.ts');
    expect(service.fileStatus.phase).toBe('UNAVAILABLE');
    expect(service.symbolStatus.phase).toBe('IDLE');
  });

  it('cancels a poll delay before another request is sent, including on disposal', async () => {
    const { service, request } = fixture();
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(request).toHaveBeenCalledTimes(1);
    const signal = request.mock.calls[0]?.[1]?.signal;
    service.dispose();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signal?.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses elapsed time rather than request counts for its foreground deadline', async () => {
    const { service, request } = fixture('SYMBOL', 700);
    request.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { definition: building };
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(request).toHaveBeenCalledTimes(1);
    expect(service.symbolStatus.phase).toBe('TIMED_OUT');
  });

  it('keeps timeout distinct from an empty result and preserves structured diagnostics', async () => {
    const { service, request } = fixture('FILE');
    const error = new ApiError(
      'NODE_REQUEST_TIMEOUT',
      'The request timed out.',
      {},
      'detail',
      'correlation'
    );
    request.mockRejectedValue(error);
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.files.value).toEqual([]);
    expect(service.fileStatus.phase).toBe('FAILED');
    expect(service.fileStatus.error).toBe(error);
  });

  it('joins nonblocking preparation and consumes authoritative scores and truncation', async () => {
    const { service, request } = fixture('FILE');
    request.mockResolvedValueOnce({
      files: { entries: [], nextCursor: null, truncated: false, indexState: 'BUILDING' }
    });
    request.mockResolvedValue({
      files: {
        entries: [
          { path: 'src/foo.ts', name: 'foo.ts', kind: 'FILE', size: 1, modifiedAt: 1, score: 999.9 }
        ],
        nextCursor: 'cursor',
        truncated: true,
        indexState: 'READY'
      }
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    expect(service.fileStatus.phase).toBe('SEARCHING');
    expect(request.mock.calls[0]?.[0]).toContain('waitForIndex=false');
    await vi.advanceTimersByTimeAsync(250);
    expect(service.files.value[0]?.score).toBe(999.9);
    expect(service.fileStatus.truncated).toBe(true);
    expect(service.fileCursor.value).toBe('cursor');
  });

  it('picks up a multi-second cold file scan within half a second of completion', async () => {
    const { service, request } = fixture('FILE');
    const start = Date.now();
    request.mockImplementation(async () => ({
      files:
        Date.now() - start < 2700
          ? { indexState: 'BUILDING', entries: [] }
          : { indexState: 'READY', entries: [{ kind: 'FILE', path: 'foo.ts', name: 'foo.ts' }] }
    }));
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(2700);
    expect(service.fileStatus.phase).toBe('SEARCHING');
    await vi.advanceTimersByTimeAsync(500);
    expect(service.files.value.map(({ path }) => path)).toEqual(['foo.ts']);
    expect(request.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('never applies late results from a previous query', async () => {
    const { service, request, setQuery } = fixture('FILE');
    let release!: (value: unknown) => void;
    request.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    request.mockResolvedValue({
      files: {
        entries: [{ path: 'bar.ts', name: 'bar.ts', kind: 'FILE', size: 1, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      }
    });
    service.scheduleSearch();
    await vi.advanceTimersByTimeAsync(120);
    setQuery('bar');
    await vi.advanceTimersByTimeAsync(120);
    release({
      files: {
        entries: [{ path: 'foo.ts', name: 'foo.ts', kind: 'FILE' }],
        nextCursor: null,
        truncated: false
      }
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.files.value.map((entry) => entry.path)).toEqual(['bar.ts']);
  });

  it.each([
    ['a qualified name', 'foo.bar'],
    ['an oversized identifier', 'a'.repeat(513)]
  ])('rejects %s in Symbol without a request', async (_label, input) => {
    const { service, request, setQuery } = fixture();
    setQuery(input);
    await vi.advanceTimersByTimeAsync(500);
    expect(request).not.toHaveBeenCalled();
    expect(service.symbolStatus.phase).toBe('INVALID');
  });
});
