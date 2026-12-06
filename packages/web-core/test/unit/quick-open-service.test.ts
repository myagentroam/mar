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
  let query = 'foo';
  let tab = initialTab;
  let filesReady = true;
  let symbolsReady = true;
  const request = vi.fn(async (_path: string, _init?: RequestInit): Promise<unknown> => ({
    definition: building
  }));
  const service = createQuickOpenQueryService({
    canSearch: () => true,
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
