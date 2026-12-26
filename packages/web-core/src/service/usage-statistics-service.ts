import { computed, reactive } from 'vue';
import type {
  PersonalUsageOverview,
  AdminUsageQuery,
  PersonalUsageRecords
} from '@myagentroam/protocol';
import { ApiError } from '../util/api-error.js';
import { AuthenticationContextChangedError } from './workbench-http-service.js';
import { createManagementPageService } from './management-page-service.js';

const REFRESH_INTERVAL = 60_000;

/** Owns request cancellation, paging and the short-lived usage projection. */
export class UsageStatisticsService {
  readonly pagination = createManagementPageService<PersonalUsageRecords['records'][number]>({
    context: () => JSON.stringify(this.recordsQuery ?? null),
    key: recordIdentity,
    reloadOnViewportChange: false,
    read: async (page) => {
      if (!this.recordsQuery) throw new Error('USAGE_QUERY_INVALID');
      const generation = this.begin();
      try {
        const result = await this.request<PersonalUsageRecords>(
          this.path('records', this.recordsQuery, page),
          { signal: this.abort!.signal, cache: 'no-store' }
        );
        return usagePage(result, page);
      } catch (error) {
        if (generation === this.generation && this.clearDeniedAccess(error))
          this.reportError(error);
        throw error;
      }
    }
  });
  readonly state = reactive({
    loading: false,
    loadingPage: computed(() => this.pagination.loading.value),
    refreshing: false,
    failed: false,
    refreshFailed: false,
    recordsStale: false,
    page: computed(() => this.pagination.page.value),
    total: computed(() => String(this.pagination.total.value)),
    overview: undefined as PersonalUsageOverview | undefined,
    retainedWindows: undefined as
      Pick<PersonalUsageOverview, 'last24Hours' | 'last7Days'> | undefined,
    records: computed(() => this.pagination.items.value),
    availableUsers: [] as PersonalUsageOverview['models'],
    availableModels: [] as PersonalUsageOverview['models']
  });
  private generation = 0;
  private abort: AbortController | undefined;
  private query: AdminUsageQuery | undefined;
  private recordsQuery: AdminUsageQuery | undefined;
  private rollingWindow: number | undefined;
  private interacting = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private visibility:
    Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined;
  private nextRefreshAt = 0;
  private failures = 0;
  constructor(
    private readonly request: <T>(path: string, init?: RequestInit) => Promise<T>,
    private readonly reportError: (error: unknown) => void,
    private readonly scope: 'me' | 'admin' = 'me'
  ) {}
  async load(
    query: AdminUsageQuery,
    options: { reset?: boolean; rolling?: boolean } = {}
  ): Promise<boolean> {
    this.pagination.invalidate(options.reset !== false);
    if (options.reset !== false) {
      // Only the two purpose-wide windows survive a change of filters.
      if (query.purpose !== this.query?.purpose) this.state.retainedWindows = undefined;
      else if (this.state.overview) {
        const { last24Hours, last7Days } = this.state.overview;
        this.state.retainedWindows = { last24Hours, last7Days };
      }
      this.interacting = false;
      this.state.overview = undefined;
      this.state.refreshFailed = false;
      this.state.recordsStale = false;
      this.recordsQuery = undefined;
    }
    const generation = this.begin();
    this.query = { ...query };
    this.rollingWindow = options.rolling ? query.to - query.from : undefined;
    this.state.loading = true;
    this.state.failed = false;
    return await this.readOverview(query, generation, false);
  }

  startAutoRefresh(
    visibility: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  ): void {
    this.visibility?.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.visibility = visibility;
    visibility.addEventListener('visibilitychange', this.onVisibilityChange);
    if (!this.nextRefreshAt) this.nextRefreshAt = Date.now() + REFRESH_INTERVAL;
    this.schedule();
  }

  setRecordsInteracting(value: boolean): void {
    this.interacting = value;
  }

  private get preserveRecords(): boolean {
    return (
      this.recordsQuery !== undefined &&
      (this.state.page > 1 ||
        this.interacting ||
        this.state.recordsStale ||
        this.pagination.failure.value !== undefined)
    );
  }

  private async readOverview(
    query: AdminUsageQuery,
    generation: number,
    automatic: boolean
  ): Promise<boolean> {
    const preserve = automatic && this.preserveRecords;
    // Promise.all only reports the first failure; either response can revoke access.
    let denied = false;
    const checkAccess = (error: unknown): never => {
      if (generation === this.generation && !denied) denied = this.clearDeniedAccess(error);
      throw error;
    };
    try {
      const init: RequestInit = {
        signal: this.abort!.signal,
        cache: 'no-store',
        ...(automatic ? { priority: 'low' } : {})
      };
      const [overview, records] = await Promise.all([
        this.request<PersonalUsageOverview>(this.path('overview', query), {
          ...init,
          headers: { 'x-mar-usage-metadata': 'omit' }
        }).catch(checkAccess),
        preserve
          ? Promise.resolve(undefined)
          : this.request<PersonalUsageRecords>(this.path('records', query), init).catch(checkAccess)
      ]);
      if (generation !== this.generation) return false;
      const nextPage =
        records && (!automatic || !this.preserveRecords) ? usagePage(records, 1) : undefined;
      this.state.overview = overview;
      this.state.retainedWindows = undefined;
      if (nextPage) {
        this.recordsQuery = { ...query };
        this.pagination.replace(nextPage);
        this.state.recordsStale = false;
      } else {
        this.state.recordsStale = true;
      }
      if (overview.users) {
        if (query.userId === undefined || !this.state.availableUsers.length)
          this.state.availableUsers = overview.users;
        else {
          const selected = overview.users[0];
          if (selected)
            this.state.availableUsers = this.state.availableUsers.map((user) =>
              user.key === selected.key ? selected : user
            );
        }
      }
      if (this.state.availableModels.length === 0 || this.isUnfiltered(query))
        this.state.availableModels = overview.models;
      this.state.failed = false;
      this.state.refreshFailed = false;
      this.failures = 0;
      return true;
    } catch (error) {
      if (generation !== this.generation) return false;
      this.abort?.abort();
      this.state.failed = true;
      this.state.refreshFailed = automatic && !denied;
      this.failures++;
      // A scope change already cleared the old page in load(). A failed refresh
      // must keep the last validated page and its original pagination query together.
      if (!automatic) this.reportError(error);
      return false;
    } finally {
      if (generation === this.generation) {
        this.state.loading = false;
        this.state.refreshing = false;
        this.nextRefreshAt =
          Date.now() + Math.min(300_000, REFRESH_INTERVAL * 2 ** Math.min(this.failures, 3));
        this.schedule();
      }
    }
  }

  async goToPage(page: number): Promise<void> {
    if (
      !this.recordsQuery ||
      this.state.loading ||
      this.state.loadingPage ||
      page < 1 ||
      page > Math.ceil(Number(this.state.total) / 20)
    )
      return;
    await this.pagination.setPage(page);
    this.schedule();
  }

  async loadMore(automatic = false): Promise<void> {
    if (!this.recordsQuery || this.state.loading) return;
    await this.pagination.loadMore(automatic);
    this.schedule();
  }

  async retryPage(): Promise<void> {
    if (this.state.loading) return;
    await this.pagination.retry();
    this.schedule();
  }

  // Transient errors retain the last good projection. An access denial must not.
  private clearDeniedAccess(error: unknown): boolean {
    if (
      this.scope !== 'admin' ||
      !(
        error instanceof AuthenticationContextChangedError ||
        (error instanceof ApiError &&
          [
            'ADMIN_REQUIRED',
            'UNAUTHENTICATED',
            'PASSWORD_CHANGE_REQUIRED',
            'REQUEST_FAILED_401',
            'REQUEST_FAILED_403'
          ].includes(error.code))
      )
    )
      return false;
    this.pagination.invalidate(true);
    this.recordsQuery = undefined;
    this.state.overview = undefined;
    this.state.retainedWindows = undefined;
    this.state.availableModels = [];
    this.state.availableUsers = [];
    this.state.recordsStale = false;
    this.state.refreshFailed = false;
    this.state.failed = true;
    return true;
  }

  private begin(): number {
    this.clearTimer();
    this.abort?.abort();
    this.abort = new AbortController();
    this.state.loading = false;
    this.state.refreshing = false;
    return ++this.generation;
  }

  private readonly onVisibilityChange = (): void => {
    this.clearTimer();
    if (this.visibility?.visibilityState !== 'visible' && this.state.refreshing) {
      this.generation++;
      this.abort?.abort();
      this.state.refreshing = false;
    }
    this.schedule();
  };

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.clearTimer();
    if (
      this.visibility?.visibilityState !== 'visible' ||
      !this.query ||
      this.state.loading ||
      this.state.loadingPage ||
      this.state.refreshing
    )
      return;
    this.timer = setTimeout(
      () => {
        const query = { ...this.query! };
        if (this.rollingWindow !== undefined) {
          query.to = Date.now();
          query.from = query.to - this.rollingWindow;
        }
        const generation = this.begin();
        this.state.refreshing = true;
        void this.readOverview(query, generation, true);
      },
      Math.max(0, this.nextRefreshAt - Date.now())
    );
  }

  dispose(): void {
    this.clearTimer();
    this.visibility?.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.visibility = undefined;
    this.generation++;
    this.abort?.abort();
    this.query = undefined;
    this.recordsQuery = undefined;
    this.pagination.dispose();
    this.state.loading = false;
    this.state.refreshing = false;
    this.state.overview = undefined;
    this.state.retainedWindows = undefined;
    this.state.availableModels = [];
    this.state.availableUsers = [];
  }
  private path(kind: string, query: AdminUsageQuery, page = 1): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) params.set(key, String(value));
    if (kind === 'records') params.set('page', String(page));
    return `/api/${this.scope}/usage/${kind}?${params}`;
  }
  private isUnfiltered(query: AdminUsageQuery): boolean {
    return (
      query.userId === undefined &&
      query.runner === undefined &&
      query.model === undefined &&
      query.mode === undefined
    );
  }
}

function usagePage(result: PersonalUsageRecords, requestedPage: number) {
  if (!/^(0|[1-9]\d*)$/u.test(result.total)) throw new Error('USAGE_PAGE_RESPONSE_INVALID');
  const total = Number(result.total);
  const page = result.page ?? requestedPage;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(page) || page < 1)
    throw new Error('USAGE_PAGE_RESPONSE_INVALID');
  return {
    items: result.records,
    page,
    pageSize: 20,
    total,
    hasMore: BigInt(page) * 20n < BigInt(result.total)
  };
}

function recordIdentity(record: { recordId: string; ledgerId?: string }): string {
  return record.ledgerId ?? record.recordId;
}
