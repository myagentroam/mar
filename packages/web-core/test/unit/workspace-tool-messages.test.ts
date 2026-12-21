import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { i18n } from '../../src/service/locale-preference-service.js';

describe.each(['zh-CN', 'en-US'] as const)('workspace tool messages in %s', (locale) => {
  it('resolves every fixed message used by the independent tools and file workbench', () => {
    const components = [
      {
        path: 'workbench/WorkbenchSurface.vue',
        requiredKeys: ['generated.workbenchSurface.connectionOffline']
      },
      {
        path: 'workspace/WorkspaceFilesPanel.vue',
        requiredKeys: ['generated.workspaceInspector.confirmDeletion']
      },
      {
        path: 'workspace/WorkspaceContentSearch.vue',
        requiredKeys: ['generated.workspaceInspector.searchFileContents']
      },
      {
        path: 'workspace/WorkspaceGitChanges.vue',
        requiredKeys: ['generated.workspaceInspector.changesViewFlat']
      },
      {
        path: 'workspace/WorkspaceGitHistory.vue',
        requiredKeys: ['generated.workspaceInspector.copyCommitId']
      },
      {
        path: 'workspace/WorkspaceFileWorkbench.vue',
        requiredKeys: ['generated.workspaceInspector.fileDownload']
      }
    ] as const;
    for (const { path, requiredKeys } of components) {
      const source = readFileSync(new URL(`../../src/view/${path}`, import.meta.url), 'utf8');
      const keys = [
        ...source.matchAll(
          /'((?:generated|gitWorktrees|gitSync|workspaceWatch|workspaceDisplayFilter)\.[\w.-]+)'/gu
        )
      ].map((match) => match[1]!);
      for (const key of requiredKeys) expect(keys, `${path}: ${key}`).toContain(key);
      for (const key of keys) expect(i18n.global.te(key, locale), `${locale}: ${key}`).toBe(true);
    }
  });
});
