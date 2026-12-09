import type { NodeAgentSession } from './contracts.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';

const REFRESH_DELAYS_MS = [100, 400, 1_000] as const;
const CONTEXT_SNAPSHOT_TTL_MS = 30 * 60_000;

export interface SessionContextUsage {
  readonly model: string | null;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly percentage: number;
  readonly gcCount?: number;
  readonly gcReclaimedTokens?: number;
}

export interface SessionContextReadResult {
  readonly context: SessionContextUsage | null;
  readonly pending: boolean;
}

export interface SessionContextServiceOptions {
  readonly runners: RunnerRegistry;
  readonly session: (sessionId: string) => NodeAgentSession | undefined;
  readonly stopped: () => boolean;
  readonly publish: (input: {
    sessionId: string;
    workspaceId: string;
    context: SessionContextUsage | null;
    pending: false;
  }) => void;
}

interface ContextRefresh {
  republishUntil: number;
}

/** Owns Node's session context snapshots and coalesced Watch refreshes, not token accounting. */
export class SessionContextService {
  private readonly snapshots = new Map<string, SessionContextUsage>();
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly refreshes = new Map<string, ContextRefresh>();
  private readonly directReads = new Map<string, symbol>();

  constructor(private readonly options: SessionContextServiceOptions) {}

  async read(session: NodeAgentSession): Promise<SessionContextReadResult> {
    const read = Symbol();
    this.directReads.set(session.id, read);
    try {
      const context = await this.readUsage(session);
      if (!this.options.stopped() && this.directReads.get(session.id) === read)
        this.cacheSnapshot(session.id, context);
      return { context, pending: false };
    } finally {
      if (this.directReads.get(session.id) === read) this.directReads.delete(session.id);
    }
  }

  private async readUsage(session: NodeAgentSession): Promise<SessionContextUsage | null> {
    if (session.externalSessionId === null) return null;
    const usage = await this.options.runners.product(session.runner)?.readContextUsage(session);
    if (usage === undefined) return null;
    return {
      model: usage.model ?? session.modelId,
      usedTokens: usage.usedTokens,
      maxTokens: usage.maxTokens,
      percentage: Math.round((usage.usedTokens / usage.maxTokens) * 1000) / 10,
      ...(usage.gcCount === undefined ? {} : { gcCount: usage.gcCount }),
      ...(usage.gcReclaimedTokens === undefined
        ? {}
        : { gcReclaimedTokens: usage.gcReclaimedTokens })
    };
  }

  private cacheSnapshot(sessionId: string, context: SessionContextUsage | null): void {
    this.clearSnapshot(sessionId);
    if (context === null) return;
    this.snapshots.set(sessionId, context);
    const timer = setTimeout(() => {
      this.snapshotTimers.delete(sessionId);
      this.snapshots.delete(sessionId);
    }, CONTEXT_SNAPSHOT_TTL_MS);
    timer.unref();
    this.snapshotTimers.set(sessionId, timer);
  }

  snapshot(sessionId: string): SessionContextUsage | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  schedule(input: string | NodeAgentSession, options?: { republish: boolean }): void {
    const sessionId = typeof input === 'string' ? input : input.id;
    const projectedSession = typeof input === 'string' ? undefined : input;
    this.directReads.delete(sessionId);
    const pending = this.timers.get(sessionId);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.delete(sessionId);
    // Compact clears the consumer baseline; even a superseding usage refresh must publish once.
    const refresh: ContextRefresh = {
      republishUntil: options?.republish
        ? Date.now() + CONTEXT_SNAPSHOT_TTL_MS
        : (this.refreshes.get(sessionId)?.republishUntil ?? 0)
    };
    this.refreshes.set(sessionId, refresh);
    let published = this.snapshots.get(sessionId);
    if (options?.republish) this.clearSnapshot(sessionId);
    const attempt = (index: number): void => {
      const timer = setTimeout(() => {
        if (this.timers.get(sessionId) === timer) this.timers.delete(sessionId);
        if (!this.current(sessionId, refresh)) return;
        const session = this.options.session(sessionId) ?? projectedSession;
        if (session === undefined || session.externalSessionId === null) {
          this.refreshes.delete(sessionId);
          return;
        }
        void this.readUsage(session)
          .then((context) => {
            // A superseded refresh must not repopulate either the Watch cache or the page.
            if (!this.current(sessionId, refresh)) return;
            this.directReads.delete(sessionId);
            this.cacheSnapshot(sessionId, context);
            const unchanged =
              context === null
                ? published === undefined
                : !!published && sameUsage(published, context);
            if (unchanged && !(context !== null && refresh.republishUntil > Date.now())) return;
            this.options.publish({
              sessionId: session.id,
              workspaceId: session.workspaceId,
              context,
              pending: false
            });
            published = context ?? undefined;
            if (context !== null) refresh.republishUntil = 0;
          })
          .catch(() => undefined)
          .finally(() => {
            if (!this.current(sessionId, refresh)) return;
            if (index + 1 < REFRESH_DELAYS_MS.length) attempt(index + 1);
            else this.finishRefresh(sessionId, refresh);
          });
      }, REFRESH_DELAYS_MS[index]);
      this.timers.set(sessionId, timer);
      timer.unref();
    };
    attempt(0);
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const timer of this.snapshotTimers.values()) clearTimeout(timer);
    this.timers.clear();
    this.snapshotTimers.clear();
    this.refreshes.clear();
    this.directReads.clear();
    this.snapshots.clear();
  }

  private current(sessionId: string, refresh: ContextRefresh): boolean {
    return !this.options.stopped() && this.refreshes.get(sessionId) === refresh;
  }

  private finishRefresh(sessionId: string, refresh: ContextRefresh): void {
    const remaining = refresh.republishUntil - Date.now();
    if (remaining <= 0) {
      this.refreshes.delete(sessionId);
      return;
    }
    // Keep the invalidation for a future refresh, without polling or extending its lifetime.
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.refreshes.delete(sessionId);
    }, remaining);
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  private clearSnapshot(sessionId: string): void {
    const timer = this.snapshotTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.snapshotTimers.delete(sessionId);
    this.snapshots.delete(sessionId);
  }
}

function sameUsage(left: SessionContextUsage, right: SessionContextUsage): boolean {
  return (
    left.model === right.model &&
    left.usedTokens === right.usedTokens &&
    left.maxTokens === right.maxTokens &&
    left.percentage === right.percentage &&
    left.gcCount === right.gcCount &&
    left.gcReclaimedTokens === right.gcReclaimedTokens
  );
}
