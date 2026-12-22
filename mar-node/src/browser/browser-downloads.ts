import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BROWSER_DOWNLOAD_PAGE_SIZE,
  type BrowserDownloadInfo,
  type BrowserDownloadRequest
} from '@myagentroam/protocol';
import type { CDPSession, Page } from 'playwright';
import {
  resolveNewWorkspaceEntry,
  resolveRegisteredWorkspaceRoot
} from '../workspace/path-access.js';

const HOUR_MS = 60 * 60_000;
const RETENTION_MS = 30 * 24 * HOUR_MS;
const SAVE_GRACE_MS = 15 * 60_000;
const MAX_RETAINED_BYTES = 1024 ** 3;
const MAX_RETAINED_ENTRIES = 256;

type Entry = {
  cancel: () => Promise<void>;
  info: BrowserDownloadInfo;
  progress?: { receivedBytes: number; totalBytes?: number };
  receivedHighWater?: number;
  location?: { path: string; size: number };
  recentSaveUntil?: number;
  readers?: number;
  canceling?: Promise<void>;
  canceledByUser?: boolean;
  deleting?: Promise<void>;
};

/** Owns the download projection and live retention for one browser context.
 * Chromium writes the files and owns close-time cleanup. The context owner
 * stops retention on close; paths stay in Node. */
export class BrowserDownloads {
  private readonly entries = new Map<string, Entry>();
  private readonly ordered: Entry[] = [];
  private readonly active = new Set<Entry>();
  private readonly ended = new Map<Entry, number>();
  private retainedBytes = 0;
  private pendingRemovalCount = 0;
  private pendingRemovalBytes = 0;
  private readonly retention: ReturnType<typeof setInterval>;
  private disposed = false;
  private sweeping: Promise<void> | undefined;
  private sweepPending = false;
  private revision = 0;
  private started = 0;
  private progressUpdate: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly changed: () => void,
    private readonly failed: (error: unknown) => void,
    private readonly onBytesReceived?: () => void
  ) {
    this.retention = setInterval(() => this.scheduleSweep(), HOUR_MS).unref();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.retention);
    clearTimeout(this.progressUpdate);
  }

  get version(): number {
    return this.revision;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get startedCount(): number {
    return this.started;
  }

  /** The managed context uses Chromium's GUID for both progress and settlement.
   * The path is derived from its private download directory, not event paths. */
  observe(session: CDPSession, directory: string): void {
    const transfers = new Map<string, Entry>();
    session.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
      if (
        this.disposed ||
        transfers.has(guid) ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(guid)
      )
        return;
      const entry = this.begin(suggestedFilename, async () => {
        await session.send('Browser.cancelDownload', { guid });
      });
      transfers.set(guid, entry);
    });
    session.on('Browser.downloadProgress', ({ guid, state, receivedBytes, totalBytes }) => {
      const entry = transfers.get(guid);
      if (this.disposed || !entry) return;
      if (state !== 'inProgress') {
        transfers.delete(guid);
        void this.settle(entry, async () =>
          state === 'completed' ? join(directory, guid) : undefined
        );
        return;
      }
      if (!Number.isSafeInteger(receivedBytes) || receivedBytes < 0) return;
      // A regressed counter can update the UI, but must not renew the session twice for the same bytes.
      if (receivedBytes > (entry.receivedHighWater ?? 0)) {
        entry.receivedHighWater = receivedBytes;
        this.onBytesReceived?.();
      }
      const total =
        Number.isSafeInteger(totalBytes) && totalBytes > 0 && totalBytes >= receivedBytes;
      if (
        entry.progress?.receivedBytes === receivedBytes &&
        entry.progress.totalBytes === (total ? totalBytes : undefined)
      )
        return;
      entry.progress = { receivedBytes, ...(total && { totalBytes }) };
      this.progressUpdate ??= setTimeout(() => this.notify(), 500).unref();
    });
  }

  listen(page: Page, remoteDirectory?: string): void {
    page.on('download', (native) => {
      if (this.disposed) return;
      const entry = this.begin(native.suggestedFilename(), () => native.cancel());
      void this.settle(entry, async () => {
        if (await native.failure()) return;
        if (!remoteDirectory) return native.path();
        // Remote Playwright paths are inside Bubblewrap. Pull the completed
        // artifact to a Node-owned file, never follow a sandbox-supplied path.
        const path = join(remoteDirectory, entry.info.id);
        await native.saveAs(path);
        return path;
      });
    });
  }

  async execute(
    command: BrowserDownloadRequest['command'],
    workspacePath?: () => string | undefined
  ): Promise<unknown> {
    if (command.action === 'list') {
      const end = Math.max(0, this.ordered.length - command.offset);
      const start = Math.max(0, end - BROWSER_DOWNLOAD_PAGE_SIZE);
      return {
        items: this.ordered
          .slice(start, end)
          .reverse()
          .map(({ info, progress }) =>
            command.progress && progress ? { ...info, ...progress } : info
          ),
        more: start > 0
      };
    }
    const entry = this.entries.get(command.id);
    if (!entry) throw new Error('BROWSER_DOWNLOAD_ENDED');
    if (command.action === 'cancel') {
      if (entry.info.state === 'downloading') {
        entry.canceledByUser = true;
        const cancel = (entry.canceling ??= entry.cancel());
        try {
          await cancel;
        } catch (error) {
          entry.canceledByUser = false;
          throw error;
        } finally {
          if (entry.canceling === cancel) delete entry.canceling;
        }
      }
      return {};
    }
    if (command.action === 'delete') {
      if (this.active.has(entry)) throw new Error('BROWSER_DOWNLOAD_IN_PROGRESS');
      await this.deleteEntry(entry);
      this.notify();
      return {};
    }
    if (entry.deleting) throw new Error('BROWSER_DOWNLOAD_ENDED');
    const location = entry.location;
    if (!location) throw new Error('BROWSER_DOWNLOAD_NOT_READY');
    // Keep an admitted artifact available while the client opens its body stream.
    entry.recentSaveUntil = performance.now() + SAVE_GRACE_MS;
    if (command.action === 'info') return entry.info;
    if (command.action === 'workspace') {
      const registered = workspacePath?.();
      if (!registered) throw new Error('WORKSPACE_NOT_ALLOWED');
      entry.readers = (entry.readers ?? 0) + 1;
      try {
        const root = await resolveRegisteredWorkspaceRoot(registered);
        const target = await resolveNewWorkspaceEntry(root, command.path);
        try {
          await copyFile(location.path, target, constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new Error('FILE_ALREADY_EXISTS');
          throw new Error('BROWSER_DOWNLOAD_FAILED');
        }
      } finally {
        entry.readers--;
      }
      return {};
    }
  }

  async cancelActive(): Promise<void> {
    await Promise.allSettled(
      [...this.active].map(({ info }) => this.execute({ action: 'cancel', id: info.id }))
    );
  }

  /** Pins the settled artifact for retention and opens its body once per save. */
  async *readStream(id: string, size: number, signal: AbortSignal): AsyncIterable<Uint8Array> {
    signal.throwIfAborted();
    const entry = this.entries.get(id);
    if (!entry || entry.deleting) throw new Error('BROWSER_DOWNLOAD_ENDED');
    const { location } = entry;
    if (!location || location.size !== size) throw new Error('BROWSER_DOWNLOAD_NOT_READY');
    entry.readers = (entry.readers ?? 0) + 1;
    try {
      yield* createReadStream(location.path, { signal });
    } finally {
      entry.readers--;
      entry.recentSaveUntil = performance.now() + SAVE_GRACE_MS;
    }
  }

  private deleteEntry(entry: Entry): Promise<void> {
    if (entry.deleting) return entry.deleting;
    const size = entry.location?.size ?? 0;
    // Concurrent removals already free this capacity if they succeed.
    this.pendingRemovalCount++;
    this.pendingRemovalBytes += size;
    return (entry.deleting = this.remove(entry).finally(() => {
      this.pendingRemovalCount--;
      this.pendingRemovalBytes -= size;
      delete entry.deleting;
    }));
  }

  private async remove(entry: Entry): Promise<void> {
    if (entry.location) await rm(entry.location.path, { force: true });
    this.retainedBytes -= entry.location?.size ?? 0;
    this.ended.delete(entry);
    this.entries.delete(entry.info.id);
    this.ordered.splice(this.ordered.indexOf(entry), 1);
  }

  private scheduleSweep(): void {
    if (this.disposed) return;
    this.sweepPending = true;
    if (this.sweeping) return;
    this.sweeping = this.sweep().finally(() => {
      this.sweeping = undefined;
      if (this.sweepPending) this.scheduleSweep();
    });
  }

  private async sweep(): Promise<void> {
    this.sweepPending = false;
    const ended = [...this.ended];
    const latestFile = () =>
      ended.findLast(([entry]) => entry.location && !entry.deleting && this.ended.has(entry))?.[0];
    let newestFile = latestFile();
    let removed = false;
    for (const [entry, at] of ended) {
      if (this.disposed) break;
      const now = performance.now();
      if (
        !this.ended.has(entry) ||
        entry.deleting ||
        entry.readers ||
        (entry.recentSaveUntil ?? 0) > now
      )
        continue;
      const expired = now - at >= RETENTION_MS;
      const overCount = this.ended.size - this.pendingRemovalCount > MAX_RETAINED_ENTRIES;
      const overBytes =
        entry.location !== undefined &&
        this.retainedBytes - this.pendingRemovalBytes > MAX_RETAINED_BYTES;
      if (newestFile && (!this.ended.has(newestFile) || newestFile.deleting))
        newestFile = latestFile();
      if (!expired && (entry === newestFile || (!overCount && !overBytes))) continue;
      try {
        await this.deleteEntry(entry);
        removed = true;
      } catch (error) {
        this.failed(error);
      }
    }
    if (removed && !this.disposed) this.notify();
  }

  private begin(suggestedFilename: string, cancel: Entry['cancel']): Entry {
    const id = randomUUID();
    const name =
      suggestedFilename
        .split(/[\\/]/u)
        .at(-1)
        ?.replace(/\p{Cc}/gu, (char) => (char.charCodeAt(0) <= 127 ? '' : char))
        .slice(0, 255)
        .toWellFormed() || 'download';
    const entry: Entry = { cancel, info: { id, name, state: 'downloading' } };
    this.entries.set(id, entry);
    this.ordered.push(entry);
    this.active.add(entry);
    this.started++;
    this.notify();
    return entry;
  }

  private async settle(
    entry: Entry,
    completedPath: () => Promise<string | undefined>
  ): Promise<void> {
    try {
      const path = await completedPath();
      // Chromium also reports `canceled` for interrupted network responses.
      if (!path)
        entry.info = { ...entry.info, state: entry.canceledByUser ? 'canceled' : 'failed' };
      else {
        const { size } = await stat(path);
        entry.location = { path, size };
        entry.info = { ...entry.info, state: 'ready', size };
      }
    } catch {
      entry.info = { ...entry.info, state: 'failed' };
    }
    delete entry.progress;
    this.active.delete(entry);
    if (this.disposed) return;
    this.ended.set(entry, performance.now());
    this.retainedBytes += entry.location?.size ?? 0;
    this.notify();
    if (this.ended.size > MAX_RETAINED_ENTRIES || this.retainedBytes > MAX_RETAINED_BYTES)
      this.scheduleSweep();
  }

  private notify(): void {
    clearTimeout(this.progressUpdate);
    this.progressUpdate = undefined;
    this.revision++;
    this.changed();
  }
}
