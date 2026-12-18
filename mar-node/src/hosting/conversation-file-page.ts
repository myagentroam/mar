import { createHash, randomUUID } from 'node:crypto';
import { readdir, lstat, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  conversationFilePageSize,
  conversationFilesSchema,
  type ConversationFileProjection as File,
  type ConversationFilesInput,
  type ConversationFiles
} from '@myagentroam/protocol';
import {
  assertRegularFileMetadata,
  regularFileMetadata,
  withPinnedDirectory
} from './conversation-file-identity.js';
import { preferenceFile, projectConversationFile } from './conversation-file-projection.js';

const conflict = () => new Error('CONVERSATION_FILE_CONFLICT');
const invalid = () => new Error('CONVERSATION_FILE_INVALID');
const pageByteLimit = 192 * 1024;
const collator = new Intl.Collator('en-US');
interface Entry {
  path: string;
  directory: boolean;
}

// Like Workspace Files, sort just the requested directory. Dirents give us the
// child kind without opening the child or statting every file in the directory.
async function children(dir: string, path: string) {
  const entries = await readdir(dir, { withFileTypes: true });
  const result: Entry[] = [];
  for (const entry of entries) {
    if (!path && entry.name === preferenceFile) continue;
    const name = path ? path + '/' + entry.name : entry.name;
    result.push({ path: name, directory: entry.isDirectory() });
  }
  return result.sort(
    (a, b) =>
      Number(b.directory) - Number(a.directory) ||
      collator.compare(a.path, b.path) ||
      (a.path === b.path ? 0 : a.path < b.path ? -1 : 1)
  );
}

// Defer validation to the page that consumes the entry. Non-directories must
// pass the pinned regular-file check before publication, including in previews.
function checkEntry({ path, directory }: Entry) {
  if (path.includes('\\') || path.length > 4096 || (!directory && path.trim() !== path))
    throw invalid();
}

type PreviewEntry = Entry & { last?: boolean };

// Only a user-requested folder deletion preview traverses descendants. Never
// keep a directory descriptor open across requests or build a flat subtree.
async function* branchEntries(root: string, start: string): AsyncGenerator<PreviewEntry, void> {
  const pending = [start];
  while (pending.length) {
    const path = pending.pop()!;
    // Charge the directory to the page before opening it. Even a run of empty
    // packages must yield back to the conversation mutation queue.
    if (path !== start) yield { path, directory: true };
    const entries = await withPinnedDirectory(join(root, path), (dir) => children(dir, path));
    for (const [index, entry] of entries.entries()) {
      if (entry.directory) pending.push(entry.path);
      else if (index === entries.length - 1 && !pending.length) yield { ...entry, last: true };
      else yield entry;
    }
  }
}

type Preview = {
  path: string;
  iterator: ReturnType<typeof branchEntries>;
  deferred?: PreviewEntry;
};

/** Conversation-scoped opaque IDs resolve only published files, not an eager tree. */
export class ConversationFileView {
  private readonly published = new Map<string, File>();
  private generation = randomUUID();
  private readonly publishedByParent = new Map<string, Map<string, string>>();
  private readonly previews = new Map<string, Preview>();
  constructor(
    private readonly nodeId: string,
    private readonly conversationId: string,
    private readonly root: string
  ) {}
  find(id: string) {
    return this.published.get(id);
  }
  /** Published revisions only. Never a source for directory listings. */
  publishedFiles() {
    return [...this.published.values()];
  }
  invalidate() {
    this.generation = randomUUID();
    this.previews.clear();
  }
  publish(file: File) {
    const key = dirname(file.relativePath);
    const siblings = this.publishedByParent.get(key) ?? new Map<string, string>();
    siblings.set(file.relativePath, file.id);
    this.publishedByParent.set(key, siblings);
    this.published.set(file.id, file);
  }
  forget(file: File) {
    this.published.delete(file.id);
    this.publishedByParent.get(dirname(file.relativePath))?.delete(file.relativePath);
  }
  private async file(dir: string, path: string) {
    const metadata = await regularFileMetadata(join(dir, basename(path)));
    return projectConversationFile(
      this.nodeId,
      this.conversationId,
      path,
      metadata,
      this.published
    );
  }
  async page(input: ConversationFilesInput) {
    const path = input.path ?? '';
    if (input.refresh || (input.path === undefined && !input.cursor)) this.invalidate();
    if (path.includes('\0')) throw invalid();
    if (path.split('/', 1)[0] === preferenceFile) return { files: [] };
    const page =
      input.view === 'lookup'
        ? await this.lookup(path)
        : input.view === 'branch'
          ? await this.branch(path, input.cursor)
          : await this.directory(path, input.cursor);
    const parsed = conversationFilesSchema.parse(page);
    // Keep the original projection: the wire schema clones objects and must not
    // discard the private change time used for delete conflicts.
    for (const file of page.files) this.publish(file);
    return parsed;
  }
  private scope(path: string) {
    return 'dir_' + createHash('sha256').update(this.generation).update(path).digest('base64url');
  }
  async assertDirectoryRevision(parent: string, dir: string, expected: string) {
    if (expected !== this.scope(parent) + '.' + (await stat(dir, { bigint: true })).ctimeNs)
      throw conflict();
  }
  forgetDirectory(path: string) {
    for (const [parent, children] of this.publishedByParent) {
      if (parent !== path && !parent.startsWith(path + '/')) continue;
      for (const id of children.values()) this.published.delete(id);
      this.publishedByParent.delete(parent);
    }
  }
  private async directory(path: string, cursor?: string) {
    // Bind continuations to this conversation, directory and publication before
    // opening a caller-supplied path. A directory replacement also retires them.
    const scope = this.scope(path);
    if (cursor && !cursor.startsWith(scope + '.')) throw conflict();
    return withPinnedDirectory(join(this.root, path), async (dir) => {
      const stamp = await stat(dir, { bigint: true });
      const id = scope + '.' + stamp.ctimeNs;
      if (cursor && !cursor.startsWith(id + ':')) throw conflict();
      const entries = await children(dir, path);
      const start = cursor ? Number(cursor.split(':')[1]) : 0;
      if (
        cursor &&
        (!Number.isSafeInteger(start) ||
          start <= 0 ||
          start >= entries.length ||
          cursor !== id + ':' + start)
      )
        throw conflict();
      const page: ConversationFiles = { files: [] };
      let bytes = 0;
      for (let i = start; i < entries.length; i++) {
        if (i - start === conversationFilePageSize) {
          page.nextCursor = id + ':' + i;
          break;
        }
        const entry = entries[i]!;
        checkEntry(entry);
        const item = entry.directory ? entry.path : await this.file(dir, entry.path);
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > pageByteLimit) {
          page.nextCursor = id + ':' + i;
          break;
        }
        if (typeof item === 'string') (page.directories ??= []).push(item);
        else page.files.push(item);
      }
      if (page.directories?.length) page.directoryRevision = id;
      // Forget deleted siblings without walking cached descendants or touching
      // unopened directories. Keep revisions for files on subsequent pages.
      const siblings = this.publishedByParent.get(path || '.');
      if (siblings?.size && !cursor) {
        const current = new Set(
          entries.filter((entry) => !entry.directory).map((entry) => entry.path)
        );
        for (const [name, fileId] of siblings)
          if (!current.has(name)) {
            siblings.delete(name);
            this.published.delete(fileId);
          }
      }
      return page;
    });
  }
  private async branch(path: string, cursor?: string) {
    const preview = cursor ? this.previews.get(cursor) : undefined;
    if (cursor && preview?.path !== path) throw conflict();
    if (cursor) this.previews.delete(cursor);
    const iterator = preview?.iterator ?? branchEntries(this.root, path);
    const page: ConversationFiles = { files: [] };
    let bytes = 0;
    let deferred = preview?.deferred;
    for (let count = 0; count < conversationFilePageSize; count++) {
      const entry = deferred ?? (await iterator.next()).value;
      if (!entry) return page;
      deferred = undefined;
      checkEntry(entry);
      const item = entry.directory
        ? entry.path
        : await withPinnedDirectory(dirname(join(this.root, entry.path)), (dir) =>
            this.file(dir, entry.path)
          );
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > pageByteLimit) {
        deferred = entry;
        break;
      }
      if (typeof item === 'string') (page.directories ??= []).push(item);
      else page.files.push(item);
      if (entry.last) return page;
    }
    // Do not peek: advancing the iterator can open the next directory.
    page.nextCursor = randomUUID();
    if (this.previews.size >= 8) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(page.nextCursor, { path, iterator, ...(deferred ? { deferred } : {}) });
    return page;
  }
  private async lookup(request: string) {
    const path = request.replace(/^(?:files|inbox|output)\//u, '');
    if (!path || path.split('/', 1)[0] === preferenceFile || path.trim() !== path)
      return { files: [] };
    // Older output aliases must not silently resolve to an input with the same name.
    if (request.startsWith('output/')) {
      const names = await withPinnedDirectory(this.root, (dir) => readdir(dir));
      for (const name of names)
        if (/^previous-output(?:-\d+)?$/u.test(name) && (await this.lookupFile(name + '/' + path)))
          return { files: [] };
    }
    const file = await this.lookupFile(path);
    return { files: file ? [file] : [] };
  }
  async lookupFile(path: string) {
    const parent = dirname(join(this.root, path));
    const exists = await lstat(parent).catch(missing);
    if (!exists) return;
    return withPinnedDirectory(parent, async (dir) => {
      const metadata = await lstat(join(dir, basename(path))).catch(missing);
      if (!metadata || metadata.isDirectory()) return;
      assertRegularFileMetadata(metadata);
      return projectConversationFile(
        this.nodeId,
        this.conversationId,
        path,
        metadata,
        this.published
      );
    });
  }
}
function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  return undefined;
}
