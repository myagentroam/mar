import { describe, expect, it } from 'vitest';
import { historyFileRows } from '../../src/util/git-history-file-tree.js';

describe('Git History file tree', () => {
  it('compacts a directory chain without merging its only file into the directory row', () => {
    const file = { path: 'src/main/java/App.java', change: 'MODIFIED' };
    const folder = {
      kind: 'DIRECTORY',
      label: 'src/main/java',
      name: 'java',
      path: 'src/main/java',
      depth: 0,
      expanded: false
    };
    expect(historyFileRows([file], [])).toEqual([folder]);
    expect(historyFileRows([file], [folder.path])).toEqual([
      { ...folder, expanded: true },
      { kind: 'FILE', file, name: 'App.java', depth: 1 }
    ]);
  });

  it('keeps both sides of a file-to-directory replacement visible', () => {
    const removed = { path: 'src/config', change: 'DELETED' };
    const added = { path: 'src/config/app/default.json', change: 'ADDED' };
    expect(historyFileRows([added, removed], ['src', 'src/config/app'])).toEqual([
      { kind: 'DIRECTORY', name: 'src', label: 'src', path: 'src', depth: 0, expanded: true },
      { kind: 'FILE', name: 'config', file: removed, depth: 1 },
      {
        kind: 'DIRECTORY',
        name: 'app',
        label: 'config/app',
        path: 'src/config/app',
        depth: 1,
        expanded: true
      },
      { kind: 'FILE', name: 'default.json', file: added, depth: 2 }
    ]);
  });
});
