import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';
import { NodeDatabase } from '../../src/database.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

it('patches only owned settings and keeps new defaults and unrelated configuration across reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-settings-patch-'));
  directories.push(root);
  const path = join(root, 'node.sqlite');
  const database = new NodeDatabase(path, 'node-settings');
  const workspace = database.saveWorkspace({ path: '/new', kind: 'DIRECTORY', gitSummary: null });
  expect(workspace.settings).toEqual({
    git: { preserveGitConfig: false, includeParentRepository: true }
  });
  expect(database.getRunnerDefaults()).toEqual([]);
  database.raw.prepare('UPDATE node_settings SET settings=? WHERE id=1').run(
    JSON.stringify({
      future: { enabled: false, extra: 'keep' },
      runnerDefaults: { codex: { modelId: 'old', effort: 'low', access: 'auto' } }
    })
  );
  database.raw
    .prepare('UPDATE workspaces SET settings=json_patch(settings, ?) WHERE id=?')
    .run(
      JSON.stringify({ future: { enabled: false }, git: { futurePolicy: 'keep' } }),
      workspace.id
    );
  database.saveRunnerDefaults({
    runner: 'codex',
    modelId: 'new',
    effort: 'high',
    access: 'full-access'
  });
  database.saveRunnerDefaults({
    runner: 'opencode',
    modelId: 'second',
    effort: '',
    access: 'default'
  });
  database.setWorkspaceGitPolicy(workspace.id, true, false);
  database.setWorkspaceGitPolicy(workspace.id, false);
  database.saveWorkspace({ path: workspace.path, kind: 'DIRECTORY', gitSummary: null });
  expect(() => database.raw.exec("UPDATE node_settings SET settings='[]'")).toThrow();
  expect(() => database.raw.exec("UPDATE workspaces SET settings='[]'")).toThrow();
  database.close();
  const reopened = new NodeDatabase(path, 'node-settings');
  try {
    expect(reopened.getNodeSettings()).toEqual({
      future: { enabled: false, extra: 'keep' },
      runnerDefaults: {
        codex: { modelId: 'new', effort: 'high', access: 'full-access' },
        opencode: { modelId: 'second', effort: '', access: 'default' }
      }
    });
    expect(reopened.getWorkspace(workspace.id)?.settings).toEqual({
      future: { enabled: false },
      git: { preserveGitConfig: false, includeParentRepository: false, futurePolicy: 'keep' }
    });
    expect(reopened.getWorkspace(workspace.id)?.includeParentRepository).toBe(false);
    expect(reopened.getRunnerDefaults()).toEqual([
      { runner: 'codex', modelId: 'new', effort: 'high', access: 'full-access' },
      { runner: 'opencode', modelId: 'second', effort: '', access: 'default' }
    ]);
  } finally {
    reopened.close();
  }
});
