import type { NodeAgentSession } from '../session/contracts.js';
import { nodeLog } from '../operational.js';
import type { SessionGroup } from '@myagentroam/protocol';
import { settleWithin } from '../session/runner-native-session-parsers.js';

const WATCH_INTERVAL_MS = 30_000;
const CACHE_TTL_MS = 15_000;
const SEARCH_DISCOVERY_BUDGET_MS = 5_000;
const QUICK_OPEN_PREVIEW_MS = 250;

export interface WorkspaceSessionServiceOptions {
  discover: (
    workspaceId: string,
    onRunnerDiscovered: (
      runner: NodeAgentSession['runner'],
      sessions: readonly NodeAgentSession[]
    ) => void,
    signal: AbortSignal,
    markIncomplete: () => void
  ) => Promise<readonly NodeAgentSession[]>;
  listPage: (workspaceId: string, sessionGroup?: SessionGroup) => Promise<unknown>;
  active: (workspaceId: string) => boolean;
  invalidate: (workspaceId: string) => void;
}

/** Owns native discovery caches, periodic observation and internal page/discovery admission.
 * Cancels owned discovery generations before joining reads; Runner execution remains with the Runner.
 */
export class WorkspaceSessionService {
  private accepting = true;
  private readonly pageReads = new Set<Promise<unknown>>();
  private readonly discoveryReads = new Map<
    Promise<readonly NodeAgentSession[]>,
    AbortController
  >();
  private readonly cacheGenerations = new Map<string, symbol>();
  private readonly initialReads = new Map<string, Promise<readonly NodeAgentSession[]>>();
  private readonly incompleteDiscoveries = new Set<string>();
  // Presence marks incomplete coverage. The deadline only throttles incremental
  // title queries: ordinary refreshes and fresh history searches may retry now.
  private readonly partialDiscoveries = new Map<string, number>();
  private readonly staleDiscoveries = new Set<string>();

  private readonly sessionWatchTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessionWatchSignatures = new Map<string, string>();
  private readonly sessionWatchReads = new Map<string, Promise<void>>();
  private readonly sessionCache = new Map<
    string,
    { readonly sessions: readonly NodeAgentSession[]; readonly expiresAt: number }
  >();
  private readonly sessionCacheReads = new Map<string, Promise<readonly NodeAgentSession[]>>();

  constructor(private readonly options: WorkspaceSessionServiceOptions) {}

  async listPage(workspaceId: string, sessionGroup?: SessionGroup): Promise<unknown> {
    if (!this.accepting) throw new Error('NODE_STOPPED');
    const read = this.options.listPage(workspaceId, sessionGroup);
    this.pageReads.add(read);
    try {
      return await read;
    } finally {
      this.pageReads.delete(read);
    }
  }

  resume(): void {
    this.accepting = true;
  }

  async stop(): Promise<void> {
    this.accepting = false;
    for (const controller of this.discoveryReads.values())
      controller.abort(new Error('NODE_STOPPED'));
    for (const id of this.sessionWatchTimers.keys()) this.stopWatch(id);
    await Promise.allSettled([...this.pageReads, ...this.sessionWatchReads.values()]);
    // Retired cache generations also remain owned until their cancellable projections settle.
    await Promise.allSettled([...this.discoveryReads.keys()]);
  }

  cachedSnapshot(workspaceId: string): readonly NodeAgentSession[] {
    return this.sessionCache.get(workspaceId)?.sessions ?? [];
  }

  /** Search needs coverage status, not the early snapshot used to render the catalog. */
  async searchSnapshot(
    workspaceId: string,
    mode: 'start' | 'continue' | 'quick-open' | 'quick-open-settle' = 'start'
  ): Promise<{
    sessions: readonly NodeAgentSession[];
    partial: boolean;
    pending?: true;
  }> {
    if (!this.accepting) throw new Error('NODE_STOPPED');
    // The follow-up may race completion, failure or invalidation. It can join an
    // existing read or use its published result, but must never start a scan.
    const settling = mode === 'quick-open-settle';
    if (settling && !this.sessionCacheReads.has(workspaceId)) {
      const cached = this.sessionCache.get(workspaceId);
      return {
        sessions: cached?.sessions ?? [],
        partial:
          !cached || cached.expiresAt <= Date.now() || this.partialDiscoveries.has(workspaceId)
      };
    }
    if (
      mode === 'quick-open' &&
      !this.sessionCacheReads.has(workspaceId) &&
      (this.partialDiscoveries.get(workspaceId) ?? 0) > Date.now()
    )
      return { sessions: this.cachedSnapshot(workspaceId), partial: true };
    try {
      const read = this.readCache(workspaceId, 'complete', mode === 'start');
      const generation = this.cacheGenerations.get(workspaceId);
      // Split the existing wait budget only for interactive title searches.
      const budget =
        mode === 'quick-open'
          ? QUICK_OPEN_PREVIEW_MS
          : settling
            ? SEARCH_DISCOVERY_BUDGET_MS - QUICK_OPEN_PREVIEW_MS
            : SEARCH_DISCOVERY_BUDGET_MS;
      const sessions = await settleWithin(read, budget);
      // An invalidated read cannot borrow the replacement generation's coverage.
      if (this.cacheGenerations.get(workspaceId) === generation) {
        if (sessions !== undefined)
          return { sessions, partial: this.partialDiscoveries.has(workspaceId) };
        if (mode === 'quick-open' && this.sessionCacheReads.has(workspaceId))
          return { sessions: this.cachedSnapshot(workspaceId), partial: true, pending: true };
      }
    } catch {
      // A Runner can fail discovery after another Runner has published a usable batch.
    }
    return { sessions: this.cachedSnapshot(workspaceId), partial: true };
  }

  ensureWatch(workspaceId: string): void {
    if (!this.accepting) return;
    if (this.sessionWatchTimers.has(workspaceId) || this.sessionWatchReads.has(workspaceId)) return;
    void this.runWatchCycle(workspaceId);
  }

  stopWatch(workspaceId: string): void {
    const timer = this.sessionWatchTimers.get(workspaceId);
    if (timer !== undefined) clearTimeout(timer);
    this.sessionWatchTimers.delete(workspaceId);
    this.sessionWatchSignatures.delete(workspaceId);
  }

  discoveryPending(workspaceId: string): boolean {
    // Partial cold batches still await native identity confirmation for the remaining Runners.
    return this.incompleteDiscoveries.has(workspaceId);
  }

  cached(workspaceId: string): Promise<readonly NodeAgentSession[]> {
    return this.readCache(workspaceId, 'initial');
  }

  private async readCache(
    workspaceId: string,
    readiness: 'initial' | 'complete',
    retryPartial = false
  ): Promise<readonly NodeAgentSession[]> {
    if (!this.accepting) throw new Error('NODE_STOPPED');
    const cached = this.sessionCache.get(workspaceId);
    let discovery = this.sessionCacheReads.get(workspaceId);
    if (readiness === 'complete' && discovery !== undefined) return discovery;
    // A fresh search retries incomplete discovery; pagination reuses the current catalog.
    if (
      cached !== undefined &&
      cached.expiresAt > Date.now() &&
      !(retryPartial && this.partialDiscoveries.has(workspaceId))
    )
      return cached.sessions;
    if (discovery === undefined) {
      const controller = new AbortController();
      const signal = controller.signal;
      // A retired read must not regain ownership when its Workspace state is reclaimed.
      const generation = Symbol();
      this.cacheGenerations.set(workspaceId, generation);
      let resolveInitial!: (sessions: readonly NodeAgentSession[]) => void;
      let rejectInitial!: (error: unknown) => void;
      const initial = new Promise<readonly NodeAgentSession[]>((resolve, reject) => {
        resolveInitial = resolve;
        rejectInitial = reject;
      });
      if (cached === undefined) {
        this.initialReads.set(workspaceId, initial);
        this.incompleteDiscoveries.add(workspaceId);
      }
      // A cached caller does not await this promise, but failures still belong to the read.
      void initial.catch(() => undefined);
      let acceptingBatches = true;
      let batchPublished = false;
      let notifyCompletion = false;
      let incomplete = false;
      const publish = (sessions: readonly NodeAgentSession[], notify = true): void => {
        if (signal.aborted) return;
        if (this.cacheGenerations.get(workspaceId) !== generation) return;
        const previous = this.sessionCache.get(workspaceId)?.sessions;
        this.sessionCache.set(workspaceId, {
          sessions,
          expiresAt: this.staleDiscoveries.has(workspaceId) ? 0 : Date.now() + CACHE_TTL_MS
        });
        if (
          this.accepting &&
          notify &&
          previous !== undefined &&
          sessionSignature(previous) !== sessionSignature(sessions)
        )
          this.options.invalidate(workspaceId);
      };
      const read = this.options
        .discover(
          workspaceId,
          (runner, sessions) => {
            if (signal.aborted) return;
            if (!acceptingBatches || this.cacheGenerations.get(workspaceId) !== generation) return;
            const previous = this.sessionCache.get(workspaceId)?.sessions;
            const merged = [
              ...(previous ?? []).filter((session) => session.runner !== runner),
              ...sessions
            ];
            // An empty early Runner must not turn an undiscovered Workspace into an empty list.
            if (previous === undefined && merged.length === 0) return;
            publish(merged);
            batchPublished = true;
            resolveInitial(merged);
          },
          signal,
          () => {
            incomplete = true;
          }
        )
        .then((sessions) => {
          signal.throwIfAborted();
          if (this.cacheGenerations.get(workspaceId) === generation) {
            // Cold discovery has settled; a coverage failure is only a search concern now.
            this.incompleteDiscoveries.delete(workspaceId);
            if (incomplete) this.partialDiscoveries.set(workspaceId, Date.now() + CACHE_TTL_MS);
            else this.partialDiscoveries.delete(workspaceId);
          }
          const previous = this.sessionCache.get(workspaceId)?.sessions;
          notifyCompletion =
            batchPublished ||
            (previous !== undefined && sessionSignature(previous) !== sessionSignature(sessions));
          publish(sessions, false);
          resolveInitial(sessions);
          return sessions;
        })
        .catch((error: unknown) => {
          rejectInitial(error);
          if (!signal.aborted && this.cacheGenerations.get(workspaceId) === generation) {
            nodeLog('native.session.discovery.failed', { workspaceId });
            this.partialDiscoveries.set(workspaceId, Date.now() + CACHE_TTL_MS);
            const partial = this.sessionCache.get(workspaceId);
            if (partial !== undefined)
              this.sessionCache.set(workspaceId, { ...partial, expiresAt: 0 });
          }
          throw error;
        })
        .finally(() => {
          this.discoveryReads.delete(read);
          acceptingBatches = false;
          if (this.sessionCacheReads.get(workspaceId) === read) {
            this.sessionCacheReads.delete(workspaceId);
            // Events during discovery require a trailing refresh, even if its result is unchanged.
            if (this.staleDiscoveries.delete(workspaceId)) {
              if (this.partialDiscoveries.has(workspaceId))
                this.partialDiscoveries.set(workspaceId, 0);
              notifyCompletion = true;
            }
          }
          if (this.initialReads.get(workspaceId) === initial) this.initialReads.delete(workspaceId);
          if (
            this.accepting &&
            !signal.aborted &&
            notifyCompletion &&
            this.cacheGenerations.get(workspaceId) === generation
          )
            this.options.invalidate(workspaceId);
          if (
            !this.sessionCacheReads.has(workspaceId) &&
            !this.sessionCache.has(workspaceId) &&
            this.cacheGenerations.get(workspaceId) === generation
          )
            this.cacheGenerations.delete(workspaceId);
        });
      discovery = read;
      this.discoveryReads.set(read, controller);
      this.sessionCacheReads.set(workspaceId, discovery);
      // Later Runner failures cannot become unhandled after the first batch was returned.
      void discovery.catch(() => undefined);
    }
    // Search observes the complete read without creating an unused first-batch wrapper.
    if (readiness === 'complete') return discovery;
    if (cached !== undefined) return cached.sessions;
    return this.initialReads.get(workspaceId) ?? discovery;
  }

  clear(): void {
    for (const timer of this.sessionWatchTimers.values()) clearTimeout(timer);
    this.sessionWatchTimers.clear();
    this.sessionWatchSignatures.clear();
    this.sessionWatchReads.clear();
    this.cacheGenerations.clear();
    this.sessionCache.clear();
    this.sessionCacheReads.clear();
    this.initialReads.clear();
    this.incompleteDiscoveries.clear();
    this.partialDiscoveries.clear();
    this.staleDiscoveries.clear();
  }

  invalidate(workspaceId: string): void {
    this.invalidateCache(workspaceId);
    this.stopWatch(workspaceId);
  }

  markCacheStale(workspaceId: string): void {
    if (this.partialDiscoveries.has(workspaceId)) this.partialDiscoveries.set(workspaceId, 0);
    const cached = this.sessionCache.get(workspaceId);
    if (cached !== undefined) this.sessionCache.set(workspaceId, { ...cached, expiresAt: 0 });
    if (this.sessionCacheReads.has(workspaceId)) this.staleDiscoveries.add(workspaceId);
  }

  invalidateCache(workspaceId: string): void {
    this.cacheGenerations.delete(workspaceId);
    this.sessionCache.delete(workspaceId);
    this.sessionCacheReads.delete(workspaceId);
    this.initialReads.delete(workspaceId);
    this.incompleteDiscoveries.delete(workspaceId);
    this.partialDiscoveries.delete(workspaceId);
    this.staleDiscoveries.delete(workspaceId);
  }

  private async refreshWatch(workspaceId: string): Promise<void> {
    const current = this.sessionWatchReads.get(workspaceId);
    if (current !== undefined) return current;
    const refresh = this.performRefresh(workspaceId).finally(() =>
      this.sessionWatchReads.delete(workspaceId)
    );
    this.sessionWatchReads.set(workspaceId, refresh);
    return refresh;
  }

  private async runWatchCycle(workspaceId: string): Promise<void> {
    await this.refreshWatch(workspaceId);
    if (
      !this.accepting ||
      !this.options.active(workspaceId) ||
      this.sessionWatchTimers.has(workspaceId)
    )
      return;
    const timer = setTimeout(() => {
      this.sessionWatchTimers.delete(workspaceId);
      void this.runWatchCycle(workspaceId);
    }, WATCH_INTERVAL_MS);
    timer.unref();
    this.sessionWatchTimers.set(workspaceId, timer);
  }

  private async performRefresh(workspaceId: string): Promise<void> {
    if (!this.accepting || !this.options.active(workspaceId)) return this.stopWatch(workspaceId);
    try {
      const signature = JSON.stringify(await this.listPage(workspaceId));
      if (!this.accepting || !this.options.active(workspaceId)) return this.stopWatch(workspaceId);
      const previous = this.sessionWatchSignatures.get(workspaceId);
      this.sessionWatchSignatures.set(workspaceId, signature);
      if (previous === undefined || previous === signature) return;
      this.options.invalidate(workspaceId);
    } catch {
      // The bounded interval retries without fabricating session state.
    }
  }
}

function sessionSignature(sessions: readonly NodeAgentSession[]): string {
  return JSON.stringify(
    sessions.map((session) => [
      session.id,
      session.runner,
      session.externalSessionId,
      session.nativeControl,
      session.modelId,
      session.effort,
      session.access,
      session.runnerTitle,
      session.customTitle,
      session.titleSource,
      session.lastActivityAt,
      session.pinnedAt,
      session.pinOrder,
      session.externalDiscovered
    ])
  );
}
