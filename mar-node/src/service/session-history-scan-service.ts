import {
  historySearchHitKey,
  newestHistoryHitFirst,
  SESSION_HISTORY_SCAN_BATCH_SIZE,
  type SessionHistorySearchHit,
  type SessionHistorySearchPage
} from '@myagentroam/protocol';
import { settleWithin } from '../session/runner-native-session-parsers.js';

const IDLE_MS = 25_000;
const LEASE_MS = 60_000;
const WAIT_MS = 12_000;
const WINDOW_MS = 1_000;
const MAX_RUNNING = 4;
const MAX_KNOWN = 16;

type ScanRequest = {
  workspaceId: string;
  sessionId?: string | undefined;
  query: string;
  scan: { id: string; offset?: number | undefined; cancel?: true | undefined };
};

type HitWindow = {
  deadline: number;
  matches: SessionHistorySearchHit[];
  keys: Set<string>;
  truncated: boolean;
};

type ScanPage = SessionHistorySearchPage & { scan: NonNullable<SessionHistorySearchPage['scan']> };

type Job = {
  workspaceId: string;
  sessionId: string | undefined;
  query: string;
  controller: AbortController;
  startedAt: number;
  window: HitWindow | undefined;
  replay: ScanPage | undefined;
  offset: number;
  done: boolean;
  partial: boolean;
  changed: Promise<void>;
  notify: () => void;
  idle?: ReturnType<typeof setTimeout>;
};

/** Owns short-lived scan jobs and replayable offsets, not discovery, storage or authorization. */
export class SessionHistoryScanService {
  readonly #jobs = new Map<string, Job>();
  readonly #cancelled = new Map<string, number>();
  readonly #running = new Set<Promise<void>>();
  #stopped = false;

  async read(
    { workspaceId, sessionId, query, scan }: ScanRequest,
    run: (
      signal: AbortSignal,
      accept: (hit: SessionHistorySearchHit) => Promise<void>
    ) => Promise<boolean>,
    mode: 'single' | 'paged' = 'paged'
  ): Promise<SessionHistorySearchPage> {
    let job = this.#jobs.get(scan.id);
    if (
      job &&
      (job.workspaceId !== workspaceId || job.sessionId !== sessionId || job.query !== query)
    )
      throw new Error('EVENT_CURSOR_INVALID');
    if (scan.cancel) {
      if (job) this.#delete(scan.id, job);
      // The cancellation can overtake an initial read at the relay. Retain only a bounded
      // tombstone, not the job or its results, so a delayed start can't launch a worker.
      this.#cancelled.delete(scan.id);
      this.#cancelled.set(scan.id, Date.now() + IDLE_MS);
      if (this.#cancelled.size > MAX_KNOWN)
        this.#cancelled.delete(this.#cancelled.keys().next().value!);
      return { matches: [], nextCursor: null, partial: true, scan: { offset: 0, done: true } };
    }
    if (!job) {
      const cancelledUntil = this.#cancelled.get(scan.id);
      if (cancelledUntil !== undefined) {
        if (Date.now() < cancelledUntil) throw new Error('EVENT_CURSOR_INVALID');
        this.#cancelled.delete(scan.id);
      }
      if (scan.offset !== undefined) throw new Error('EVENT_CURSOR_INVALID');
      if (this.#stopped || this.#running.size >= MAX_RUNNING)
        throw new Error('SESSION_HISTORY_UNAVAILABLE');
      if (this.#jobs.size >= MAX_KNOWN) {
        const oldest = [...this.#jobs].find(([, item]) => item.done);
        if (oldest) this.#delete(...oldest);
      }
      job = {
        workspaceId,
        sessionId,
        query,
        startedAt: performance.now(),
        window: undefined,
        replay: undefined,
        offset: 0,
        controller: new AbortController(),
        done: false,
        partial: false,
        changed: Promise.resolve(),
        notify: () => undefined
      };
      this.#jobs.set(scan.id, job);
      arm(job);
      const started = job;
      const lifetime = setTimeout(() => finish(started, true), LEASE_MS);
      lifetime.unref();
      const running = Promise.resolve()
        .then(async () => {
          try {
            const signal = started.controller.signal;
            signal.throwIfAborted();
            const partial = await run(signal, async (hit) => {
              // Keep one pending window plus the immutable replay page. A slow reader can
              // pause the producer at a window boundary, never just because 100 hits arrived.
              while (
                !signal.aborted &&
                started.window &&
                performance.now() >= started.window.deadline
              )
                await started.changed;
              signal.throwIfAborted();
              if (!started.window) {
                const bucket = Math.floor((performance.now() - started.startedAt) / WINDOW_MS);
                started.window = {
                  deadline: started.startedAt + (bucket + 1) * WINDOW_MS,
                  matches: [],
                  keys: new Set(),
                  truncated: false
                };
                publish(started);
              }
              retainNewest(started.window, hit);
            });
            finish(started, partial);
          } catch {
            finish(started, true);
          }
        })
        .finally(() => {
          clearTimeout(lifetime);
          this.#running.delete(running);
        });
      this.#running.add(running);
    }
    const offset = scan.offset ?? 0;
    if (offset !== job.offset) {
      if (offset !== job.replay?.scan.offset) throw new Error('EVENT_CURSOR_INVALID');
      job.offset = offset;
      job.replay = undefined;
    }
    clearTimeout(job.idle);
    job.idle = setTimeout(() => this.#delete(scan.id, job), IDLE_MS);
    job.idle.unref();
    const waitUntil = performance.now() + WAIT_MS;
    while (offset === job.offset) {
      if (job.replay) return job.replay;
      const window = job.window;
      const remaining = (window?.deadline ?? waitUntil) - performance.now();
      if (!job.done && remaining > 0) {
        await settleWithin(job.changed, Math.ceil(remaining));
        continue;
      }
      // A single-page caller cannot resume a scan. Release its worker and replay slot now.
      if (mode === 'single') this.#delete(scan.id, job);
      const matches = window?.matches ?? [];
      const page: ScanPage = {
        matches,
        nextCursor: null,
        partial: job.partial,
        scan: {
          offset: offset + matches.length,
          done: job.done,
          ...(window?.truncated ? { truncated: true } : {})
        }
      };
      if (mode === 'single') return page;
      // An empty heartbeat does not advance the offset and must not be cached as a batch.
      if (window || job.done) job.replay = page;
      if (window) {
        job.window = undefined;
        publish(job);
      }
      return page;
    }
    throw new Error('EVENT_CURSOR_INVALID');
  }

  stop(): Promise<void> {
    this.#stopped = true;
    this.#cancelled.clear();
    for (const [id, job] of this.#jobs) this.#delete(id, job);
    return Promise.all(this.#running).then(() => undefined);
  }

  #delete(id: string, job: Job): void {
    clearTimeout(job.idle);
    this.#jobs.delete(id);
    job.window = undefined;
    job.replay = undefined;
    finish(job, true);
  }
}

function retainNewest(window: HitWindow, hit: SessionHistorySearchHit): void {
  const { matches, keys } = window;
  const key = historySearchHitKey(hit);
  if (keys.has(key)) return;
  if (matches.length === SESSION_HISTORY_SCAN_BATCH_SIZE) {
    window.truncated = true;
    if (newestHistoryHitFirst(hit, matches[matches.length - 1]!) >= 0) return;
    keys.delete(historySearchHitKey(matches.pop()!));
  }
  const index = matches.findIndex((match) => newestHistoryHitFirst(hit, match) < 0);
  matches.splice(index === -1 ? matches.length : index, 0, hit);
  keys.add(key);
}

function arm(job: Job): void {
  job.changed = new Promise<void>((resolve) => {
    job.notify = resolve;
  });
}

function publish(job: Job): void {
  job.notify();
  arm(job);
}

function finish(job: Job, partial: boolean): void {
  if (job.done) return;
  job.done = true;
  job.partial = partial;
  job.controller.abort();
  job.notify();
}
