import { randomUUID } from 'node:crypto';
import {
  conversationFilePageSize,
  type ConversationFileProjection,
  type ConversationFilesInput,
  type ConversationFiles
} from '@myagentroam/protocol';

// Index only the Node's immutable published view. A new publication retires all its cursors.
type File = ConversationFileProjection;
interface Listing {
  id: string;
  items: (File | string)[];
}
interface Directory {
  entries: Map<string, Directory | File>;
  listing?: Listing;
}
const indexes = new WeakMap<readonly File[], Directory>();
function index(files: readonly File[]) {
  const cached = indexes.get(files);
  if (cached) return cached;
  const root: Directory = { entries: new Map() };
  for (const file of files) {
    const parts = file.relativePath.split('/');
    const name = parts.pop()!;
    let parent = root;
    for (const part of parts) {
      let child = parent.entries.get(part);
      if (!child) {
        child = { entries: new Map() };
        parent.entries.set(part, child);
      }
      if (!('entries' in child)) throw new Error('CONVERSATION_FILE_INVALID');
      parent = child;
    }
    parent.entries.set(name, file);
  }
  indexes.set(files, root);
  return root;
}
function children(directory: Directory, prefix: string): Listing {
  if (directory.listing) return directory.listing;
  const items = [...directory.entries]
    .sort(
      ([a, left], [b, right]) =>
        Number('entries' in right) - Number('entries' in left) ||
        a.localeCompare(b, 'en-US') ||
        Buffer.compare(Buffer.from(a), Buffer.from(b))
    )
    .map(([name, item]) => ('entries' in item ? prefix + name : item));
  return (directory.listing = { id: randomUUID(), items });
}

export function conversationFilePage(
  files: readonly File[],
  input: ConversationFilesInput
): ConversationFiles {
  let path = input.path ?? '';
  // Lookup accepts virtual message paths, never filesystem paths. A migrated output
  // must not resolve to the unrelated input now occupying its old name.
  if (input.view === 'lookup') {
    const output = path.startsWith('output/');
    path = path.replace(/^(?:files|inbox|output)\//u, '');
    if (
      output &&
      files.some(
        (file) =>
          /^previous-output(?:-\d+)?\//u.test(file.relativePath) &&
          file.relativePath.slice(file.relativePath.indexOf('/') + 1) === path
      )
    )
      return { files: [] };
  }
  let target: Directory | File | undefined = index(files);
  if (path)
    for (const part of path.split('/'))
      target = target && 'entries' in target ? target.entries.get(part) : undefined;
  if (input.view === 'lookup') return { files: target && !('entries' in target) ? [target] : [] };
  if (!target || !('entries' in target)) {
    if (input.cursor) throw new Error('CONVERSATION_FILE_CONFLICT');
    return { files: [] };
  }
  const prefix = path ? path + '/' : '';
  const listing = children(target, prefix);
  // Only an explicit folder deletion preview may enumerate descendants, still in bounded pages.
  const branch = input.view === 'branch';
  const id = listing.id + (branch ? '-branch' : '');
  let start = 0;
  if (input.cursor) {
    start = Number(input.cursor.split(':')[1]);
    if (!Number.isSafeInteger(start) || start <= 0 || input.cursor !== id + ':' + start)
      throw new Error('CONVERSATION_FILE_CONFLICT');
  }
  const items = branch ? files : listing.items;
  if (input.cursor && start >= items.length) throw new Error('CONVERSATION_FILE_CONFLICT');
  const page: ConversationFiles = { files: [] };
  let bytes = 0,
    count = 0;
  for (let i = start; i < items.length; i++) {
    const item = items[i]!;
    if (branch && (typeof item === 'string' || !item.relativePath.startsWith(prefix))) continue;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (count === conversationFilePageSize || bytes > 192 * 1024) {
      page.nextCursor = id + ':' + i;
      break;
    }
    if (typeof item === 'string') (page.directories ??= []).push(item);
    else page.files.push(item);
    count++;
  }
  return page;
}
