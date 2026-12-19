import { watch, readFileSync, type FSWatcher } from 'node:fs';
import { join, dirname } from 'node:path';
import type { ConversationStore } from './conversation-store.js';
import { withConversationFileSource } from './conversation-file-reader.js';

// The build stages only the opaque-frame script, never the Web application.
const htmlFrameBridge = readFileSync(
  new URL('../../../packages/web-core/src/view/workspace/html-frame-bridge.js', import.meta.url),
  'utf8'
);
const prefix = Buffer.from('<!doctype html><script>' + htmlFrameBridge + '</script>');
const budget = 16 * 1024 * 1024;

/** A virtual static site scoped to one Hosted Watch. Only the paths the browser
 * actually requests consume budget and receive directory notifications. */
export class ConversationHtmlPreview {
  private readonly directories = new Map<string, FSWatcher>();
  private readonly resources = new Map<string, number>();
  private remaining = budget;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    readonly id: string,
    private readonly store: Pick<ConversationStore, 'filePage' | 'filePath'>,
    private readonly userId: number,
    private readonly conversationId: string,
    private readonly changed: () => void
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
    const { files } = await this.store.filePage(this.userId, {
      conversationId: this.conversationId,
      view: 'lookup',
      path: 'files/' + path
    });
    const file = files[0];
    if (this.closed || !file || file.category !== 'FILE' || file.relativePath !== path)
      throw new Error('CONVERSATION_FILE_NOT_FOUND');
    const target = this.store.filePath(this.userId, file);
    const previous = this.resources.get(target);
    if (
      (previous === undefined && this.resources.size >= 512) ||
      file.size > this.remaining + (previous ?? 0)
    )
      throw new Error('CONVERSATION_FILE_TOO_LARGE');
    this.observe(target);
    this.remaining += (previous ?? 0) - file.size;
    this.resources.set(target, file.size);
    return { target, file };
  }

  async read(path: string, offset: number, limit: number) {
    const { target, file } = await this.resolve(path);
    return withConversationFileSource(target, file, async (source) => {
      if (this.closed || source.file.size !== file.size)
        throw new Error('CONVERSATION_FILE_CONFLICT');
      const header = /\.html?$/iu.test(path) ? prefix : Buffer.alloc(0);
      const size = file.size + header.length;
      if (offset > size) throw new Error('CONVERSATION_FILE_RANGE_INVALID');
      const end = Math.min(size, offset + limit);
      const start = Math.max(offset, header.length);
      const head = header.subarray(offset, end);
      const body =
        end > start ? await source.read(start - header.length, end - start) : Buffer.alloc(0);
      return {
        size,
        offset,
        bytes: head.length ? Buffer.concat([head, body]) : body,
        revision: source.file.updatedAt
      };
    });
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const watcher of this.directories.values()) watcher.close();
    this.directories.clear();
  }
}
