import { watch, readFileSync, type FSWatcher } from 'node:fs';
import { join, dirname } from 'node:path';
// The build stages only the opaque-frame script, never the Web application.
const htmlFrameBridge = readFileSync(
  new URL('../../../packages/web-core/src/view/workspace/html-frame-bridge.js', import.meta.url),
  'utf8'
);
const prefix = Buffer.from('<!doctype html><script>' + htmlFrameBridge + '</script>');
const budget = 16 * 1024 * 1024;

export interface SiteResource {
  target: string;
  size: number;
  read(offset: number, limit: number): Promise<{ bytes: Uint8Array; revision: number }>;
}

/** One read-only site. Domain adapters resolve and authorize files; the site owns
 * dependency observation, byte accounting and the opaque frame bridge. */
export class HtmlPreviewSite {
  private readonly directories = new Map<string, FSWatcher>();
  private readonly resources = new Map<string, number>();
  private remaining = budget;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    readonly id: string,
    private readonly resolveSiteFile: (path: string) => Promise<SiteResource>,
    private readonly changed: () => void,
    private readonly tooLarge: string
  ) {}

  private observe(path: string) {
    const directory = dirname(path);
    if (this.directories.has(directory)) return;
    // Watch parents, not inodes: editors and generators replace files by rename.
    const watcher = watch(directory, { persistent: false }, (_, name) => {
      if (this.closed || (name && !this.resources.has(join(directory, name)))) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(this.changed, 1000);
    });
    watcher.on('error', () => {
      watcher.close();
      this.directories.delete(directory);
    });
    this.directories.set(directory, watcher);
  }

  async resolve(path: string) {
    const file = await this.resolveSiteFile(path);
    if (this.closed) throw new Error('FILE_PREVIEW_UNAVAILABLE');
    const { target } = file;
    const previous = this.resources.get(target);
    if (
      (previous === undefined && this.resources.size >= 512) ||
      file.size > this.remaining + (previous ?? 0)
    )
      throw new Error(this.tooLarge);
    this.observe(target);
    this.remaining += (previous ?? 0) - file.size;
    this.resources.set(target, file.size);
    return file;
  }

  async read(path: string, offset: number, limit: number) {
    const file = await this.resolve(path);
    const header = /\.html?$/iu.test(path) ? prefix : Buffer.alloc(0);
    const size = file.size + header.length;
    if (offset > size) throw new Error('FILE_RANGE_INVALID');
    const end = Math.min(size, offset + limit);
    const start = Math.max(offset, header.length);
    const head = header.subarray(offset, end);
    const { bytes: body, revision } = await file.read(
      start - header.length,
      Math.max(0, end - start)
    );
    if (this.closed) throw new Error('FILE_PREVIEW_UNAVAILABLE');
    return { size, offset, bytes: head.length ? Buffer.concat([head, body]) : body, revision };
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const watcher of this.directories.values()) watcher.close();
    this.directories.clear();
  }
}

/** Each rendered page tracks just the resources it reads. A change is latched
 * between waits. Idle cleanup releases native listeners, not URL permissions. */
export class HtmlPreviewPages {
  private readonly pages = new Map<
    string,
    {
      target: string;
      userId: number;
      site: HtmlPreviewSite;
      dirty: boolean;
      waiting?: PromiseWithResolvers<boolean>;
      idle: NodeJS.Timeout;
    }
  >();

  open(
    target: string,
    userId: number,
    id: string,
    create: (notify: () => void) => HtmlPreviewSite
  ) {
    let page = this.pages.get(id);
    if (!page) {
      const site = create(() => {
        const current = this.pages.get(id);
        if (current?.site !== site) return;
        current.dirty = true;
        current.waiting?.resolve(true);
      });
      page = {
        target,
        userId,
        site,
        dirty: false,
        idle: setTimeout(() => this.release(id), 60_000).unref()
      };
      this.pages.set(id, page);
    }
    if (page.target !== target || page.userId !== userId)
      throw new Error('FILE_PREVIEW_UNAVAILABLE');
    page.idle.refresh();
    return page.site;
  }
  async wait(target: string, userId: number, id: string, close = false) {
    const page = this.pages.get(id);
    if (!page) return { changed: true };
    if (page.target !== target || page.userId !== userId)
      throw new Error('FILE_PREVIEW_UNAVAILABLE');
    if (close) {
      this.release(id);
      return { changed: false };
    }
    page.idle.refresh();
    if (page.dirty) return { changed: true };
    // A retry can overlap the previous poll. Share its deadline and result.
    if (page.waiting) return { changed: await page.waiting.promise };
    const waiting = Promise.withResolvers<boolean>();
    page.waiting = waiting;
    const timer = setTimeout(() => waiting.resolve(false), 8000).unref();
    try {
      return { changed: await waiting.promise };
    } finally {
      clearTimeout(timer);
      delete page.waiting;
    }
  }
  private release(id: string) {
    const page = this.pages.get(id)!;
    this.pages.delete(id);
    clearTimeout(page.idle);
    page.site.close();
    page.waiting?.resolve(true);
  }
  clear(target?: string) {
    for (const [id, page] of this.pages)
      if (target === undefined || page.target === target) this.release(id);
  }
}
