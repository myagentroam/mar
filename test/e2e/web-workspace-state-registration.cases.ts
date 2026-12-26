import { sessionWatchSnapshot } from './support/web-workspace-state-fixture.js';
import { expect, test } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  mockEmptyWorkspaceFiles,
  json
} from './support/web-console-api.js';

test('Returning to a Workspace Tab restores its Inspector without leaking another Workspace state', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let diffStarted = false;
  let releaseDiff!: () => void;
  let workspaceOneChanged = false;
  let workspaceTwoChanged = false;
  let workspaceOneReads = 0;
  let workspaceTwoReads = 0;
  await page.route('**/api/workspaces/workspace-1/git/fetch?**', (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  const workspaceChanges = {
    branch: 'main',
    changes: [{ path: 'src/main.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }],
    repositories: [
      {
        repositoryPath: '',
        repositoryName: 'project-1',
        source: 'ROOT',
        branch: 'main',
        changes: [
          { path: 'src/main.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
        ]
      }
    ]
  };
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project-1', kind: 'GIT_WORKSPACE' },
        { id: 'workspace-2', path: '/project-2', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-2\/files(?:\?.*)?$/, (route) => {
    workspaceTwoReads += 1;
    const name = workspaceTwoChanged ? 'after-switch.txt' : 'README.md';
    return json(route, {
      files: {
        entries: [{ path: name, name, kind: 'FILE', size: 12 }],
        nextCursor: null
      }
    });
  });
  await page.route(/\/api\/workspaces\/workspace-2\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-2',
        workspaceId: 'workspace-2',
        runner: 'codex',
        externalSessionId: 'thread-2',
        customTitle: '工作区二会话',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'DIRECTORY',
      [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 12 }]
    )
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'thread-1',
        customTitle: '工作区一会话',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'GIT_WORKSPACE',
      undefined,
      workspaceChanges
    )
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) => {
    workspaceOneReads += 1;
    return json(route, {
      ...workspaceChanges,
      branch: workspaceOneChanged ? 'feature/refreshed' : 'main',
      repositories: workspaceChanges.repositories.map((repository) => ({
        ...repository,
        branch: workspaceOneChanged ? 'feature/refreshed' : 'main'
      }))
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/changes\/diff(?:\?.*)?$/, async (route) => {
    diffStarted = true;
    await new Promise<void>((resolve) => (releaseDiff = resolve));
    return json(route, {
      diff: {
        binary: false,
        afterText: 'export const value = 2;\n',
        text: '@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n'
      }
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: 'project-1' }).click();
  const gitChangesTab = page.getByRole('tab', { name: /Git (?:Changes|变更)/ });
  await expect(gitChangesTab).toHaveAttribute('aria-selected', 'false');
  await gitChangesTab.click();
  await expect(gitChangesTab).toHaveAttribute('aria-selected', 'true');
  // Opening the embedded preview transfers focus to its frame. Establish the draft first.
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('工作区一的草稿');
  await expect(composer).toHaveValue('工作区一的草稿');
  const diffButton = page.getByRole('button', { name: '查看 src/main.ts 的 Diff' });
  await diffButton.click();
  await expect.poll(() => diffStarted).toBe(true);
  await expect(diffButton).toBeEnabled();
  await expect(composer).toHaveValue('工作区一的草稿');
  await page.getByRole('button', { name: '关闭文件窗口', exact: true }).click();

  await tree.getByRole('button', { name: 'project-2' }).click();
  await expect(page.getByText('README.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: '文件' })).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveValue('');

  workspaceOneChanged = true;
  const readsBeforeReturn = workspaceOneReads;
  await page.getByRole('tab', { name: /project-1/ }).click();
  await expect(gitChangesTab).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => workspaceOneReads).toBeGreaterThan(readsBeforeReturn);
  await expect(page.locator('.current-changes .current-branch')).toHaveText('feature/refreshed');
  await expect(page.getByRole('button', { name: '查看 src/main.ts 的 Diff' })).toBeEnabled();
  await expect(composer).toHaveValue('工作区一的草稿');
  releaseDiff();

  let oldFilesStarted = false;
  let releaseOldFiles!: () => void;
  const oldFilesResponse = new Promise<void>((resolve) => (releaseOldFiles = resolve));
  await page.unroute(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/);
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, async (route) => {
    oldFilesStarted = true;
    await oldFilesResponse;
    return json(route, { error: { code: 'CAPABILITY_UNAVAILABLE' } }, 404);
  });
  await page.getByRole('tab', { name: '文件' }).click();
  await expect.poll(() => oldFilesStarted).toBe(true);

  workspaceTwoChanged = true;
  const filesReadsBeforeReturn = workspaceTwoReads;
  await page.getByRole('tab', { name: /project-2/ }).click();
  const staleFailure = page.waitForResponse(
    (response) =>
      /\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/.test(response.url()) &&
      response.status() === 404
  );
  releaseOldFiles();
  await staleFailure;
  await expect.poll(() => workspaceTwoReads).toBeGreaterThan(filesReadsBeforeReturn);
  await expect(page.getByText('after-switch.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('目标节点当前不支持此只读资源。')).toHaveCount(0);
});
test('Workspace registration uses an independent action target and cancellation preserves the active Workspace and draft', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: ['node-1', 'node-2'].map((id) => ({
        id,
        platform: 'linux',
        architecture: 'x64',
        connected: true,
        disabled: false,
        workspaceCreatable: true,
        capabilities: { codex: { available: true, version: '0.146' } }
      }))
    })
  );
  await page.route('**/api/workspaces?nodeId=node-2', (route) => json(route, { workspaces: [] }));
  let directoryTarget: string | null = null;
  await page.route(/\/api\/workspace-directories(?:\?.*)?$/, (route) => {
    directoryTarget = new URL(route.request().url()).searchParams.get('nodeId');
    return json(route, {
      directory: {
        homePath: '/home/node',
        currentPath: '/home/node',
        parentPath: null,
        browseRoots: ['/home/node'],
        selectable: true,
        entries: [
          { name: 'candidate', path: '/home/node/candidate', selectable: true },
          { name: 'other', path: '/home/node/other', selectable: true }
        ],
        truncated: false
      }
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  const welcome = page.getByRole('heading', { name: '选择一个工作区', exact: true });
  const dialog = page.getByRole('dialog', { name: '登记工作区' });
  const nodeWithoutWorkspaces = tree.getByRole('button', { name: /node-2/ });
  await expect(welcome).toBeVisible();
  await nodeWithoutWorkspaces.click();
  await expect(welcome).toBeVisible();
  await nodeWithoutWorkspaces.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加工作区', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(welcome).toBeVisible();
  await expect.poll(() => directoryTarget).toBe('node-2');
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).toHaveCount(0);
  await expect(welcome).toBeVisible();
  directoryTarget = null;
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('保留当前草稿');
  await tree.getByRole('button', { name: /node-2/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加工作区', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect.poll(() => directoryTarget).toBe('node-2');
  const candidate = dialog.getByRole('button', { name: 'candidate', exact: true });
  const other = dialog.getByRole('button', { name: 'other', exact: true });
  const candidateRow = dialog.getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'candidate', exact: true })
  });
  const otherRow = dialog.getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'other', exact: true })
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['daylight', 'dark']) {
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.classList.toggle('dark', theme !== 'daylight');
      }, theme);
      await candidate.click();
      const colors = await candidate.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--mar-fill-selection)';
        probe.style.color = 'var(--mar-text-primary)';
        element.append(probe);
        const style = getComputedStyle(probe);
        const selected = style.backgroundColor;
        const color = style.color;
        probe.style.backgroundColor = 'var(--mar-fill-row-hover)';
        const hover = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { selected, color, hover };
      });
      await expect(candidateRow).toHaveCSS('background-color', colors.selected);
      await expect(candidate).toHaveCSS('color', colors.color);
      await expect(candidate).toHaveCSS('border-radius', '6px');
      await candidate.hover();
      await expect(candidateRow).toHaveCSS('background-color', colors.selected);
      await other.hover();
      await expect(otherRow).toHaveCSS('background-color', colors.hover);
    }
  }
  const selection = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
  );
  expect(selection.workspace).toEqual({ nodeId: 'node-1', workspaceId: 'workspace-1' });
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /^project\b/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(composer).toHaveValue('保留当前草稿');
});
test('Workspace activation is immediate, Node groups create no independent selection, and stale responses cannot overwrite the new Workspace', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let releaseMetadata!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  });
  let slowRequests = 0;
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: ['node-1', 'node-2'].map((id) => ({
        id,
        platform: 'linux',
        architecture: 'x64',
        connected: true,
        disabled: false,
        capabilities: { codex: { available: true, version: '0.146' } }
      }))
    })
  );
  await page.route('**/api/workspaces?nodeId=node-2', async (route) => {
    slowRequests += 1;
    await blocked;
    return json(route, {
      workspaces: [{ id: 'workspace-2', path: '/slow-project', kind: 'DIRECTORY' }]
    });
  });
  await page.route('**/api/nodes/node-2/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: { available: false, reasonCode: 'UNAVAILABLE' }
      }
    })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-2(?:&|$)/, (route) =>
    json(route, { profiles: [], defaults: [] })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-2(?:&.*)?$/, (route) =>
    json(route, { sessions: [], nextCursor: null })
  );
  await page.addInitScript(() =>
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.tabs.v1',
      JSON.stringify([
        {
          id: 'node-1:workspace-1',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          label: 'project',
          lastActiveAt: 1
        },
        {
          id: 'node-2:workspace-2',
          nodeId: 'node-2',
          workspaceId: 'workspace-2',
          label: 'slow-project',
          lastActiveAt: 2
        }
      ])
    )
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const first = page.getByRole('tab', { name: /^project\b/ });
  const slow = page.getByRole('tab', { name: /slow-project/ });
  await first.click();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('工作区一草稿');
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-2/ })
    .click();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveValue('工作区一草稿');
  await slow.click();
  await expect(slow).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.workspace-selection-panel .mar-page-loading-state')).toBeVisible();
  await expect.poll(() => slowRequests).toBeGreaterThanOrEqual(1);
  const selection = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
  );
  expect(selection).toEqual({ workspace: { nodeId: 'node-2', workspaceId: 'workspace-2' } });
  await first.click();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveValue('工作区一草稿');
  releaseMetadata();
  await expect(
    page.locator('.workspace-tree').getByRole('button', { name: 'slow-project', exact: true })
  ).toBeVisible();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveValue('工作区一草稿');
  const final = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
  );
  expect(final.workspace).toEqual({ nodeId: 'node-1', workspaceId: 'workspace-1' });
  expect(final).not.toHaveProperty('nodeId');
});
test('Workspaces restore target drafts first and failed background refreshes cannot switch back', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
  await page.route(/\/api\/workspaces\/workspace-2\/changes(?:\?.*)?$/, (route) =>
    json(route, { changes: [] })
  );
  let node1WorkspaceRequests = 0;
  let failNode1Refresh = false;
  let releaseNode1Refresh!: () => void;
  const node1RefreshBlocked = new Promise<void>((resolve) => {
    releaseNode1Refresh = resolve;
  });
  await page.route('**/api/workspaces?nodeId=node-1', async (route) => {
    node1WorkspaceRequests += 1;
    if (node1WorkspaceRequests > 1 && failNode1Refresh) {
      await node1RefreshBlocked;
      return json(route, { error: { code: 'NODE_REFRESH_FAILED' } }, 503);
    }
    return json(route, {
      workspaces: [{ id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' }]
    });
  });
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: ['node-1', 'node-2'].map((id) => ({
        id,
        platform: 'linux',
        architecture: 'x64',
        connected: true,
        disabled: false,
        capabilities: {
          codex: { available: true, version: '0.146' },
          claudeCode: { available: true, version: '2.1' }
        }
      }))
    })
  );
  await page.route('**/api/workspaces?nodeId=node-2', (route) =>
    json(route, {
      workspaces: [{ id: 'workspace-2', path: '/project-node-2', kind: 'DIRECTORY' }]
    })
  );
  await page.route('**/api/nodes/node-2/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: { available: false, reasonCode: 'UNAVAILABLE' }
      }
    })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-2(?:&|$)/, (route) =>
    json(route, { profiles: [], defaults: [] })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-2(?:&.*)?$/, (route) =>
    json(route, { sessions: [], nextCursor: null })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project' }).click();
  await page.getByRole('textbox', { name: '输入消息' }).fill('Node 1 的草稿');

  await tree.getByRole('button', { name: /node-2/ }).click();
  await tree.getByRole('button', { name: 'project-node-2' }).click();
  await expect(page.getByRole('tab', { name: /project-node-2/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  failNode1Refresh = true;
  const requestsBeforeSwitch = node1WorkspaceRequests;
  const nodeOneTab = page.getByRole('tab', { name: 'project', exact: true });
  await nodeOneTab.click();

  await expect.poll(() => node1WorkspaceRequests).toBe(requestsBeforeSwitch + 1);
  await expect(nodeOneTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('Node 1 的草稿');
  releaseNode1Refresh();
  await expect(page.getByRole('alert')).toContainText('工作区加载失败');
  await expect(page.getByRole('alert')).toContainText('NODE_REFRESH_FAILED');
  await expect(nodeOneTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('Node 1 的草稿');
  failNode1Refresh = false;
  await nodeOneTab.click();
  await expect(nodeOneTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('textbox', { name: '输入消息' })).toBeEditable();
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('Node 1 的草稿');
});
test('Three Workspace Tabs use the same activation flow to restore their session-list caches', async ({
  page
}) => {
  await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let blockNextNode1Manifest = false;
  let markNextWorkspace1Snapshot = false;
  let releaseNode1Manifest: (() => void) | undefined;
  const delayedNode1Manifest = new Promise<void>((resolve) => {
    releaseNode1Manifest = resolve;
  });
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: ['node-1', 'node-2'].map((id) => ({
        id,
        platform: 'linux',
        architecture: 'x64',
        connected: true,
        disabled: false,
        capabilities: { codex: { available: true, version: '0.146' } }
      }))
    })
  );
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    if (blockNextNode1Manifest) {
      blockNextNode1Manifest = false;
      await delayedNode1Manifest;
    }
    return json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: [{ id: 'default', label: 'Default shell', isDefault: true }]
        }
      }
    });
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project-1', kind: 'DIRECTORY' },
        { id: 'workspace-3', path: '/project-3', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route('**/api/workspaces?nodeId=node-2', (route) =>
    json(route, {
      workspaces: [{ id: 'workspace-2', path: '/project-2', kind: 'DIRECTORY' }]
    })
  );
  await page.route('**/api/nodes/node-2/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: { available: false, reasonCode: 'UNAVAILABLE' }
      }
    })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-2(?:&|$)/, (route) =>
    json(route, { profiles: [], defaults: [] })
  );
  const initialWatchRequests = new Map<string, number>();
  await page.route(/\/api\/workspaces\/workspace-[123]\/watch$/, (route) => {
    const workspaceId =
      route
        .request()
        .url()
        .match(/workspaces\/(workspace-\d+)\/watch$/)?.[1] ?? '';
    const suffix = workspaceId.slice(-1);
    const request = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
    const initialRequest =
      request.mode === 'initial' ? (initialWatchRequests.get(workspaceId) ?? 0) + 1 : undefined;
    if (initialRequest !== undefined) initialWatchRequests.set(workspaceId, initialRequest);
    const markedSnapshot =
      request.mode === 'initial' && workspaceId === 'workspace-1' && markNextWorkspace1Snapshot;
    if (markedSnapshot) markNextWorkspace1Snapshot = false;
    return fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: `session-${suffix}`,
        workspaceId,
        runner: 'codex',
        externalSessionId: `thread-${suffix}`,
        customTitle: markedSnapshot ? '会话 1 回切快照' : `会话 ${suffix}`,
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'DIRECTORY'
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project-1' }).click();
  await expect(page.getByText('会话 1', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(page.getByRole('treeitem', { name: 'src/main.ts', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: 'project-3' }).click();
  await expect(page.getByText('会话 3', { exact: true })).toBeVisible();
  await tree.getByRole('button', { name: /node-2/ }).click();
  await tree.getByRole('button', { name: 'project-2' }).click();
  await expect(page.getByText('会话 2', { exact: true })).toBeVisible();

  blockNextNode1Manifest = true;
  markNextWorkspace1Snapshot = true;
  await page.getByRole('tab', { name: /project-1/ }).click();
  await expect(page.getByText('会话 1 回切快照', { exact: true })).toBeVisible();
  await expect(page.locator('.workbench-aside-panel:visible')).toBeVisible();
  await expect(page.locator('.workbench-aside-panel:visible')).not.toContainText(
    '节点离线或未声明只读 Files 能力'
  );
  await expect(page.locator('.workbench-aside-panel:visible')).toBeVisible();
  await expect(page.locator('.workbench-aside-panel:visible')).not.toContainText('加载中');
  releaseNode1Manifest?.();
  await expect(page.getByRole('treeitem', { name: 'src/main.ts', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /project-3/ }).click();
  await expect(page.getByText('会话 3', { exact: true })).toBeVisible();
  expect(initialWatchRequests.get('workspace-1')).toBe(2);
  expect(initialWatchRequests.get('workspace-3')).toBe(2);
  expect(initialWatchRequests.get('workspace-2')).toBe(1);
});
test('Cached sessions in the same Workspace avoid duplicate list synchronization and Session Watch recreation', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let sessionListRequests = 0;
  let initialWatchRequests = 0;
  await page.route(/\/api\/agent-sessions\?nodeId=node-1/, (route) => {
    if (route.request().headers()['x-mar-e2e-workspace-watch-snapshot'] !== '1')
      sessionListRequests += 1;
    return route.fallback();
  });
  const cachedSession = {
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'codex' as const,
    externalSessionId: 'vscode-thread-1',
    activity: 'IDLE' as const,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await page.route(/\/api\/agent-sessions\/session-1\/watch(?:\?.*)?$/, (route) => {
    const request = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
    if (request.mode === 'initial') initialWatchRequests += 1;
    return fulfillMockSessionWatch(
      page,
      route,
      cachedSession,
      sessionWatchSnapshot(cachedSession, '缓存的会话内容')
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await expect(page.getByText('缓存的会话内容')).toBeVisible();
  await page.locator('.session-list .session-link').first().click();

  await expect.poll(() => initialWatchRequests).toBe(1);
  expect(sessionListRequests).toBe(0);
});
test('Tab switching and manual refresh preserve session caches and reconcile new Workspace Watch snapshots', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(page, ['workspace-2']);
  let initialWatchRequests = 0;
  let releaseRefresh: (() => void) | undefined;
  const delayedRefresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let manualSessionListRequests = 0;
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/another-project', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-[12]\/watch$/, async (route) => {
    const workspaceId =
      route
        .request()
        .url()
        .match(/workspaces\/(workspace-\d+)\/watch$/)?.[1] ?? '';
    const request = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
    if (request.mode === 'initial') {
      initialWatchRequests += 1;
      if (initialWatchRequests === 3) await delayedRefresh;
    }
    const suffix = workspaceId.slice(-1);
    return fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: `session-${suffix}`,
        workspaceId,
        runner: 'codex',
        externalSessionId: `thread-${suffix}`,
        customTitle: `会话 ${suffix}`,
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'DIRECTORY'
    );
  });
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    manualSessionListRequests += 1;
    return json(route, {
      sessions: [
        {
          id: 'session-1',
          workspaceId: 'workspace-1',
          runner: 'codex',
          externalSessionId: 'thread-1',
          customTitle: '会话 1',
          activity: 'IDLE',
          control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
        }
      ],
      nextCursor: null
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: 'project', exact: true }).click();
  await expect(page.getByText('会话 1', { exact: true })).toBeVisible();
  await tree.getByRole('button', { name: 'another-project' }).click();
  await expect(page.getByText('会话 2', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^project\b/ }).click();
  await expect.poll(() => initialWatchRequests).toBe(3);
  await expect(page.getByText('会话 1', { exact: true })).toBeVisible();
  await expect(page.locator('.session-list .session-link')).toHaveCount(1);
  releaseRefresh?.();
  await expect(page.getByText('会话 1', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新当前工作区会话' }).click();
  await expect.poll(() => manualSessionListRequests).toBe(1);
  expect(initialWatchRequests).toBe(3);
  await expect(page.getByText('会话 1', { exact: true })).toBeVisible();
  await expect(page.locator('.session-list .session-link')).toHaveCount(1);
});
test('Each Workspace retains only five session details and evicts the oldest by LRU', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const sessions = Array.from({ length: 6 }, (_, index) => ({
    id: `session-${index + 1}`,
    workspaceId: 'workspace-1',
    runner: 'codex' as const,
    externalSessionId: `thread-${index + 1}`,
    activity: 'IDLE' as const,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  const fallbackSession = sessions[0];
  if (!fallbackSession) {
    throw new Error('LRU session fixture must include at least one session');
  }
  const detailRequests = new Map<string, number>();
  await page.route('**/api/agent-sessions?nodeId=node-1*', (route) => json(route, { sessions }));
  await page.route(/\/api\/agent-sessions\/session-\d+\?nodeId=node-1$/, (route) => {
    const id =
      route
        .request()
        .url()
        .match(/agent-sessions\/(session-\d+)/)?.[1] ?? 'session-1';
    return json(route, {
      session: sessions.find((session) => session.id === id) ?? fallbackSession
    });
  });
  await page.route(/\/api\/agent-sessions\/session-\d+\/runs\?nodeId=node-1$/, (route) =>
    json(route, { runs: [] })
  );
  await page.route(/\/api\/agent-sessions\/session-\d+\/watch(?:\?.*)?$/, (route) => {
    const id =
      route
        .request()
        .url()
        .match(/agent-sessions\/(session-\d+)/)?.[1] ?? 'session-1';
    detailRequests.set(id, (detailRequests.get(id) ?? 0) + 1);
    const session = sessions.find((item) => item.id === id) ?? fallbackSession;
    return fulfillMockSessionWatch(
      page,
      route,
      session,
      sessionWatchSnapshot(session, id, Number(id.slice('session-'.length)))
    );
  });
  await page.route(/\/api\/agent-sessions\/session-\d+\/context\?nodeId=node-1$/, (route) =>
    json(route, { context: null })
  );
  await page.route('**/api/workspaces/workspace-1/queue?nodeId=node-1&sessionId=*', (route) =>
    json(route, { queue: { version: 0, paused: false, items: [] } })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  const rows = page.locator('.session-list .session-link');
  for (let index = 0; index < 6; index += 1) {
    await rows.nth(index).click();
    await expect.poll(() => detailRequests.get(`session-${index + 1}`)).toBe(1);
    await expect(
      page.getByRole('article').filter({ hasText: `session-${index + 1}` })
    ).toBeVisible();
  }
  for (let index = 0; index < 6; index += 1) {
    await rows.nth(index).click();
    if ([...detailRequests.values()].reduce((total, count) => total + count, 0) > 6) break;
  }
  await expect
    .poll(() => [...detailRequests.values()].reduce((total, count) => total + count, 0))
    .toBeGreaterThan(6);
});
test('Unknown or unavailable Workbench Manifests keep session controls read-only', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: false, reasonCode: 'STALE' }
      }
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();

  await expect(page.getByText('节点 Workbench 能力不可用：STALE。', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveAttribute('readonly');
  const sessions = page.getByRole('complementary', { name: '工作区会话' });
  await expect(sessions.getByRole('button', { name: '新建会话', exact: true })).toBeDisabled();
  await expect(sessions.getByRole('button', { name: '刷新当前工作区会话' })).toBeDisabled();
  expect(writes).toEqual([]);
});
test('Layout and unsent drafts are persisted only in the current browser session storage', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await page.getByRole('textbox', { name: '输入消息' }).fill('只在当前标签保留');
  await page.getByRole('button', { name: '收起侧栏' }).click();

  await expect
    .poll(() =>
      page.evaluate(() => ({
        layout: sessionStorage.getItem('mar.account.v1.1.mar.workbench.layout.v1'),
        draft: sessionStorage.getItem('mar.account.v1.1.mar.workbench.draft.node-1.workspace-1')
      }))
    )
    .toEqual({
      layout: JSON.stringify({
        sidebarCollapsed: true,
        expandedNodeIds: ['node-1'],
        nodeOrder: [],
        workspaceOrderByNode: { 'node-1': ['workspace-1'] }
      }),
      draft: JSON.stringify({
        input: '只在当前标签保留',
        skillTokens: [],
        references: [],
        sessionDraftsMigrated: true
      })
    });
  expect(writes).toEqual([]);
});
