import { WorkspaceFileIndex, type FileIndexScan } from './file-index.js';
const INDEX_CACHE_LIMIT = 32;
const INDEX_CACHE_BYTE_LIMIT = 128 * 1024 * 1024;
const INDEX_QUEUE_LIMIT = 16;
const INDEX_QUEUE_TIMEOUT_MS = 120_000;

interface PendingIndexBuild {
  readonly run: () => Promise<void>;
  readonly background: () => boolean;
  readonly needed: () => boolean;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly timer: NodeJS.Timeout;
}

export interface FileIndexLimits {
  readonly cacheByteLimit?: number;
  readonly indexByteLimit?: number;
  readonly queueLimit?: number;
  readonly queueTimeoutMs?: number;
}

/** One bounded build queue and LRU per domain. Keys belong to the caller, not the filesystem. */
export class FileIndexPool {
  private readonly fileIndexes = new Map<string, WorkspaceFileIndex>();
  private readonly indexQueue: PendingIndexBuild[] = [];
  private indexRunning = false;

  constructor(
    private readonly indexLimits: FileIndexLimits = {},
    private readonly source?: { scan: FileIndexScan; idleTtlMs: number }
  ) {}
  acquire(id: string, root: string): WorkspaceFileIndex {
    let index = this.fileIndexes.get(id);
    if (index === undefined) {
      index = new WorkspaceFileIndex(root, {
        ...this.source,
        ...(this.indexLimits.indexByteLimit === undefined
          ? {}
          : { byteLimit: this.indexLimits.indexByteLimit }),
        schedule: (run, background, needed) => this.scheduleIndex(run, background, needed),
        onRebuilt: () => this.pruneIndexes(id)
      });
    }
    this.fileIndexes.delete(id);
    this.fileIndexes.set(id, index);
    this.pruneIndexes(id);
    return index;
  }

  /** Removes queued preparation whose Watch consumers have all gone away. */
  prunePreparations(): void {
    for (let index = this.indexQueue.length - 1; index >= 0; index -= 1) {
      const job = this.indexQueue[index]!;
      if (job.needed()) continue;
      this.indexQueue.splice(index, 1);
      clearTimeout(job.timer);
      job.resolve();
    }
  }

  private pruneIndexes(protectedId: string): void {
    let bytes = [...this.fileIndexes.values()].reduce(
      (total, index) => total + index.accountedBytes,
      0
    );
    const byteLimit = this.indexLimits.cacheByteLimit ?? INDEX_CACHE_BYTE_LIMIT;
    for (const [id, index] of this.fileIndexes) {
      if (this.fileIndexes.size <= INDEX_CACHE_LIMIT && bytes <= byteLimit) break;
      if (id === protectedId) continue;
      bytes -= index.accountedBytes;
      index.dispose();
      this.fileIndexes.delete(id);
    }
    this.prunePreparations();
  }

  private scheduleIndex(
    run: () => Promise<void>,
    background: () => boolean,
    needed: () => boolean
  ): Promise<void> {
    this.prunePreparations();
    if (!needed()) return Promise.resolve();
    if (this.indexQueue.length >= (this.indexLimits.queueLimit ?? INDEX_QUEUE_LIMIT))
      return Promise.reject(new Error('FILE_SEARCH_LIMIT_EXCEEDED'));
    return new Promise<void>((resolve, reject) => {
      const job: PendingIndexBuild = {
        run,
        background,
        needed,
        resolve: () => resolve(),
        reject,
        timer: setTimeout(() => {
          const index = this.indexQueue.indexOf(job);
          if (index < 0) return;
          this.indexQueue.splice(index, 1);
          reject(new Error('FILE_SEARCH_LIMIT_EXCEEDED'));
        }, this.indexLimits.queueTimeoutMs ?? INDEX_QUEUE_TIMEOUT_MS)
      };
      job.timer.unref();
      this.indexQueue.push(job);
      this.runNextIndex();
    });
  }

  private runNextIndex(): void {
    if (this.indexRunning) return;
    this.prunePreparations();
    const foreground = this.indexQueue.findIndex((job) => !job.background());
    const job = this.indexQueue.splice(foreground < 0 ? 0 : foreground, 1)[0];
    if (job === undefined) return;
    clearTimeout(job.timer);
    this.indexRunning = true;
    void Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .finally(() => {
        this.indexRunning = false;
        this.runNextIndex();
      });
  }

  dispose(id?: string): void {
    if (id !== undefined) {
      this.fileIndexes.get(id)?.dispose();
      this.fileIndexes.delete(id);
      this.prunePreparations();
      return;
    }
    for (const index of this.fileIndexes.values()) index.dispose();
    this.fileIndexes.clear();
    this.prunePreparations();
  }
}
