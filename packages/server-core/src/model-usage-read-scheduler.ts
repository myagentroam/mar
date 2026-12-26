export class UsageBusyError extends Error {
  constructor() {
    super('USAGE_BUSY');
  }
}
/** Bound reads before borrowing a connection from the dedicated usage pool. */
export class UsageReadScheduler {
  private active = 0;
  private global = 0;
  private readonly waiting = new Set<{ global: boolean; start: () => void }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly recent = new Map<
    string,
    { until: number; value: unknown; timer: NodeJS.Timeout }
  >();
  run<T>(key: string, global: boolean, reuse: boolean, read: () => Promise<T>): Promise<T> {
    const inflight = this.pending.get(key);
    if (inflight) return inflight as Promise<T>;
    const cached = this.recent.get(key);
    if (reuse && cached && cached.until > Date.now()) return Promise.resolve(cached.value as T);
    if (cached) this.evict(key);
    const result = this.execute(global, read)
      .then((value) => {
        if (reuse) {
          if (this.recent.size >= 16) this.evict(this.recent.keys().next().value!);
          const timer = setTimeout(() => this.recent.delete(key), 1000).unref();
          this.recent.set(key, { until: Date.now() + 1000, value, timer });
        }
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, result);
    return result;
  }
  private evict(key: string) {
    clearTimeout(this.recent.get(key)?.timer);
    this.recent.delete(key);
  }
  private available(global: boolean) {
    return this.active < 4 && (!global || this.global < 2);
  }
  private async execute<T>(global: boolean, read: () => Promise<T>) {
    if (!this.available(global)) {
      if (this.waiting.size >= 20) throw new UsageBusyError();
      await new Promise<void>((resolve, reject) => {
        const job = {
          global,
          start: () => {
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(() => {
          this.waiting.delete(job);
          reject(new UsageBusyError());
        }, 2000);
        this.waiting.add(job);
      });
    } else this.reserve(global);
    try {
      return await read();
    } finally {
      this.active--;
      if (global) this.global--;
      for (const job of this.waiting) {
        if (!this.available(job.global)) continue;
        this.waiting.delete(job);
        this.reserve(job.global);
        job.start();
        break;
      }
    }
  }
  private reserve(global: boolean) {
    this.active++;
    if (global) this.global++;
  }
}
