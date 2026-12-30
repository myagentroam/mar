import { ApiError } from '../../src/util/api-error.js';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PersonalUsageOverview,
  PersonalUsageQuery,
  PersonalUsageRecords,
  UsageTotals
} from '@myagentroam/protocol';
import { UsageStatisticsService } from '../../src/service/usage-statistics-service.js';
import * as usageStatisticsServiceModule from '../../src/service/usage-statistics-service.js';
import UsageStatisticsSettings from '../../src/view/settings/UsageStatisticsSettings.vue';
import InteractiveUsageStatisticsSettings from '../../src/view/settings/UsageStatisticsSettings.vue?unit-render';
import ManagementPagination from '../../src/view/settings/ManagementPagination.vue';
import { MANAGEMENT_PAGE_SIZE } from '../../src/service/management-pagination-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { personalSettingsEnUS } from '../../src/i18n/personal-settings.en-US.js';
import { personalSettingsZhCN } from '../../src/i18n/personal-settings.zh-CN.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { absoluteMessageTime } from '../../src/util/time-presentation.js';
import { absoluteMessageTime as conversationTime } from '../../src/util/conversation-presentation.js';
import { cacheHitRate } from '../../src/util/usage-statistics-presentation.js';
import { flushComponent, renderComponent, textContent } from './support/component-renderer.js';

type Requester = <T>(path: string, init?: RequestInit) => Promise<T>;
type UsageRecord = PersonalUsageRecords['records'][number] & { ledgerId?: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    inputTokens: '0',
    outputTokens: '0',
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: '0',
    requests: '0',
    completeRequests: '0',
    partialRequests: '0',
    unknownRequests: '0',
    ...overrides
  };
}

function overview(overrides: Partial<PersonalUsageOverview> = {}): PersonalUsageOverview {
  return {
    asOf: 1_700_000_000_000,
    availableFrom: 1_692_224_000_000,
    firstRecordedAt: 1_699_900_000_000,
    lastReceivedAt: 1_700_000_000_000,
    last24Hours: totals({ totalTokens: '24', requests: '1', completeRequests: '1' }),
    last7Days: totals({ totalTokens: '168', requests: '7', completeRequests: '7' }),
    selected: totals({ totalTokens: '24', requests: '1', completeRequests: '1' }),
    buckets: [
      {
        from: 1_699_900_000_000,
        to: 1_700_000_000_000,
        ...totals({
          inputTokens: '10',
          outputTokens: '14',
          totalTokens: '24',
          requests: '1',
          completeRequests: '1'
        })
      }
    ],
    runners: [
      {
        key: 'mar-agent',
        label: 'MAR Agent',
        ...totals({ totalTokens: '24', requests: '1', completeRequests: '1' })
      }
    ],
    models: [
      {
        key: 'model-a',
        label: 'Model A',
        ...totals({ totalTokens: '24', requests: '1', completeRequests: '1' })
      },
      {
        key: 'model-b',
        label: 'Model B',
        ...totals({ totalTokens: '12', requests: '1', completeRequests: '1' })
      }
    ],
    coverage: 'observed-only',
    ...overrides
  };
}

function record(recordId: string, overrides: Record<string, unknown> = {}): UsageRecord {
  return {
    schemaVersion: 1,
    recordId,
    requestId: `request-${recordId}`,
    revision: 1,
    scopeId: '00000000-0000-4000-8000-000000000001',
    runner: 'mar-agent',
    sessionId: 'session-1',
    runId: 'run-1',
    requestedModel: 'model-a',
    actualModel: 'model-a',
    responseId: `response-${recordId}`,
    purpose: 'conversation',
    agentRole: 'root',
    startedAt: 1_699_999_000_000,
    endedAt: 1_700_000_000_000,
    state: 'succeeded',
    inputTokens: '10',
    outputTokens: '14',
    totalTokens: '24',
    mode: 'conversation',
    coverage: 'request',
    ...overrides
  } as UsageRecord;
}

function query(overrides: Partial<PersonalUsageQuery> = {}): PersonalUsageQuery {
  return { from: 1_699_900_000_000, to: 1_700_000_000_000, timeZone: 'UTC', ...overrides };
}

const originalLocale = localePreferenceService().locale.value;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localePreferenceService().setLocale(originalLocale);
});

describe('usage statistics service', () => {
  it('keeps the original append retry when a manual refresh also fails', async () => {
    const pending = deferred<PersonalUsageOverview>();
    const first = { records: [record('first')], total: '40', page: 1, nextCursor: null };
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, records: [record('second')], page: 2 });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({ 'x-mar-usage-metadata': 'omit' });
    await service.loadMore(true);
    const failure = service.pagination.failure.value;
    expect(failure?.page).toBe(2);
    const refresh = service.load(query({ to: Date.now() }), { reset: false });
    await service.retryPage();
    expect(request).toHaveBeenCalledTimes(5);
    pending.reject(new Error('refresh failed'));
    expect(await refresh).toBe(false);
    expect(service.pagination.failure.value).toBe(failure);
    await service.loadMore(true);
    expect(request).toHaveBeenCalledTimes(5);
    await service.retryPage();
    expect(request.mock.calls[5]?.[0]).toBe(request.mock.calls[2]?.[0]);
    expect(service.state.records.map((row) => row.recordId)).toEqual(['first', 'second']);
    expect(service.pagination.failure.value).toBeUndefined();
    service.dispose();
  });

  it('preserves the retry target when a failed refresh interrupts an append retry', async () => {
    const retry = deferred<PersonalUsageRecords>();
    const first = { records: [record('first')], total: '40', page: 1, nextCursor: null };
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockReturnValueOnce(retry.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, records: [record('second')], page: 2 });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    await service.loadMore(true);
    const pending = service.retryPage();
    expect(service.state.loadingPage).toBe(true);
    await service.load(query(), { reset: false });
    expect(request.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
    retry.resolve({ ...first, records: [record('late')], page: 2 });
    await pending;
    expect(service.state.records.map((row) => row.recordId)).toEqual(['first']);
    expect(service.pagination.failure.value?.page).toBe(2);
    await service.retryPage();
    expect(service.state.records.map((row) => row.recordId)).toEqual(['first', 'second']);
    service.dispose();
  });

  it.each([true, false])(
    'clears the old retry when replacing records (reset: %s)',
    async (reset) => {
      const first = { records: [record('first')], total: '40', page: 1, nextCursor: null };
      const replacement = deferred<PersonalUsageOverview>();
      const request = vi
        .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
        .mockResolvedValueOnce(overview())
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error('append failed'))
        .mockReturnValueOnce(replacement.promise)
        .mockResolvedValueOnce({ ...first, records: [record('replacement')] });
      const service = new UsageStatisticsService(request as Requester, vi.fn());
      await service.load(query());
      await service.loadMore(true);
      expect(service.pagination.failure.value?.page).toBe(2);
      const loading = service.load(reset ? query({ runner: 'codex' }) : query(), { reset });
      expect(service.pagination.failure.value !== undefined).toBe(!reset);
      replacement.resolve(overview());
      expect(await loading).toBe(true);
      expect(service.pagination.failure.value).toBeUndefined();
      await service.retryPage();
      expect(request).toHaveBeenCalledTimes(5);
      expect(service.state.records.map((row) => row.recordId)).toEqual(['replacement']);
      service.dispose();
    }
  );

  it('keeps a failed append paused through automatic overview refresh until explicit retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    let fail = true;
    const paths: URL[] = [];
    const request = vi.fn(async (path: string): Promise<unknown> => {
      const url = new URL(path, 'http://test');
      paths.push(url);
      if (url.pathname.endsWith('/overview')) return overview({ asOf: Date.now() });
      const page = Number(url.searchParams.get('page'));
      if (page === 2 && fail) throw new Error('offline');
      return { records: [record(`page-${page}`)], total: '40', page, nextCursor: null };
    });
    const visibility = {
      visibilityState: 'visible' as const,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    const original = query();
    await service.load(original, { rolling: true });
    service.startAutoRefresh(visibility);
    await service.loadMore(true);
    const failure = service.pagination.failure.value;
    expect(failure?.page).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths.filter((url) => url.pathname.endsWith('/overview'))).toHaveLength(2);
    expect(paths.filter((url) => url.pathname.endsWith('/records'))).toHaveLength(2);
    expect(service.pagination.failure.value).toBe(failure);
    expect(service.state.records.map((item) => item.recordId)).toEqual(['page-1']);
    expect(service.state.recordsStale).toBe(true);
    await service.loadMore(true);
    expect(paths.filter((url) => url.pathname.endsWith('/records'))).toHaveLength(2);
    fail = false;
    await service.retryPage();
    const last = paths.at(-1)!;
    expect(last.searchParams.get('page')).toBe('2');
    expect(last.searchParams.get('from')).toBe(String(original.from));
    expect(last.searchParams.get('to')).toBe(String(original.to));
    expect(service.pagination.failure.value).toBeUndefined();
    expect(service.state.records.map((item) => item.recordId)).toEqual(['page-1', 'page-2']);
    service.dispose();
  });

  it('clears the personal projection on disposal and ignores an aborted late page', async () => {
    const pending = deferred<PersonalUsageRecords>();
    let signal: AbortSignal | undefined;
    const request = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path.includes('/overview')) return overview();
      if (new URL(path, 'http://test').searchParams.get('page') === '2') {
        signal = init?.signal as AbortSignal;
        return pending.promise;
      }
      return { records: [record('first')], total: '40', page: 1, nextCursor: null };
    });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    const loading = service.loadMore();
    expect(service.state.loadingPage).toBe(true);
    service.dispose();
    expect(signal?.aborted).toBe(true);
    expect(service.state.records).toEqual([]);
    expect(service.state.total).toBe('0');
    expect(service.state.loadingPage).toBe(false);
    pending.resolve({ records: [record('late')], total: '40', page: 2, nextCursor: null });
    await loading;
    expect(service.state.records).toEqual([]);
    expect(service.pagination.failure.value).toBeUndefined();
  });

  it.each(['refresh', 'page'])(
    'clears deployment data on access denial during %s and supports recovery',
    async (action) => {
      let denied = false;
      let label = 'original';
      const request = vi.fn(async (path: string): Promise<unknown> => {
        if (denied) throw new ApiError('ADMIN_REQUIRED', 'Administrator required');
        return path.includes('/overview')
          ? overview({ users: [{ ...totals(), key: '2', label }] })
          : { records: [record('private')], total: '22', page: 1, nextCursor: null };
      });
      const service = new UsageStatisticsService(request as Requester, vi.fn(), 'admin');
      await service.load(query());
      expect(service.state.availableUsers[0]?.label).toBe('original');
      denied = true;
      if (action === 'page') await service.goToPage(2);
      else await service.load(query(), { reset: false });
      expect(service.state.overview).toBeUndefined();
      expect(service.state.retainedWindows).toBeUndefined();
      expect(service.state.records).toEqual([]);
      expect(service.state.availableUsers).toEqual([]);
      expect(service.state.availableModels).toEqual([]);
      expect(service.state.failed).toBe(true);
      denied = false;
      await service.load({ ...query(), userId: 2 });
      expect(service.state.records).toHaveLength(1);
      expect(service.state.availableUsers[0]?.label).toBe('original');
      label = 'renamed';
      await service.load({ ...query(), userId: 2 }, { reset: false });
      expect(service.state.availableUsers[0]?.label).toBe('renamed');
      service.dispose();
    }
  );

  it('honors a late access denial after the sibling request fails without clearing a newer result', async () => {
    const denied = new ApiError('ADMIN_REQUIRED', 'Administrator required');
    const page = { records: [record('private')], total: '1', page: 1, nextCursor: null };
    const request = vi.fn(async (path: string) => (path.includes('/overview') ? overview() : page));
    const service = new UsageStatisticsService(request as Requester, vi.fn(), 'admin');
    await service.load(query());
    for (const superseded of [false, true]) {
      const late = deferred<never>();
      request.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(late.promise);
      expect(await service.load(query(), { reset: false })).toBe(false);
      expect(service.state.records).toHaveLength(1);
      if (superseded) await service.load(query());
      late.reject(denied);
      await Promise.resolve();
      expect(service.state.records).toHaveLength(superseded ? 1 : 0);
      expect(service.state.failed).toBe(!superseded);
      if (!superseded) await service.load(query());
    }
    service.dispose();
  });

  it('rejects an unsafe total without exposing unvalidated records', async () => {
    let unsafe = false;
    const error = vi.fn();
    const request = vi.fn(async (path: string): Promise<unknown> => {
      if (path.includes('/overview')) return overview();
      return {
        records: [record(unsafe ? 'bad' : 'original')],
        total: unsafe ? '9007199254740992' : '1',
        page: 1,
        nextCursor: null
      };
    });
    const service = new UsageStatisticsService(request as Requester, error);
    await service.load(query());
    expect(service.state.records.map((item) => item.recordId)).toEqual(['original']);
    expect(service.state.total).toBe('1');
    unsafe = true;
    expect(await service.load(query(), { reset: false })).toBe(false);
    expect(service.state.records.map((row) => row.recordId)).toEqual(['original']);
    expect(service.state.total).toBe('1');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'USAGE_PAGE_RESPONSE_INVALID' })
    );
    service.dispose();
  });
  it('uses the real total for direct unvisited page jumps instead of discovering pages incrementally', async () => {
    const request = vi.fn(async (path: string): Promise<unknown> => {
      if (path.includes('/overview')) return overview();
      const page = Number(new URL(path, 'http://test').searchParams.get('page') ?? 1);
      return { records: [record(`page-${page}`)], total: '61', page, nextCursor: null };
    });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    expect(service.state.total).toBe('61');
    await service.goToPage(4);
    expect(service.state.page).toBe(4);
    expect(service.state.records[0]?.recordId).toBe('page-4');
    expect(service.state.total).toBe('61');
    expect(request).toHaveBeenCalledTimes(3);
    await service.goToPage(5);
    expect(request).toHaveBeenCalledTimes(3);
    service.dispose();
  });
  it('appends mobile pages once, deduplicates ledger identities and allows manual retry after a failed automatic load', async () => {
    let fail = true;
    const request = vi.fn(async (path: string): Promise<unknown> => {
      if (path.includes('/overview')) return overview();
      const page = Number(new URL(path, 'http://test').searchParams.get('page') ?? 1);
      if (page === 2 && fail) throw new Error('offline');
      return {
        records: page === 1 ? [record('first')] : [record('first'), record('second')],
        total: '21',
        page,
        nextCursor: null
      };
    });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    await service.loadMore(true);
    const calls = request.mock.calls.length;
    await service.loadMore(true);
    expect(request).toHaveBeenCalledTimes(calls);
    expect(service.state.records.map((value) => value.recordId)).toEqual(['first']);
    fail = false;
    await Promise.all([service.loadMore(), service.loadMore()]);
    expect(request).toHaveBeenCalledTimes(calls + 1);
    expect(service.state.records.map((value) => value.recordId)).toEqual(['first', 'second']);
    await service.loadMore();
    expect(request).toHaveBeenCalledTimes(calls + 1);
    await service.load(query({ runner: 'codex' }));
    expect(service.state.page).toBe(1);
    expect(service.state.records).toHaveLength(1);
    service.dispose();
  });
  it('jumps directly to a previously visited page without fetching intervening pages', async () => {
    const request = vi.fn(async (path: string): Promise<unknown> => {
      if (path.includes('/overview')) return overview();
      const page = Number(new URL(path, 'http://test').searchParams.get('page') ?? 1);
      const cursor = page === 3 ? 'third' : page === 2 ? 'second' : null;
      return {
        records: [record(cursor ?? 'first')],
        total: '60',
        nextCursor: cursor === 'third' ? null : cursor === 'second' ? 'third' : 'second'
      };
    });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    await service.goToPage(2);
    await service.goToPage(3);
    const calls = request.mock.calls.length;
    await service.goToPage(1);
    expect(request).toHaveBeenCalledTimes(calls + 1);
    expect(service.state.page).toBe(1);
    expect(service.state.records[0]?.recordId).toBe('first');
    await service.goToPage(4);
    await service.goToPage(1.5);
    expect(request).toHaveBeenCalledTimes(calls + 1);
    service.dispose();
  });
  it('cancels an in-flight automatic refresh when hidden and discards its late response', async () => {
    vi.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    const pending = deferred<PersonalUsageOverview>();
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('original')], total: '60', nextCursor: null })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ records: [record('late')], total: '60', nextCursor: null });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    service.startAutoRefresh(visibility);
    await vi.advanceTimersByTimeAsync(60_000);
    visibility.visibilityState = 'hidden';
    visibility.dispatchEvent(new Event('visibilitychange'));
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(overview());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(service.state.records[0]?.recordId).toBe('original');
    expect(request).toHaveBeenCalledTimes(4);
    expect(service.state.refreshing).toBe(false);
    service.dispose();
  });

  it('discards a late page response when filters change', async () => {
    const pending = deferred<PersonalUsageRecords>();
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('original')], total: '60', nextCursor: 'next' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('filtered')], total: '60', nextCursor: null });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    const page = service.goToPage(2);
    await service.load(query({ runner: 'codex' }));
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve({ records: [record('late')], total: '60', nextCursor: null });
    await page;
    expect(service.state.page).toBe(1);
    expect(service.state.records[0]?.recordId).toBe('filtered');
    expect(service.state.loadingPage).toBe(false);
    service.dispose();
  });

  it('navigates back with the original query, retains the page on failure, and resets on filtering', async () => {
    const request = vi.fn(async (path: string): Promise<unknown> =>
      path.includes('/overview')
        ? overview()
        : {
            records: [record(path.includes('page=2') ? 'second' : 'first')],
            total: '60',
            nextCursor: path.includes('page=2') ? null : 'next'
          }
    );
    const report = vi.fn();
    const service = new UsageStatisticsService(request as Requester, report);
    await service.load(query());
    await service.goToPage(2);
    expect(service.state.records.map((row) => row.recordId)).toEqual(['second']);
    request.mockRejectedValueOnce(new Error('page unavailable'));
    await service.goToPage(1);
    expect(service.state.page).toBe(2);
    expect(service.state.records[0]?.recordId).toBe('second');
    expect(report).not.toHaveBeenCalled();
    expect(service.pagination.failure.value?.error).toEqual(new Error('page unavailable'));
    await service.retryPage();
    expect(service.state.page).toBe(1);
    expect(request.mock.calls.at(-1)?.[0]).toContain('page=1');
    await service.goToPage(2);
    await service.load(query({ runner: 'codex' }));
    expect(service.state.page).toBe(1);
    expect(service.state.records[0]?.recordId).toBe('first');
    service.dispose();
  });

  it('refreshes rolling windows only while visible and releases the timer on disposal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(query().to);
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    let models = overview().models.slice(0, 1);
    const request = vi.fn(async (path: string): Promise<unknown> =>
      path.includes('/overview')
        ? overview({ models })
        : { records: [record('first')], total: '60', nextCursor: 'next' }
    );
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query({ purpose: 'conversation' }), { rolling: true });
    expect(service.state.availableModels).toEqual(models);
    models = overview().models;
    service.startAutoRefresh(visibility);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(4);
    expect(service.state.availableModels).toEqual(models);
    const refreshed = new URL(request.mock.calls[2]![0], 'http://test');
    expect(Number(refreshed.searchParams.get('to'))).toBe(query().to + 60_000);
    expect(Number(refreshed.searchParams.get('from'))).toBe(query().from + 60_000);
    visibility.visibilityState = 'hidden';
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(request).toHaveBeenCalledTimes(4);
    visibility.visibilityState = 'visible';
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(6);
    service.dispose();
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('keeps paginated records and their cursor query when the overview rolls forward', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(query().to);
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    const request = vi.fn(async (path: string): Promise<unknown> =>
      path.includes('/overview')
        ? overview()
        : {
            records: [record(path.includes('page=2') ? 'second' : 'first')],
            total: '60',
            nextCursor: path.includes('page=2') ? null : 'next'
          }
    );
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query(), { rolling: true });
    await service.goToPage(2);
    service.startAutoRefresh(visibility);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(4);
    expect(service.state.page).toBe(2);
    expect(service.state.records[0]?.recordId).toBe('second');
    expect(service.state.recordsStale).toBe(true);
    request.mockRejectedValueOnce(new Error('offline'));
    expect(await service.load(query({ to: Date.now() }), { reset: false })).toBe(false);
    expect(service.state.page).toBe(2);
    expect(service.state.records[0]?.recordId).toBe('second');
    expect(service.state.recordsStale).toBe(true);
    await service.goToPage(1);
    expect(request.mock.calls.at(-1)?.[0]).toContain(`to=${query().to}`);
    await service.load(query({ to: Date.now() }), { reset: false });
    expect(service.state.page).toBe(1);
    expect(service.state.recordsStale).toBe(false);
    service.dispose();
  });

  it('keeps custom windows fixed, retains data on automatic failure and backs off without error toasts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(query().to);
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    const request = vi.fn(async (path: string): Promise<unknown> =>
      path.includes('/overview')
        ? overview()
        : { records: [record('first')], total: '60', nextCursor: null }
    );
    const report = vi.fn();
    const service = new UsageStatisticsService(request as Requester, report);
    await service.load(query());
    const previousOverview = service.state.overview;
    service.startAutoRefresh(visibility);
    request.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request.mock.calls[2]?.[0]).toBe(request.mock.calls[0]?.[0]);
    expect(service.state.overview).toBe(previousOverview);
    expect(service.state.records[0]?.recordId).toBe('first');
    expect(service.state.refreshFailed).toBe(true);
    expect(report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(6);
    expect(service.state.refreshFailed).toBe(false);
    service.dispose();
  });

  it('clears the previous automatic refresh warning as soon as the purpose changes', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (path: string): Promise<unknown> =>
      path.includes('/overview') ? overview() : { records: [], total: '0', nextCursor: null }
    );
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    try {
      await service.load(query({ purpose: 'compact' }));
      service.startAutoRefresh(
        Object.assign(new EventTarget(), { visibilityState: 'visible' as const })
      );
      request.mockRejectedValueOnce(new Error('offline'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.state.refreshFailed).toBe(true);

      const loading = service.load(query({ purpose: 'conversation' }), { reset: true });
      expect(service.state.loading).toBe(true);
      expect(service.state.refreshFailed).toBe(false);
      expect(await loading).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('does not replace records when interaction starts during an automatic request', async () => {
    vi.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    const request = vi
      .fn<(path: string) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('original')], total: '60', nextCursor: null });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    const pending = deferred<PersonalUsageOverview>();
    request
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ records: [record('new')], total: '60', nextCursor: null });
    service.startAutoRefresh(visibility);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.state.records[0]?.recordId).toBe('original');
    expect(service.state.refreshing).toBe(true);
    service.setRecordsInteracting(true);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(request).toHaveBeenCalledTimes(4);
    pending.resolve(overview());
    await vi.advanceTimersByTimeAsync(0);
    expect(service.state.recordsStale).toBe(true);
    expect(service.state.records[0]?.recordId).toBe('original');
    service.dispose();
  });

  it('gives manual loads priority over an automatic request and retains the old view until success', async () => {
    vi.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState
    });
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('original')], total: '60', nextCursor: null });
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    await service.load(query());
    const pending = deferred<PersonalUsageOverview>();
    request
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ records: [record('auto')], total: '60', nextCursor: null });
    service.startAutoRefresh(visibility);
    await vi.advanceTimersByTimeAsync(60_000);
    request
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [record('manual')], total: '60', nextCursor: null });
    const manual = service.load(query(), { reset: false });
    expect(service.state.records[0]?.recordId).toBe('original');
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    await manual;
    pending.resolve(overview());
    await vi.advanceTimersByTimeAsync(0);
    expect(service.state.records[0]?.recordId).toBe('manual');
    service.dispose();
  });

  it('cancels the previous generation and ignores its late success', async () => {
    const firstOverview = deferred<PersonalUsageOverview>();
    const firstRecords = deferred<PersonalUsageRecords>();
    const secondOverview = deferred<PersonalUsageOverview>();
    const secondRecords = deferred<PersonalUsageRecords>();
    const calls: { path: string; init: RequestInit | undefined }[] = [];
    const request = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>((path, init) => {
      calls.push({ path, init });
      const generation = calls.length <= 2 ? 1 : 2;
      if (generation === 1)
        return path.includes('/overview') ? firstOverview.promise : firstRecords.promise;
      return path.includes('/overview') ? secondOverview.promise : secondRecords.promise;
    });
    const reportError = vi.fn();
    const service = new UsageStatisticsService(request as Requester, reportError);

    const oldLoad = service.load(
      query({ runner: 'codex', model: 'model/a', mode: 'work', purpose: 'conversation' })
    );
    const newLoad = service.load(query({ from: 1_699_800_000_000 }));

    expect(calls[0]?.path).toBe(
      '/api/me/usage/overview?from=1699900000000&to=1700000000000&timeZone=UTC&runner=codex&model=model%2Fa&mode=work&purpose=conversation'
    );
    expect(calls[1]?.path).toContain('/api/me/usage/records?');
    expect((calls[0]?.init?.signal as AbortSignal).aborted).toBe(true);

    secondOverview.resolve(
      overview({ selected: totals({ totalTokens: '99', requests: '2', completeRequests: '2' }) })
    );
    secondRecords.resolve({ records: [record('new')], total: '60', nextCursor: null });
    expect(await newLoad).toBe(true);
    firstOverview.resolve(
      overview({ selected: totals({ totalTokens: '1', requests: '1', completeRequests: '1' }) })
    );
    firstRecords.resolve({ records: [record('stale')], total: '60', nextCursor: 'stale' });
    expect(await oldLoad).toBe(false);

    expect(service.state.overview?.selected.totalTokens).toBe('99');
    expect(service.state.records.map((entry) => entry.recordId)).toEqual(['new']);
    expect(service.state.failed).toBe(false);
    expect(reportError).not.toHaveBeenCalled();
  });

  it.each(['conversation', 'compact'] as const)(
    'refreshes model options for explicit %s queries without merging distinct models',
    async (purpose) => {
      const fast = { key: 'model-fast', label: 'GPT-6.1-Sol Fast', ...totals() };
      const sol = { key: 'model-sol', label: 'GPT-6.1-Sol', ...totals() };
      let models = [fast];
      const request = vi.fn(async (path: string): Promise<unknown> =>
        path.includes('/overview')
          ? overview({ models })
          : { records: [], total: '0', nextCursor: null }
      );
      const service = new UsageStatisticsService(request as Requester, vi.fn());
      await service.load(query({ purpose }));
      expect(service.state.availableModels).toEqual([fast]);

      models = [sol, fast];
      await service.load(query({ purpose, from: query().to - 7 * 86_400_000 }));
      expect(service.state.overview?.models).toEqual([sol, fast]);
      expect(service.state.availableModels).toEqual([sol, fast]);

      models = [];
      await service.load(query({ purpose }));
      expect(service.state.availableModels).toEqual([]);
      service.dispose();
    }
  );

  it('replaces pages once, deduplicates by ledgerId, and keeps the unfiltered model options', async () => {
    const page = deferred<PersonalUsageRecords>();
    const request = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
    request
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({
        records: [record('first', { ledgerId: 'ledger-first' })],
        total: '60',
        nextCursor: 'cursor-1'
      })
      .mockReturnValueOnce(page.promise)
      .mockResolvedValueOnce(
        overview({ models: [{ key: 'model-a', label: 'Model A', ...totals() }] })
      )
      .mockResolvedValueOnce({ records: [record('filtered')], total: '60', nextCursor: null });
    const service = new UsageStatisticsService(request as Requester, vi.fn());

    await service.load(query({ purpose: 'conversation' }));
    expect(service.state.availableModels.map((model) => model.key)).toEqual(['model-a', 'model-b']);

    const firstMore = service.goToPage(2);
    const secondMore = service.goToPage(2);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2]?.[0]).toContain('page=2');
    page.resolve({
      records: [
        record('same', { ledgerId: 'ledger-a' }),
        record('same', { ledgerId: 'ledger-b' }),
        record('same', { ledgerId: 'ledger-b' })
      ],
      total: '60',
      nextCursor: null
    });
    await Promise.all([firstMore, secondMore]);
    expect(service.state.page).toBe(2);
    expect(service.state.records.map((entry) => (entry as UsageRecord).ledgerId)).toEqual([
      'ledger-a',
      'ledger-b'
    ]);

    await service.load(query({ runner: 'codex', purpose: 'conversation' }));
    expect(service.state.availableModels.map((model) => model.key)).toEqual(['model-a', 'model-b']);
  });

  it('reports a failed refresh, then clears the failure on the next successful load', async () => {
    const error = new Error('fixture failure');
    const request = vi
      .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
      .mockRejectedValue(error);
    const reportError = vi.fn();
    const service = new UsageStatisticsService(request as Requester, reportError);

    await service.load(query());
    expect(service.state.failed).toBe(true);
    expect(reportError).toHaveBeenCalledWith(error);

    request.mockReset();
    request
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce({ records: [], total: '60', nextCursor: null });
    await service.load(query({ from: 1_699_800_000_000 }));
    expect(service.state.failed).toBe(false);
    expect(service.state.overview).toBeDefined();
    expect(service.state.records).toEqual([]);
  });

  it('releases the active request state when disposed', async () => {
    const pending = deferred<unknown>();
    const request = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(
      () => pending.promise
    );
    const service = new UsageStatisticsService(request as Requester, vi.fn());
    const loading = service.load(query());

    service.dispose();
    expect((request.mock.calls[0]?.[1]?.signal as AbortSignal).aborted).toBe(true);
    expect(service.state.loading).toBe(false);
    expect(service.state.loadingPage).toBe(false);
    pending.resolve(overview());
    await loading;
  });
});

describe('usage statistics settings contract', () => {
  it('does not start a read after leaving during form validation', async () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('HTMLElement', class {});
    const pending = deferred<boolean>();
    const validate = vi.fn(() => pending.promise);
    const request = vi.fn();
    const view = renderComponent(InteractiveUsageStatisticsSettings, { request }, {}, { validate });
    await flushComponent();
    expect(validate).toHaveBeenCalledOnce();
    view.unmount();
    pending.resolve(true);
    await flushComponent();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['period', '7d'],
    ['runner', 'codex'],
    ['model', 'model-a'],
    ['mode', 'work'],
    ['purpose', 'compact']
  ])('keeps only same-purpose totals on %s change', async (field, value) => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('HTMLElement', class {});
    const pendingOverview = deferred<PersonalUsageOverview>();
    const pendingRecords = deferred<PersonalUsageRecords>();
    const requestMock = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(
      async (path: string) =>
        path.includes('/overview')
          ? overview()
          : { records: [], total: '0', page: 1, nextCursor: null }
    );
    const request: Requester = async <T>(path: string, init?: RequestInit) =>
      (await requestMock(path, init)) as T;
    const service = new UsageStatisticsService(request, vi.fn());
    vi.spyOn(service, 'startAutoRefresh').mockImplementation(() => undefined);
    vi.spyOn(usageStatisticsServiceModule, 'UsageStatisticsService').mockImplementation(
      function () {
        return service;
      }
    );
    const view = renderComponent(InteractiveUsageStatisticsSettings, { request });
    const table = () => view.findAll('MarTable').find((node) => node.props.class === 'records')!;
    const refreshButton = () => view.findAll('MarButton').find((node) => node.props['onClick'])!;
    try {
      await flushComponent();
      expect(table().props['aria-busy']).toBe(false);
      requestMock.mockImplementation((path: string) =>
        path.includes('/overview') ? pendingOverview.promise : pendingRecords.promise
      );
      const changeFilter = () => {
        if (field === 'purpose') {
          const radios = view.findAll('input').filter((node) => node.props['type'] === 'radio');
          const option = radios.find((node) => node.props['value'] === value)!;
          const target = option.props['checked']
            ? radios.find((node) => node.props['value'] === 'title')!
            : option;
          (target.props['onChange'] as () => void)();
          return;
        }
        const control =
          view.findAll('MarSelect')[['period', 'runner', 'model', 'mode'].indexOf(field)]!;
        (control.props['onUpdate:modelValue'] as (value: string) => void)(value);
        (control.props['onChange'] as () => void)();
      };
      changeFilter();
      await flushComponent();
      expect(service.state.loading).toBe(true);
      expect(table().props['aria-busy']).toBe(true);
      expect(refreshButton().props['loading']).not.toBe(true);
      expect(refreshButton().props['disabled']).toBe(true);
      expect(
        view.findAll('section').filter((node) => node.props.class === 'overview-cell')
      ).toHaveLength(2);
      expect(service.state.overview).toBeUndefined();
      expect(service.state.retainedWindows).toEqual(
        field === 'purpose'
          ? undefined
          : { last24Hours: overview().last24Hours, last7Days: overview().last7Days }
      );
      expect(
        view.findAll('strong').filter((node) => node.props.class === 'usage-total-count')
      ).toHaveLength(field === 'purpose' ? 0 : 2);
      pendingOverview.resolve(overview());
      await flushComponent();
      expect(table().props['aria-busy']).toBe(true);
      pendingRecords.resolve({
        records: [record('retained')],
        total: '1',
        page: 1,
        nextCursor: null
      });
      await flushComponent();
      expect(table().props['aria-busy']).toBe(false);

      const failedRead = deferred<PersonalUsageOverview>();
      requestMock.mockImplementation(() => failedRead.promise);
      (refreshButton().props['onClick'] as () => void)();
      await flushComponent();
      expect(service.state.overview).toBeDefined();
      expect(table().props['aria-busy']).toBe(true);
      expect(table().props.data).toHaveLength(1);
      expect(refreshButton().props['loading']).toBe(true);
      expect(refreshButton().props['disabled']).toBe(true);
      failedRead.reject(new Error('Usage unavailable'));
      await flushComponent();
      expect(table().props['aria-busy']).toBe(false);
      expect(table().props.data).toEqual([record('retained')]);
      expect(refreshButton().props['loading']).toBe(false);
      expect(refreshButton().props['disabled']).toBe(false);

      const failedFilter = deferred<PersonalUsageOverview>();
      requestMock.mockImplementation(() => failedFilter.promise);
      changeFilter();
      await flushComponent();
      expect(table().props['aria-busy']).toBe(true);
      failedFilter.reject(new Error('Usage unavailable'));
      await flushComponent();
      const retry = () =>
        view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === i18n.global.t('common.retry'));
      expect(retry()).toBeDefined();
      expect(table().props.data).toEqual([]);
      expect(service.state.total).toBe('0');
      expect(service.state.overview).toBeUndefined();
      expect(table().props['aria-busy']).toBe(false);
      expect(refreshButton().props['disabled']).toBe(false);
      requestMock.mockImplementation(async (path) =>
        path.includes('/overview')
          ? overview()
          : { records: [record('recovered')], total: '1', page: 1, nextCursor: null }
      );
      await (retry()!.props['onClick'] as () => Promise<void>)();
      await flushComponent();
      expect(retry()).toBeUndefined();
      expect(table().props.data).toEqual([record('recovered')]);
    } finally {
      view.unmount();
    }
  });

  it.each(['en-US', 'zh-CN'] as const)('renders missing usage as zero in %s', async (locale) => {
    localePreferenceService().setLocale(locale);
    const request = vi.fn();
    const service = new UsageStatisticsService(request, vi.fn());
    service.state.overview = overview();
    vi.spyOn(usageStatisticsServiceModule, 'UsageStatisticsService').mockImplementation(
      function () {
        return service;
      }
    );
    const app = createSSRApp({ render: () => h(UsageStatisticsSettings, { request }) });
    // Tooltip layout is browser-only; SSR has no tooltip output.
    app.directive('tooltip', {});
    app.use(i18n);
    const html = await renderToString(app);
    const summary = html.match(/<div class="section-heading"[^>]*>([\s\S]*?)<\/div>/u)?.[1];
    expect(summary).toBeDefined();
    expect(summary).toContain('0 (0%)');
    expect(summary).not.toContain(commonMessages[locale].usageStatistics.unknown);
  });

  it.each([
    ['1', '3', '33.3%'],
    ['1', '16', '6.3%'],
    ['0', '100', '0%'],
    ['100', '100', '100%'],
    ['225179981368524828086419725308641972', '900719925474099312345678901234567890', '25%'],
    [null, '100', '0%'],
    ['1', undefined, '0%'],
    ['0', '0', '0%'],
    [undefined, undefined, '0%']
  ])('formats cache hit rate from exact known counters: %s / %s', (cache, input, expected) => {
    for (const locale of ['en-US', 'zh-CN'])
      expect(cacheHitRate(cache, input, locale)).toBe(expected);
  });
  it('shares the full-year, 24-hour local timestamp with conversation messages in both locales', () => {
    expect(conversationTime).toBe(absoluteMessageTime);
    for (const locale of ['en-US', 'zh-CN'] as const) {
      localePreferenceService().setLocale(locale);
      const date = new Date(2026, 9, 14, 9, 4, 3);
      expect(absoluteMessageTime(date.getTime())).toBe('2026-10-14 09:04:03');
      expect(absoluteMessageTime(new Date(2026, 0, 2, 0, 0, 0).getTime())).toBe(
        '2026-01-02 00:00:00'
      );
    }
  });
  it.each([
    {
      props: { total: 41 },
      total: true,
      pages: Math.ceil(41 / MANAGEMENT_PAGE_SIZE),
      disabled: false
    },
    {
      props: { total: 41, mobile: true, mobileVisibleCount: 20, hasMore: true },
      total: false,
      pages: 0,
      disabled: false
    },
    {
      props: { page: 2, pageSize: 20, total: 61, loading: true },
      total: true,
      pages: 4,
      disabled: true
    },
    {
      props: { page: 2, pageSize: 20, total: 61, hasMore: true },
      total: true,
      pages: 4,
      disabled: false
    },
    {
      props: { page: 2, pageSize: 20, total: 40, hasMore: false, loading: true },
      total: true,
      pages: 2,
      disabled: true
    }
  ])(
    'renders the shared management pager with real page totals: $props',
    async ({ props, total, pages, disabled }) => {
      const app = createSSRApp({
        render: () =>
          h(ManagementPagination, {
            page: 1,
            mobile: false,
            mobileVisibleCount: 0,
            hasMore: false,
            ...props
          })
      });
      app.directive('tooltip', {});
      app.use(i18n);
      const html = await renderToString(app);
      expect(html.includes('mar-ui-pagination__total')).toBe(total);
      expect(
        html.match(/<button\b[^>]*class="[^"]*\bmar-ui-pagination__page\b[^"]*"/gu)?.length ?? 0
      ).toBe(pages);
      const next = html.match(
        /<button\b[^>]*class="[^"]*mar-ui-pagination__next[^"]*"[^>]*>/u
      )?.[0];
      if (pages === 0) {
        expect(next).toBeUndefined();
        expect(html).toContain('management-mobile-status');
        expect(html).not.toContain('<button');
        return;
      }
      expect(next).toBeDefined();
      expect(/\sdisabled(?:[\s=>])|aria-disabled="true"/u.test(next!)).toBe(disabled);
    }
  );
  it.each(['en-US', 'zh-CN'] as const)(
    'renders independent overview windows, reactive model choices and accessible records in %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      vi.stubGlobal('document', {});
      vi.stubGlobal('HTMLElement', class {});
      const request = vi.fn();
      const service = new UsageStatisticsService(request, vi.fn());
      vi.spyOn(service, 'load').mockResolvedValue(true);
      vi.spyOn(service, 'startAutoRefresh').mockImplementation(() => undefined);
      Object.assign(service.state, {
        overview: overview({
          last24Hours: totals({ inputTokens: '41' }),
          last7Days: totals({ inputTokens: '73' }),
          selected: totals({ inputTokens: '5' })
        }),
        availableModels: [
          { ...overview().models[0]!, key: 'initial-model', label: 'Initial choice' }
        ]
      });
      service.pagination.replace({
        items: [
          record('shared-record', { ledgerId: 'ledger-one', state: 'failed' }),
          record('shared-record', { ledgerId: 'ledger-two', state: 'succeeded' })
        ],
        page: 1,
        pageSize: 20,
        total: 2,
        hasMore: false
      });
      vi.spyOn(usageStatisticsServiceModule, 'UsageStatisticsService').mockImplementation(
        function () {
          return service;
        }
      );
      const view = renderComponent(InteractiveUsageStatisticsSettings, { request });
      try {
        await flushComponent();
        expect(view.findAll('MarSelect')[0]?.props['modelValue']).toBe('24h');
        const cards = view
          .findAll('section')
          .filter((node) => node.props['class'] === 'overview-cell');
        expect(cards.map(textContent)).toEqual([
          expect.stringContaining(commonMessages[locale].usageStatistics.last24Hours),
          expect.stringContaining(commonMessages[locale].usageStatistics.last7Days)
        ]);
        expect(textContent(cards[0]!)).toContain('41');
        expect(textContent(cards[1]!)).toContain('73');
        expect(view.findAll('MarOption').map((node) => node.props['value'])).toContain(
          'initial-model'
        );
        service.state.availableModels = [];
        service.state.overview = overview({
          models: [{ ...overview().models[0]!, key: 'fallback-model', label: 'Fallback choice' }]
        });
        await flushComponent();
        const choices = view.findAll('MarOption').map((node) => node.props['value']);
        expect(choices).toContain('fallback-model');
        expect(choices).not.toContain('initial-model');
        const statuses = view.findAll('MarTag').filter((node) => node.props['role'] === 'status');
        expect(statuses.map((node) => node.props['aria-label'])).toEqual([
          commonMessages[locale].usageStatistics.states.failed,
          commonMessages[locale].usageStatistics.states.succeeded
        ]);
        expect(statuses.map((node) => node.props['type'])).toEqual(['danger', 'info']);
        service.pagination.replace({
          items: [
            record('running', { state: 'running' }),
            record('cancelled', { state: 'cancelled' }),
            record('interrupted', { state: 'interrupted' })
          ],
          page: 1,
          pageSize: 20,
          total: 3,
          hasMore: false
        });
        await flushComponent();
        expect(
          view
            .findAll('MarTag')
            .filter((node) => node.props['role'] === 'status')
            .map((node) => node.props['type'])
        ).toEqual(['primary', 'info', 'warning']);
        service.pagination.replace({
          items: [
            record('shared-record', { ledgerId: 'ledger-one', state: 'failed' }),
            record('shared-record', { ledgerId: 'ledger-two', state: 'succeeded' })
          ],
          page: 1,
          pageSize: 20,
          total: 2,
          hasMore: false
        });
        await flushComponent();
        expect(
          view.findAll('svg').find((node) => node.props['role'] === 'group')?.props['aria-label']
        ).toBe(commonMessages[locale].usageStatistics.trend);
        const tables = view.findAll('MarTable');
        expect(tables).toHaveLength(1);
        const key = tables[0]!.props['row-key'] as (record: UsageRecord) => string;
        expect(service.state.records.map(key)).toEqual(['ledger-one', 'ledger-two']);
        expect(key(record('legacy-record'))).toBe('legacy-record');
      } finally {
        view.unmount();
      }
    }
  );

  it.each(['en-US', 'zh-CN'] as const)(
    'renders the public settings shell in %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const request = vi.fn();
      const app = createSSRApp({ render: () => h(UsageStatisticsSettings, { request }) });
      app.directive('tooltip', {});
      app.use(i18n);
      const html = await renderToString(app);

      expect(html).toContain(commonMessages[locale].usageStatistics.title);
      expect(html).toContain(locale === 'en-US' ? 'Usage statistics' : '用量统计');
      expect(html).toContain(
        locale === 'en-US' ? 'Agent usage for the current account' : '当前账号的 Agent 用量'
      );
      expect(html).not.toContain(locale === 'en-US' ? 'About these statistics' : '统计说明');
      expect(html).toContain(commonMessages[locale].usageStatistics.range);
      expect(html.replace(/<!--[\s\S]*?-->/gu, '')).toMatch(
        /class="mar-ui-form-item__label"[^>]*>Agent<\//u
      );
      expect(html).toMatch(/<[^>]+role="combobox"[^>]*aria-label="Agent"/u);
      const refreshButton = html.match(/<button\b[\s\S]*?<\/button>/u)?.[0];
      expect(refreshButton).toContain('<svg');
      expect(refreshButton).toContain(
        `aria-label="${commonMessages[locale].usageStatistics.refresh}"`
      );
      expect(request).not.toHaveBeenCalled();
    }
  );

  it.each(['en-US', 'zh-CN'] as const)(
    'renders Agent usage labels and category-only chart legends with cache totals in %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const request = vi.fn();
      const service = new UsageStatisticsService(request, vi.fn());
      service.state.overview = overview({
        selected: totals({
          inputTokens: '1000',
          cacheReadTokens: '750',
          outputTokens: '200',
          totalTokens: '1200',
          requests: '1'
        })
      });
      vi.spyOn(usageStatisticsServiceModule, 'UsageStatisticsService').mockImplementation(
        function () {
          return service;
        }
      );
      const app = createSSRApp({ render: () => h(UsageStatisticsSettings, { request }) });
      app.directive('tooltip', {});
      app.use(i18n);
      const html = await renderToString(app);
      const headers = html.match(/<th\b[^>]*>[\s\S]*?<\/th>/gu) ?? [];
      expect(headers.map((header) => header.replace(/<[^>]*>/gu, ''))).toContain('Agent');
      expect(html).toContain(`>${locale === 'en-US' ? 'By Agent' : '按 Agent'}</h4>`);
      const legend = html.match(/<div class="legend"[^>]*>([\s\S]*?)<\/div>/u)?.[1];
      expect(legend).toBeDefined();
      const legendText = legend!.replace(/<[^>]*>/gu, '');
      for (const category of ['input', 'cache', 'output'] as const) {
        expect(legendText).toContain(commonMessages[locale].usageStatistics[category]);
      }
      expect(legendText).not.toMatch(/[\d%]/u);
      const summary = html.match(/<div class="section-heading"[^>]*>([\s\S]*?)<\/div>/u)?.[1];
      expect(summary).toBeDefined();
      expect(summary).toContain('750 (75%)');
      expect(request).not.toHaveBeenCalled();
      service.dispose();
    }
  );

  it('keeps every usage statistics message key and placeholder aligned across locales', () => {
    const leaves = (value: unknown, prefix = ''): [string, string][] => {
      if (typeof value === 'string') return [[prefix, value]];
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
        leaves(child, prefix ? `${prefix}.${key}` : key)
      );
    };
    const zh = leaves(personalSettingsZhCN.usageStatistics);
    const en = leaves(personalSettingsEnUS.usageStatistics);
    expect(zh.map(([key]) => key)).toEqual(en.map(([key]) => key));
    for (const [key, value] of zh) {
      const english = en.find(([candidate]) => candidate === key)?.[1];
      expect(value, `zh-CN ${key}`).not.toBe('');
      expect(english, `en-US ${key}`).toBeTypeOf('string');
      expect(value.match(/\{[^}]+\}/gu) ?? [], `zh-CN ${key} placeholders`).toEqual(
        english?.match(/\{[^}]+\}/gu) ?? []
      );
    }
  });
});
