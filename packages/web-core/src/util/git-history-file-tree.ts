import type { HistoryFile } from '../model/workspace-git.js';

type HistoryFileEntry = {
  readonly kind: 'FILE';
  readonly file: HistoryFile;
  readonly name: string;
};

type HistoryDirectory = {
  readonly kind: 'DIRECTORY';
  readonly path: string;
  readonly name: string;
  readonly children: HistoryEntry[];
};

type HistoryEntry = HistoryDirectory | HistoryFileEntry;
type HistoryFileRow = { readonly depth: number } & (
  | HistoryFileEntry
  | (Omit<HistoryDirectory, 'children'> & { readonly label: string; readonly expanded: boolean })
);

/** History projects only a commit's changed files, not the repository's directory contents. */
export function historyFileRows(
  files: readonly HistoryFile[],
  expandedDirectories: readonly string[]
): readonly HistoryFileRow[] {
  const root: HistoryEntry[] = [];
  const directories = new Map<string, HistoryDirectory>();
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    const parts = file.path.split('/').filter(Boolean);
    let children = root;
    let path = '';
    for (const name of parts.slice(0, -1)) {
      path = path === '' ? name : `${path}/${name}`;
      let directory = directories.get(path);
      if (directory === undefined) {
        directory = { kind: 'DIRECTORY', name, path, children: [] };
        directories.set(path, directory);
        children.push(directory);
      }
      children = directory.children;
    }
    children.push({ kind: 'FILE', file, name: parts.at(-1) ?? file.path });
  }

  const expandedPaths = new Set(expandedDirectories);
  const rows: HistoryFileRow[] = [];
  function append(entries: readonly HistoryEntry[], depth: number): void {
    for (const entry of entries) {
      if (entry.kind === 'FILE') {
        rows.push({ ...entry, depth });
        continue;
      }
      let { name: label } = entry;
      let directory = entry;
      // The commit listing is already available, so the chain is compact even while collapsed.
      while (directory.children.length === 1 && directory.children[0]?.kind === 'DIRECTORY') {
        directory = directory.children[0];
        label += `/${directory.name}`;
      }
      const { kind, name, path, children } = directory;
      const expanded = expandedPaths.has(path);
      rows.push({ kind, name, path, label, depth, expanded });
      if (expanded) append(children, depth + 1);
    }
  }
  append(root, 0);
  return rows;
}
