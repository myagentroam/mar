import type { ChangeEntry, ChangeListEntry } from '../model/workspace-git.js';

type FileRow = ChangeEntry & {
  readonly states: readonly ChangeEntry['state'][];
  readonly removeAdded: boolean;
};

export type GitChangeItem = FileRow | Extract<ChangeListEntry, { directory: true }>;

export interface HeadRestoreSelection {
  readonly paths: readonly string[];
  readonly removeAdded: readonly string[];
}

function* ancestorPaths(path: string): Iterable<string> {
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
    yield path.slice(0, slash);
}

/** Tree and Flat share one row per changed file; untracked repositories are read-only rows. */
export function groupGitChangeItems(entries: readonly ChangeListEntry[]): readonly GitChangeItem[] {
  const grouped = new Map<string, GitChangeItem>();
  for (const entry of entries) {
    if (entry.directory) {
      // A staged deletion and an untracked nested repository may share a path.
      // Keep the deletion visible so a parent restore cannot silently skip it.
      const file = grouped.get(entry.path);
      if (file && !file.directory)
        grouped.set(entry.path, {
          ...file,
          restoreUnavailable: file.restoreUnavailable ?? 'OCCUPIED'
        });
      grouped.set(`${entry.path}/`, entry);
      continue;
    }
    const previous = grouped.get(entry.path);
    const file = previous && !previous.directory ? previous : undefined;
    const states = [...new Set([...(file?.states ?? []), entry.state])].sort();
    const representative = file && entry.state === 'UNTRACKED' ? file : entry;
    const unavailable =
      file?.restoreUnavailable ??
      entry.restoreUnavailable ??
      (grouped.has(`${entry.path}/`) || (states.length > 1 && states.includes('UNTRACKED'))
        ? 'OCCUPIED'
        : undefined);
    grouped.set(entry.path, {
      ...representative,
      states,
      removeAdded:
        entry.state === 'STAGED'
          ? entry.change === 'ADDED'
          : file?.states.includes('STAGED')
            ? file.removeAdded
            : entry.state === 'UNSTAGED' && entry.change === 'ADDED',
      diffAvailable: file?.diffAvailable === true || entry.diffAvailable,
      ...(unavailable === undefined ? {} : { restoreUnavailable: unavailable })
    });
  }
  // A file/directory replacement can obstruct restore in either direction.
  const untrackedParents = new Set<string>();
  for (const entry of grouped.values()) {
    if (!entry.directory && !entry.states.includes('UNTRACKED')) continue;
    for (const ancestor of ancestorPaths(entry.path)) untrackedParents.add(ancestor);
  }
  return [...grouped.values()].map((entry) => {
    if (entry.directory || entry.state === 'UNTRACKED' || entry.restoreUnavailable) return entry;
    if (untrackedParents.has(entry.path)) return { ...entry, restoreUnavailable: 'OCCUPIED' };
    for (const ancestor of ancestorPaths(entry.path)) {
      const file = grouped.get(ancestor);
      if (
        (file && !file.directory && file.states.includes('UNTRACKED')) ||
        grouped.has(`${ancestor}/`)
      )
        return { ...entry, restoreUnavailable: 'OCCUPIED' };
    }
    return entry;
  });
}

export function headRestoreSelection(
  entries: readonly GitChangeItem[]
): HeadRestoreSelection | undefined {
  const tracked = entries.filter(isTrackedChange);
  if (!tracked.length || tracked.some((entry) => entry.restoreUnavailable)) return undefined;
  return {
    paths: tracked.map((entry) => entry.path).sort(),
    removeAdded: tracked
      .filter((entry) => entry.removeAdded)
      .map((entry) => entry.path)
      .sort()
  };
}

function isTrackedChange(entry: GitChangeItem): entry is FileRow {
  return !entry.directory && entry.state !== 'UNTRACKED';
}

export function canDeleteUntrackedChange(entry: ChangeEntry): boolean {
  return entry.state === 'UNTRACKED' && !entry.deleteUntrackedUnavailable;
}

export function untrackedDeletePaths(entries: readonly GitChangeItem[]): readonly string[] {
  return entries
    .filter((entry) => !entry.directory && canDeleteUntrackedChange(entry))
    .map((entry) => entry.path)
    .sort();
}

interface Directory {
  readonly name: string;
  readonly path: string;
  readonly directories: Map<string, Directory>;
  readonly files: GitChangeItem[];
}

export type GitChangeTreeRow =
  | { readonly kind: 'entry'; readonly depth: number; readonly entry: GitChangeItem }
  | {
      readonly kind: 'folder';
      readonly depth: number;
      readonly path: string;
      readonly name: string;
      readonly expanded: boolean;
      readonly fileCount: number;
      readonly hasTrackedChanges: boolean;
      readonly selection: HeadRestoreSelection | undefined;
      readonly untrackedPaths: readonly string[];
    };

function directory(name: string, path: string): Directory {
  return { name, path, directories: new Map(), files: [] };
}

/** Tree is a presentation of one complete repo snapshot, independent of the DOM render window. */
export function buildGitChangeTree(entries: readonly GitChangeItem[]): readonly GitChangeTreeRow[] {
  const root = directory('', '');
  for (const entry of entries) {
    let current = root;
    for (const segment of entry.path.split('/').slice(0, -1)) {
      let child = current.directories.get(segment);
      if (child === undefined) {
        child = directory(segment, current.path === '' ? segment : `${current.path}/${segment}`);
        current.directories.set(segment, child);
      }
      current = child;
    }
    current.files.push(entry);
  }
  const rows: GitChangeTreeRow[] = [];
  function append(parent: Directory, depth: number): GitChangeItem[] {
    const entries = [...parent.files];
    for (let child of parent.directories.values()) {
      let name = child.name;
      while (child.files.length === 0 && child.directories.size === 1) {
        child = child.directories.values().next().value!;
        name += `/${child.name}`;
      }
      const index = rows.length;
      const nested = append(child, depth + 1);
      rows.splice(index, 0, {
        kind: 'folder',
        name,
        path: child.path,
        depth,
        expanded: true,
        fileCount: nested.length,
        hasTrackedChanges: nested.some(isTrackedChange),
        selection: headRestoreSelection(nested),
        untrackedPaths: untrackedDeletePaths(nested)
      });
      entries.push(...nested);
    }
    for (const entry of parent.files) {
      rows.push({ kind: 'entry', entry, depth });
    }
    return entries;
  }
  append(root, 0);
  return rows;
}

export function visibleGitChangeRows(
  rows: readonly GitChangeTreeRow[],
  collapsed: ReadonlySet<string> | undefined
): readonly GitChangeTreeRow[] {
  if (!collapsed?.size) return rows;
  const visible: GitChangeTreeRow[] = [];
  let collapsedDepth = Infinity;
  for (const row of rows) {
    if (row.depth > collapsedDepth) continue;
    if (row.kind === 'folder' && collapsed.has(row.path)) {
      visible.push({ ...row, expanded: false });
      collapsedDepth = row.depth;
    } else {
      visible.push(row);
      collapsedDepth = Infinity;
    }
  }
  return visible;
}
