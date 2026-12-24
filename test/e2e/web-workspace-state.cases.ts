import { mockWorkspaceSite } from './support/workspace-html-site.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { serializeComposerTag } from '../../packages/protocol/src/composer-tags.js';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  emitMockSessionEvent,
  mockConsoleApi,
  mockEmptyWorkspaceFiles,
  json
} from './support/web-console-api.js';

function sessionWatchSnapshot(
  session: { readonly id: string; readonly workspaceId: string },
  text: string,
  sequence = 1,
  kind: 'assistant_message' | 'user_message' = 'assistant_message'
) {
  return {
    kind: 'session-watch-snapshot',
    sequence,
    session,
    runs: [],
    queue: { version: 0, paused: false, items: [] },
    context: null,
    conversation: {
      unit: 'SEGMENT',
      source: 'official',
      readAt: sequence,
      latestVisibleAt: sequence,
      nextCursor: null,
      snapshotSequence: sequence,
      segments: [
        {
          id: `turn-${session.id}:segment:0`,
          sessionId: session.id,
          turnId: `turn-${session.id}`,
          runId: null,
          index: 0,
          status: 'SUCCEEDED',
          startedAt: sequence,
          completedAt: sequence,
          items: [
            {
              id: `item-${session.id}`,
              sessionId: session.id,
              turnId: `turn-${session.id}`,
              runId: null,
              parentItemId: null,
              sourceSequence: null,
              revision: 1,
              kind,
              status: 'COMPLETED',
              startedAt: sequence,
              completedAt: sequence,
              payload: { text, format: 'markdown', model: null }
            }
          ]
        }
      ]
    }
  };
}

// Workspace tabs, cache, LRU, and read-only fallback

test('modal blocks the activity shortcut without stealing focus and restores it after close', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const activity = page.locator('.activity-center-trigger').first();
  await expect(activity).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Control+Shift+O');
  const input = page.locator('.quick-open-dialog').getByRole('textbox');
  await expect(input).toBeVisible();
  await input.focus();
  await page.keyboard.press('Control+Shift+E');
  await expect(activity).toHaveAttribute('aria-expanded', 'false');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).not.toBeVisible();
  await page.keyboard.press('Control+Shift+E');
  await expect(activity).toHaveAttribute('aria-expanded', 'true');
});

test('Quick Open keyboard selection navigates to a session through the shared shortcut dispatcher', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  await mockEmptyWorkspaceFiles(page, ['workspace-1']);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect(page.locator('.session-row').first()).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  const input = page.locator('.quick-open-dialog').getByRole('textbox');
  await expect(input).toBeFocused();
  await page
    .locator('.quick-open-dialog')
    .getByRole('button', { name: '会话', exact: true })
    .click();
  await expect(page.locator('.quick-open-results [role="option"]').first()).toBeVisible();
  await input.focus();
  await page.keyboard.press('Enter');
  await expect(input).not.toBeVisible();
  await expect(page.locator('.session-row.selected')).toBeVisible();
});

async function prepareNetwork(
  page: Page,
  filesAvailable = true,
  beforeNavigation?: () => Promise<void>,
  options?: {
    readonly queued?: boolean;
    readonly paged?: boolean;
    readonly userAttachments?: string;
    readonly activityRunning?: boolean;
    readonly sessionGroups?: boolean;
    readonly unsupported?: boolean;
    readonly browser?: boolean;
    readonly beforeSessionWatch?: (sessionId: string) => Promise<void> | undefined;
  }
) {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69',
    options?.browser
  );
  if (options?.activityRunning)
    await page.route(/\/api\/notifications(?:\?.*)?$/, (route) =>
      json(route, {
        notifications: [],
        recentRuns: [
          {
            nodeId: 'node-1',
            runId: 'tree-run-3',
            workspaceId: 'workspace-1',
            sessionId: 'tree-3',
            sessionTitle: '树会话 3',
            runner: 'codex',
            status: 'RUNNING',
            createdAt: 1,
            startedAt: 1,
            completedAt: null,
            sortAt: 1,
            updatedAt: 1,
            version: 1
          }
        ]
      })
    );
  const sessions = [1, 2, 3].map((index) => ({
    id: `tree-${index}`,
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: `native-tree-${index}`,
    customTitle: `树会话 ${index}`,
    sessionGroup: index === 1 ? 'MAIN' : 'CHILD',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  const node = (index: number) => ({
    id: `tree-${index}`,
    parentSessionId: index === 1 ? null : `tree-${index - 1}`,
    title: `树会话 ${index}`,
    runner: 'codex',
    activity: index === 3 ? 'RUNNING' : 'IDLE',
    status: index === 3 ? 'RUNNING' : 'IDLE',
    lastActivityAt: 0
  });
  const queries: Array<{ treeAnchor?: string }> = [];
  let legacyTreeReads = 0;
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: filesAvailable, reasonCode: null, htmlPreview: true },
        git: { available: false, reasonCode: null },
        terminal: { available: false, reasonCode: null },
        ...(options?.browser && {
          browser: { apiVersion: 1, nodeGeneration: 'mock-node-generation', ice: false },
          browserVnc: true
        }),
        ...(!options?.unsupported ? { sessionCollaboration: true } : {}),
        sessionAside: { apiVersion: 1 },
        ...(options?.sessionGroups ? { sessionGroups: { apiVersion: 1 } } : {})
      }
    })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
    json(route, { sessions, nextCursor: null })
  );
  await page.route(/\/api\/agent-sessions\/tree-[123]\?nodeId=node-1$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return json(route, { session: sessions.find((item) => item.id === id) });
  });
  await page.route(/\/api\/agent-sessions\/tree-[123]\/tree(?:\?.*)?$/, (route) => {
    legacyTreeReads++;
    return json(route, {}, 500);
  });
  await page.route('**/api/agent-sessions/tree-*/turns?**', (route) =>
    json(route, { unit: 'SEGMENT', nextCursor: null, segments: [] })
  );
  await page.route(/\/api\/agent-sessions\/tree-[123]\/watch(?:\?.*)?$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const session = sessions.find((item) => item.id === id)!;
    if (route.request().method() === 'DELETE') return json(route, { released: true });
    const pending = options?.beforeSessionWatch?.(id);
    if (pending !== undefined) await pending;
    const snapshot = sessionWatchSnapshot(
      session,
      options?.userAttachments === undefined
        ? `正文 ${id}`
        : `正文 ${id}\n${options.userAttachments}`,
      1,
      options?.userAttachments === undefined ? 'assistant_message' : 'user_message'
    );
    const queue = options?.queued
      ? {
          version: 1,
          paused: true,
          items: [
            {
              queueItemId: 'queued-tree',
              sessionId: id,
              workspaceId: session.workspaceId,
              runner: session.runner,
              clientMessageId: 'queued-tree-message',
              sessionTitle: session.customTitle,
              content: '待执行消息',
              createdAt: 2
            }
          ]
        }
      : snapshot.queue;
    if (options?.paged) {
      const segment = snapshot.conversation.segments[0]!;
      const item = segment.items[0]!;
      segment.items.unshift({
        ...item,
        id: 'earlier-item',
        payload: { ...item.payload, text: 'Earlier message.\n\n'.repeat(60) }
      });
    }
    return fulfillMockSessionWatch(page, route, session, {
      ...snapshot,
      queue,
      conversation: { ...snapshot.conversation, nextCursor: options?.paged ? 'older-page' : null }
    });
  });
  await page.route(/\/api\/agent-sessions\/tree-[123]\/(context|runs)\?nodeId=node-1$/, (route) =>
    json(
      route,
      new URL(route.request().url()).pathname.endsWith('/context')
        ? { context: null }
        : { runs: [] }
    )
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, async (route) => {
    await beforeNavigation?.();
    return fulfillMockWorkspaceWatch(
      page,
      route,
      undefined,
      'DIRECTORY',
      undefined,
      undefined,
      (query) => {
        queries.push(query);
        const index = Number(query.treeAnchor?.split('-').at(-1));
        return {
          sessions: query.sessionIds.map((id) => node(Number(id.split('-').at(-1)))),
          summaries: query.summaryAnchors.map((id) => ({
            anchorSessionId: id,
            descendantCount: 1,
            activeCount: 1,
            runningCount: 1,
            sleepingCount: 0,
            hasRunningCollaborators: true,
            hasActiveDescendants: true
          })),
          tree: query.treeAnchor
            ? {
                anchorSessionId: query.treeAnchor,
                parent: index > 1 ? node(index - 1) : null,
                nodes: [2, 3].filter((item) => item > index).map(node),
                truncated: false
              }
            : null,
          ...(query.treeAnchor
            ? {
                collaboration: {
                  anchor: node(index),
                  peers: index === 3 ? [node(1)] : [],
                  sharing: [],
                  truncated: false
                }
              }
            : {}),
          missingSessionIds: []
        };
      }
    );
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const mobile = (page.viewportSize()?.width ?? 1280) < 768;
  if (mobile) await selectMobileMode(page, '工作');
  else await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  if (mobile) await page.getByRole('button', { name: '打开会话列表', exact: true }).click();
  await page.locator('.session-link').filter({ hasText: '树会话 1' }).click();
  await expect(page.getByText('正文 tree-1', { exact: true })).toBeVisible();
  return { queries, legacyTreeReads: () => legacyTreeReads };
}

function networkDialog(page: Page) {
  return page.getByRole('dialog', { name: '协作网络', exact: true });
}

async function chooseNetworkSession(
  page: Page,
  id = 'tree-2',
  destination: 'main' | 'aside' = 'aside'
) {
  const dialog = networkDialog(page);
  const node = dialog.locator(`[data-network-node="${id}"]`);
  await node.locator('.network-node').hover();
  await node.locator('.network-node-more').click();
  await page
    .getByRole('menuitem', { name: destination === 'main' ? '在主工作面打开' : '在侧栏打开' })
    .click();
  await expect(dialog).toHaveCount(0);
}

function setNodeConnection(page: Page, online: boolean) {
  return page.evaluate((value) => {
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(id: string, online: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket.emitNodeConnection('node-1', value);
  }, online);
}

test('Quick Open refreshes workspaces on disconnect and reconnect without reopening', async ({
  page
}) => {
  await prepareNetwork(page);
  await page.keyboard.press('Control+Shift+O');
  const dialog = page.getByRole('dialog', { name: '快速打开' });
  await dialog.getByRole('button', { name: '工作区', exact: true }).click();
  const project = dialog.getByRole('option').filter({ hasText: 'project' });
  await expect(project).toBeVisible();
  await setNodeConnection(page, false);
  await expect(project).toHaveCount(0);
  await setNodeConnection(page, true);
  await expect(project).toBeVisible();
});

for (const [surface, opener] of [
  ['sessions', '打开会话列表'],
  ['inspector', '打开辅助工作面']
] as const) {
  test(`Mobile Workspace releases the ${surface} scrim during reconnect`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const gate = Promise.withResolvers<void>();
    let reconnecting = false;
    await prepareNetwork(page, true, undefined, {
      beforeSessionWatch: () => (reconnecting ? gate.promise : undefined)
    });
    const main = page.locator('.workspace-grid > .conversation-panel');
    const input = main.locator('.composer-input');
    const scrim = page.locator('.workspace-surface-scrim');
    const open = page.getByRole('button', { name: opener, exact: true });
    await input.fill('保留草稿');
    await open.click();
    await expect(scrim).toBeVisible();
    reconnecting = true;
    try {
      await page.evaluate(() => {
        (
          window as unknown as { __consoleMockWorkbenchWebSocket: { closeActive(): void } }
        ).__consoleMockWorkbenchWebSocket.closeActive();
      });
      await expect(main.locator('.composer-working')).toHaveText('正在重新连接');
      await expect(scrim).toHaveCount(0);
      await expect(main.getByText('正文 tree-1', { exact: true })).toBeInViewport();
      await expect(input).not.toBeEditable();
      await page.screenshot({
        path: testInfo.outputPath('reconnecting.png'),
        animations: 'disabled'
      });
    } finally {
      gate.resolve();
    }
    await expect(input).toBeEditable();
    await expect(input).toHaveValue('保留草稿');
    await expect(scrim).toHaveCount(0);
    await open.click();
    await expect(scrim).toBeVisible();
  });
}

test('Offline Workspace restores Main and Aside without renewing navigation or session watches', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const input = main.locator('.composer-input');
  await input.fill('project draft');
  const other = {
    id: 'other-session',
    workspaceId: 'workspace-2',
    runner: 'codex',
    externalSessionId: 'native-other',
    customTitle: 'Other session',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await mockEmptyWorkspaceFiles(page, ['workspace-2']);
  await page.route('**/api/agent-sessions/other-session?**', (route) =>
    json(route, { session: other })
  );
  await page.route('**/api/agent-sessions/other-session/watch', (route) =>
    fulfillMockSessionWatch(page, route, other, sessionWatchSnapshot(other, 'Other history'))
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/other', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route('**/api/workspaces/workspace-2/watch', (route) =>
    fulfillMockWorkspaceWatch(page, route, other, 'DIRECTORY')
  );
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '刷新工作区' }).click();
  await tree.getByRole('button', { name: 'other', exact: true }).click();
  await page.locator('.session-link').filter({ hasText: 'Other session' }).click();
  await expect(main.getByText('Other history', { exact: true })).toBeVisible();
  await input.fill('other draft');
  await setNodeConnection(page, false);
  await expect(main.locator('.composer-working')).toHaveText('节点离线');
  const reads: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'DELETE' && /^\/api\/(agent-sessions|workspaces)\b/.test(path))
      reads.push(path);
  });
  await page.getByRole('tab', { name: /^project/ }).click();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside).toHaveAttribute('inert', '');
  await expect(input).toHaveValue('project draft');
  await expect(input).not.toBeEditable();
  await expect(page.locator('.session-link').filter({ hasText: '树会话 1' })).toBeVisible();
  await page.getByRole('tab', { name: /^other/ }).click();
  await expect(main.getByText('Other history', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('other draft');
  await expect(input).not.toBeEditable();
  await page.getByRole('tab', { name: /^project/ }).click();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
  await setNodeConnection(page, true);
  await expect
    .poll(() => reads)
    .toEqual(
      expect.arrayContaining([
        '/api/workspaces/workspace-1/watch',
        '/api/agent-sessions/tree-1/watch',
        '/api/agent-sessions/tree-2/watch'
      ])
    );
  await expect(aside.locator('.composer-input')).toBeEditable();
  await expect(main.locator('.composer-input')).toBeEditable();
});

test('Offline Workspace retains the open session and draft until the Node returns', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await prepareNetwork(page, true, undefined, { queued: true, paged: true });
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const main = page.locator('.workspace-grid > .conversation-panel');
  const input = main.locator('.composer-input');
  const status = main.locator('.composer-working');
  const connect = (online: boolean) => setNodeConnection(page, online);
  const draft = '保留这段草稿 /plan';
  await input.fill(draft);
  await expect(main.locator('.command-picker').getByRole('option', { name: /plan/ })).toBeVisible();
  const queue = main.locator('.queue-item');
  await queue.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = queue.locator('textarea');
  await editor.fill('尚未保存的编辑');
  const aside = page.locator('.workspace-aside');
  const mainBounds = () =>
    main.evaluate(({ offsetLeft, offsetWidth }: HTMLElement) => [offsetLeft, offsetWidth] as const);
  await expect(aside).toBeVisible();
  const list = page.locator('.workspace-grid > .conversation-sidebar');
  const session = list.locator('[data-session-id="tree-1"]');
  const file = aside.locator('[data-file-path="src/main.ts"]');
  await expect(session).toBeVisible();
  await expect(file).toBeVisible();
  const expanded = await mainBounds();
  await connect(false);
  await expect(editor).not.toBeEditable();
  await expect(queue.locator('.queue-item-actions button:enabled')).toHaveCount(0);
  await expect(status).toHaveText('节点离线');
  await expect(status.locator('[data-mar-icon="connection-off"]')).toBeVisible();
  await expect(page.locator('.workspace-offline-placeholder, .readonly-banner')).toHaveCount(0);
  await expect(session).toBeVisible();
  await expect(file).toBeVisible();
  await expect(file).toBeDisabled();
  await expect(list).toHaveAttribute('inert', '');
  await expect(aside).toHaveAttribute('inert', '');
  expect(await mainBounds()).toEqual(expanded);
  await expect(input).not.toBeEditable();
  await expect(main.locator('.conversation-header-tools')).toHaveCount(0);
  await expect(main.locator('.conversation-title-text')).toHaveText('树会话 1');
  await expect(main.locator('.command-picker')).toHaveCount(0);
  await input.press('End');
  await input.press('Enter');
  await input.press('Control+Enter');
  await expect(input).toHaveValue(draft);
  await input.press('Home');
  await expect.poll(() => input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(0);
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/tree-1/turns?')) reads.push(request.url());
  });
  const scroll = main.locator('.conversation-scroll');
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(48);
  await scroll.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(main.getByText('Earlier message.', { exact: true }).first()).toBeInViewport();
  await expect(main.locator('.conversation-history-control')).toHaveCount(0);
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(main.getByText('正文 tree-1', { exact: true })).toBeInViewport();
    await expect(status).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath(`workspace-offline-${width}.png`),
      animations: 'disabled'
    });
  }
  expect(reads).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 800 });
  let manifestReads = 0;
  let releaseManifest!: () => void;
  const manifestGate = new Promise<void>((resolve) => (releaseManifest = resolve));
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    manifestReads++;
    await manifestGate;
    await route.fallback();
  });
  const manifestRead = page.waitForRequest('**/api/nodes/node-1/workbench-capabilities');
  try {
    await connect(true);
    await manifestRead;
    await expect(status).toHaveText('正在重新连接');
    await expect(file).toBeVisible();
    await expect(file).toBeDisabled();
    await expect(list).toHaveAttribute('inert', '');
    await expect(editor).not.toBeEditable();
    await expect(input).toHaveValue(draft);
  } finally {
    releaseManifest();
  }
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue('尚未保存的编辑');
  await expect(status).toHaveCount(0);
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(draft);
  await expect(main.locator('.command-picker')).toHaveCount(0);
  await expect(aside).toBeVisible();
  await expect(file).toBeEnabled();
  await expect(list).not.toHaveAttribute('inert');
  await expect(aside).not.toHaveAttribute('inert');
  const expandResources = page.getByRole('button', { name: '展开侧栏', exact: true });
  if (await expandResources.isVisible()) await expandResources.click();
  await expect.poll(mainBounds).toEqual(expanded);
  // A ready socket is not a confirmed session. Hold the replacement Watch open.
  let releaseSession!: () => void;
  const sessionGate = new Promise<void>((resolve) => (releaseSession = resolve));
  await page.route('**/api/agent-sessions/tree-1/watch', async (route) => {
    if (route.request().method() === 'POST') await sessionGate;
    await route.fallback();
  });
  const watchRead = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && request.url().endsWith('/agent-sessions/tree-1/watch')
  );
  try {
    await page.evaluate(() => {
      (
        window as unknown as { __consoleMockWorkbenchWebSocket: { closeActive(): void } }
      ).__consoleMockWorkbenchWebSocket.closeActive();
    });
    await expect(status).toHaveText('正在重新连接');
    await watchRead;
    await expect(status).toHaveText('正在重新连接');
    await expect(input).not.toBeEditable();
    await expect(editor).not.toBeEditable();
    await expect(file).toBeVisible();
    await expect(aside).toHaveAttribute('inert', '');
    await expect(list).toHaveAttribute('inert', '');
    expect(await mainBounds()).toEqual(expanded);
  } finally {
    releaseSession();
  }
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(draft);
  expect(manifestReads).toBe(1);
  await expect(file).toBeEnabled();
  await page.keyboard.press('Control+Shift+F');
  const search = aside.locator('.content-search input[type="text"]');
  await search.fill('unfinished search');
  await connect(false);
  await expect(status).toHaveText('节点离线');
  await expect(search).toBeVisible();
  await expect(search).toHaveValue('unfinished search');
  await connect(true);
  await expect(input).toBeEditable();
  await expect(search).toBeVisible();
  await expect(search).toHaveValue('unfinished search');
  await main.getByRole('button', { name: '收起辅助工作面' }).click();
  await expect(aside).toBeHidden();
  await page.locator('.workspace-grid').evaluate(async (grid) => {
    await Promise.all(grid.getAnimations().map((animation) => animation.finished));
  });
  await session.hover();
  await session.locator('.session-more-button').click();
  const menu = page.locator('.session-action-menu');
  await expect(menu).toBeVisible();
  const collapsed = await mainBounds();
  expect(collapsed[1]).toBeGreaterThan(expanded[1]);
  await connect(false);
  await expect(status).toHaveText('节点离线');
  await expect(menu).toBeHidden();
  expect(await mainBounds()).toEqual(collapsed);
  await connect(true);
  await expect(input).toBeEditable();
  await expect(aside).toBeHidden();
  await session.hover();
  await session.locator('.session-more-button').click();
  await expect(menu).toBeVisible();
});

test('Nodes without collaboration retain Aside actions without a fallback viewer', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { queries } = await prepareNetwork(page, true, undefined, { unsupported: true });
  const main = page.locator('.workspace-grid > .conversation-panel');
  await expect(
    main.locator('.conversation-header-tools').getByRole('button', { name: /协作网络|会话树/ })
  ).toHaveCount(0);
  await main.locator('.conversation-title-button').click();
  await expect(page.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /协作网络|会话树/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const row = page.locator('[data-session-id="tree-1"]');
  await row.hover();
  await row.locator('.session-more-button').click();
  await expect(page.getByRole('menuitem', { name: '在侧栏打开' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /协作网络|会话树/ })).toHaveCount(0);
  expect(queries).toHaveLength(0);
  await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(
    page.locator('.workspace-aside').getByText('正文 tree-1', { exact: true })
  ).toBeVisible();
  await expect
    .poll(() => queries.at(-1))
    .toMatchObject({ sessionIds: ['tree-1'], summaryAnchors: [] });
});

test('collaboration and node icon badges retain surface isolation on desktop and mobile', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page, true, undefined, { activityRunning: true });
  const networkButton = page.getByRole('button', { name: '查看协作网络' }).first();
  const networkDot = networkButton.locator('.collaboration-active-indicator');
  const nodeButton = page.locator('.workspace-tree').getByRole('button', { name: /node-1/ });
  const nodeDot = nodeButton.locator('.state-dot');
  const activityButton = page.locator('.activity-center-trigger').first();
  const activityDot = activityButton.locator('.activity-entry-running');
  await expect(activityDot).toBeVisible();
  await expect(networkDot).toBeVisible();
  await expect(nodeDot).toHaveClass(/ready/);
  let onlineColor = '';
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 768) await expect(page.locator('.workspace-aside')).toBeHidden();
    for (const theme of ['daylight', 'dark']) {
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await page.mouse.move(width - 10, 850);
      const colors: string[] = [];
      for (const button of [networkButton, nodeButton, activityButton]) {
        if (width < 768 && button === nodeButton)
          await page.getByRole('button', { name: '工作', exact: true }).click();
        const geometry = await button.evaluate(
          (element, dotSelector) => {
            const icon = element.querySelector('svg')!.getBoundingClientRect();
            const dot = element.querySelector(dotSelector)!;
            const bounds = dot.getBoundingClientRect();
            return {
              icon: { x: icon.x, y: icon.y, width: icon.width, height: icon.height },
              dot: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
              shadow: getComputedStyle(dot).boxShadow,
              animation: getComputedStyle(dot).animationName,
              color: getComputedStyle(dot).backgroundColor,
              hitElement: document
                .elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
                ?.outerHTML.slice(0, 300),
              hit: element.contains(
                document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
              )
            };
          },
          button === networkButton
            ? '.collaboration-active-indicator'
            : button === nodeButton
              ? '.state-dot'
              : '.activity-entry-running'
        );
        const dotSize = button === networkButton ? 4 : 6;
        expect(geometry.dot.width).toBe(dotSize);
        expect(geometry.dot.height).toBe(dotSize);
        expect(geometry.dot.x + dotSize / 2).toBeGreaterThan(
          geometry.icon.x + geometry.icon.width / 2
        );
        expect(geometry.dot.y + dotSize / 2).toBeGreaterThan(
          geometry.icon.y + geometry.icon.height / 2
        );
        expect(geometry.shadow).toContain('0px 0px 0px 1.5px');
        if (button === networkButton)
          expect(geometry.hit, `${width}/${theme}: ${geometry.hitElement}`).toBe(true);
        expect(geometry.animation).toBe('none');
        colors.push(geometry.color);
      }
      const successColor = await page.evaluate(() => {
        const probe = document.createElement('span');
        document.body.append(probe);
        probe.style.color = 'var(--mar-control-color-success)';
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      expect(colors).toEqual([successColor, successColor, successColor]);
      onlineColor = successColor;
      if (width >= 768) {
        await networkButton.hover();
        const networkHover = await networkDot.evaluate((element) => ({
          shadow: getComputedStyle(element).boxShadow,
          buttonBackground: getComputedStyle(element.parentElement!).backgroundColor,
          surface: getComputedStyle(element.closest('.conversation-panel')!).backgroundColor
        }));
        expect(networkHover.buttonBackground).toBe('rgba(0, 0, 0, 0)');
        expect(networkHover.shadow).toContain(networkHover.surface);
      }
      await nodeButton.hover();
      const row = nodeButton.locator('..');
      const hover = await nodeDot.evaluate((element) => ({
        shadow: getComputedStyle(element).boxShadow,
        background: getComputedStyle(element.closest('.tree-node-row')!).backgroundColor
      }));
      expect(hover.shadow).toContain(hover.background);
      await row.evaluate((element) => element.classList.add('selected'));
      const selected = await nodeDot.evaluate((element) => ({
        shadow: getComputedStyle(element).boxShadow,
        background: getComputedStyle(element.closest('.tree-node-row')!).backgroundColor
      }));
      expect(selected.shadow).toContain(selected.background);
      await row.evaluate((element) => element.classList.remove('selected'));
      const spacing = await nodeButton.evaluate((element) => {
        const badge = element.querySelector('.state-dot')!.getBoundingClientRect();
        const label = element
          .querySelector('.tree-node-content > span:last-child')!
          .getBoundingClientRect();
        return label.left - badge.right;
      });
      expect(spacing).toBeGreaterThanOrEqual(1.5);
      await nodeButton.screenshot({
        path: test.info().outputPath(`node-badge-${width}-${theme}.png`)
      });
      if (width < 768) {
        await page.getByRole('button', { name: '工作', exact: true }).click();
        await expect(page.locator('.sidebar-scrim')).toHaveCount(0);
        await expect(page.locator('.workspace-aside')).toBeHidden();
      }
      await networkButton.screenshot({
        path: test.info().outputPath(`tree-badge-${width}-${theme}.png`)
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const expandSidebar = page.getByRole('button', { name: '展开侧栏' });
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await page.evaluate(() => {
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(id: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket.emitNodeConnection('node-1', false);
  });
  if (!(await nodeButton.isVisible())) await expandSidebar.click();
  await expect(nodeDot).toHaveClass(/offline/);
  await expect(nodeDot).toHaveCSS('animation-name', 'none');
  expect(await nodeDot.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
    onlineColor
  );
  await expect(nodeButton).toHaveAttribute('aria-label', /node-1/);
});

test('Workspace HTML links from Aside sessions open the shared site', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page, true, undefined, { browser: true });
  await page.context().route('**/api/html-preview/grants', (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ path: 'aside.html' });
    return json(route, { url: new URL('/html-preview-aside', page.url()).href });
  });
  await page
    .context()
    .route('**/html-preview-aside', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<h1>Aside document</h1>' })
    );
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'tree-2',
    runId: 'tree-run-2',
    item: {
      itemId: 'aside-html',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-tree-2:segment:0',
      segmentIndex: 0,
      payload: { text: '[Aside HTML](aside.html)', format: 'markdown', model: null }
    }
  });
  const link = aside.locator('.agent-markdown').getByRole('link', { name: 'Aside HTML' });
  await mockWorkspaceSite(page);
  const [preview] = await Promise.all([
    page.waitForEvent('popup'),
    link.click({ modifiers: ['Control'] })
  ]);
  await expect(
    preview
      .frameLocator('.html-preview-frame')
      .frameLocator('iframe[title]')
      .getByText('Aside document')
  ).toBeVisible();
  await preview.close();
  await link.click();
  await expect(aside.getByRole('tab', { name: 'aside.html', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(aside.locator('.node-browser')).toHaveCount(0);
  await expect(
    aside.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('saved workspace-1')
  ).toBeVisible();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 880, height: 900 });
  await expect(aside.locator('.workbench-aside-back')).toBeInViewport();
  const sessionTab = aside.getByRole('tab', { name: /树会话 2/ });
  await expect(sessionTab).toBeVisible();
  await sessionTab.click();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.locator('.workbench-aside-back')).toBeInViewport();
});

const listOnlySessionActions = /^(在侧栏打开|在主工作面打开|置顶|取消置顶|上移|下移|删除)$/u;

test('Session list and Quick Open open in Main even when the session is in Aside', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const cue = page.locator('.workbench-aside-session-location');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const row = page.locator('[data-session-id="tree-2"] .session-link');
  await row.click();
  await expect(main.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(row).toBeFocused();
  await expect(cue).toHaveCount(0);
  await page.locator('[data-session-id="tree-1"] .session-link').click();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  const quickOpen = page.locator('.quick-open-dialog');
  await quickOpen.getByRole('button', { name: '会话', exact: true }).click();
  await quickOpen.getByRole('button', { name: /^树会话 2 / }).click();
  await expect(main.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(cue).toHaveCount(0);
});

async function expectFullAsideCue(cue: Locator): Promise<void> {
  const outline = await cue.evaluate((element) => {
    const panel = element.closest('[role="tabpanel"]')!;
    const composer = panel.querySelector('.composer')!;
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-conversation-activity-fg)';
    composer.append(probe);
    const activityColor = getComputedStyle(probe).color;
    probe.remove();
    const rect = element.getBoundingClientRect();
    return {
      fillsPanel:
        rect.height === panel.getBoundingClientRect().height &&
        rect.width === panel.getBoundingClientRect().width,
      includesComposer: rect.bottom >= composer.getBoundingClientRect().bottom,
      leavesTabsOutside:
        rect.top >=
        panel.closest('aside')!.querySelector('[role="tablist"]')!.getBoundingClientRect().bottom,
      usesComposerColor: getComputedStyle(element).borderTopColor === activityColor
    };
  });
  expect(outline).toEqual({
    fillsPanel: true,
    includesComposer: true,
    leavesTabsOutside: true,
    usesComposerColor: true
  });
}

async function clickBrowserNotification(page: Page, id: string): Promise<void> {
  await page.evaluate((notificationId) => {
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'mar.workbench.notification.click', account: 'admin', id: notificationId }
      })
    );
  }, id);
}

test('Explicit New keeps the Main group when a pending Aside notification finishes', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const childWatch = Promise.withResolvers<void>();
  await prepareNetwork(page, true, undefined, {
    sessionGroups: true,
    beforeSessionWatch: (id) => (id === 'tree-2' ? childWatch.promise : undefined)
  });
  const main = page.locator('.workspace-grid > .conversation-panel');
  const mainGroup = page.locator('.conversation-sidebar input[value="MAIN"]');
  const aside = page.locator('.workspace-aside');
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'pending-child',
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'tree-2'
          },
          kind: 'run',
          title: 'Child finished',
          message: 'Run completed',
          read: false,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000
        }
      ]
    })
  );
  try {
    await expect(mainGroup).toBeChecked();
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    await clickBrowserNotification(page, 'pending-child');
    await expect(aside.getByRole('tabpanel', { name: '树会话 2' })).toBeFocused();
    await expect(aside.locator('.conversation-loading-initial')).toBeVisible();
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(main.locator('.conversation-empty')).toBeVisible();
    await expect(mainGroup).toBeChecked();
  } finally {
    childWatch.resolve();
  }

  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.locator('.conversation-loading-initial')).toHaveCount(0);
  await expect(mainGroup).toBeChecked();
  await expect(main.locator('.conversation-empty')).toBeVisible();
});

for (const mobile of [false, true]) {
  test(`Notification clicks and unread Workspace tabs locate the existing Aside on ${mobile ? 'mobile' : 'desktop'}`, async ({
    page
  }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    await prepareNetwork(page);
    const main = page.locator('.workspace-grid > .conversation-panel');
    const aside = page.locator('.workspace-aside');
    const cue = aside.locator('.workbench-aside-session-location');
    const asidePanel = aside.getByRole('tabpanel', { name: '树会话 2', exact: true });
    const mainText = main.getByText('正文 tree-1', { exact: true });
    const asideText = aside.getByText('正文 tree-2', { exact: true });
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    await expect(asideText).toBeVisible();
    await expect(cue).toHaveCount(0);
    const hideAside = async () => {
      if (mobile) await page.goBack();
      else await main.getByRole('button', { name: '收起辅助工作面' }).click();
      await expect(asideText).toBeHidden();
      await expect(mainText).toBeVisible();
    };
    await hideAside();

    const now = Date.now();
    const target = {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'tree-2'
    };
    const entry = (id: string) => ({
      id,
      target,
      kind: 'run',
      title: id,
      message: 'Run completed',
      read: false,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000
    });
    let notifications = [entry('aside-click'), entry('same-session')];
    const reads: string[] = [];
    await page.route('**/api/notifications', (route) => json(route, { notifications }));
    await page.route(/\/api\/notifications\/aside-(click|panel)\/read$/, (route) => {
      reads.push('unexpected single read');
      return json(route, {});
    });
    await page.route('**/api/notifications/session/read', (route) => {
      reads.push(route.request().postDataJSON().sessionId);
      notifications = notifications.map((item) => ({ ...item, read: true }));
      return json(route, {});
    });
    await clickBrowserNotification(page, 'aside-click');
    await expect(asideText).toBeVisible();
    if (!mobile) {
      await expect(asidePanel).toBeFocused();
      await expectFullAsideCue(cue);
    }
    await expect(cue).toHaveCount(0);
    const tab = page.getByRole('tab', { name: /project/ });
    await expect.poll(() => reads).toEqual(['tree-2']);
    await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
    await hideAside();

    const center = page.getByRole('button', { name: '会话与通知', exact: true });
    if (!mobile) {
      notifications.push(entry('aside-panel'), entry('panel-sibling'));
      await center.click();
      const activity = page.locator('.workbench-activity-panel:visible');
      await expect(center.locator('.activity-entry-count')).toHaveText('2');
      await activity.getByRole('tab', { name: /通知/ }).click();
      await activity.getByRole('button', { name: /^aside-panel/ }).click();
      await expect(asidePanel).toBeFocused();
      await expect(cue).toBeVisible();
      await expect(cue).toHaveCount(0);
      await expect.poll(() => reads).toEqual(['tree-2', 'tree-2']);
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await hideAside();
      await page.emulateMedia({ reducedMotion: 'reduce' });
    }
    notifications.push(entry('aside-unread'));
    await center.click();
    await expect(center.locator('.activity-entry-count')).toHaveText('1');
    await center.click();
    await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
    await tab.click();
    await expect(asideText).toBeVisible();
    if (!mobile) {
      await expect(asidePanel).toBeFocused();
      await expect(cue).toHaveCSS('animation-name', /aside-session-location-static/);
      await expect(cue).toHaveCount(0);
    }
    await expect
      .poll(() => reads)
      .toEqual(mobile ? ['tree-2', 'tree-2'] : ['tree-2', 'tree-2', 'tree-2']);
    await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
    await hideAside();
  });
}

test('A notification opens in Main without a cue when the desktop cannot show Aside', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const childText = '正文 tree-2';
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText(childText, { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(aside).toBeHidden();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'narrow',
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'tree-2'
          },
          kind: 'run',
          title: 'Run completed',
          message: '',
          read: false,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000
        }
      ]
    })
  );
  const reads: string[] = [];
  await page.route('**/api/notifications/session/read', (route) => {
    reads.push(route.request().postDataJSON().sessionId);
    return json(route, {});
  });
  await clickBrowserNotification(page, 'narrow');
  await expect.poll(() => reads).toEqual(['tree-2']);
  await expect(main.getByText(childText, { exact: true })).toBeVisible();
  const cue = aside.locator('.workbench-aside-session-location');
  await expect(cue).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(aside.getByText(childText, { exact: true })).toBeVisible();
  await expect(cue).toHaveCount(0);
});

test('live collaboration network uses Workspace Watch and routes nodes to Aside or Main', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { queries, legacyTreeReads } = await prepareNetwork(page);
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  const header = main.locator('.conversation-header');
  const title = header.locator('.conversation-title-button');
  const networkButton = main.getByRole('button', { name: '查看协作网络' });
  const tools = header.locator('.conversation-header-tools');
  const asideToggle = tools.getByRole('button', { name: '收起辅助工作面' });
  const aside = page.locator('.workspace-aside');
  const buttons = tools.getByRole('button');
  await expect(buttons).toHaveCount(3);
  await expect(buttons.nth(0)).toHaveAccessibleName('在当前会话中查找');
  await expect(buttons.nth(1)).toHaveAccessibleName('查看协作网络');
  await expect(buttons.nth(2)).toHaveAccessibleName('收起辅助工作面');
  await expect(asideToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(asideToggle).toHaveAttribute('aria-controls', (await aside.getAttribute('id'))!);
  await expect(header).not.toContainText('tree-1');
  await expect(header).toHaveCSS('border-bottom-width', '0px');
  const scroll = main.locator('.conversation-scroll');
  await expect(scroll).toHaveCSS(
    'padding-top',
    await page
      .locator('html')
      .evaluate((el) => `${parseFloat(getComputedStyle(el).fontSize) / 2}px`)
  );
  // The transparent title overlays the scroll area so the native scrollbar stays reachable.
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(main).toHaveCSS(
    'background-color',
    await scroll.evaluate((el) => getComputedStyle(el).backgroundColor)
  );
  const [headerBox, titleBox, networkBox] = await Promise.all([
    header.boundingBox(),
    title.boundingBox(),
    networkButton.boundingBox()
  ]);
  if (!headerBox || !titleBox || !networkBox) throw new Error('Missing header geometry');
  expect(headerBox.height).toBeLessThanOrEqual(52);
  expect(networkBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
  expect(networkBox.y + networkBox.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2, 0);
  expect(networkBox.y + networkBox.height).toBeLessThan(headerBox.y + headerBox.height);
  await main.screenshot({
    path: test.info().outputPath('conversation-header-desktop.png'),
    animations: 'disabled'
  });
  await asideToggle.click();
  await expect(aside).toBeHidden();
  await expect(networkButton.locator('.collaboration-active-indicator')).toBeVisible();
  await networkButton.click();
  const network = networkDialog(page);
  await expect(network.locator('.network-node-title')).toHaveText([
    '树会话 1',
    '树会话 2',
    '树会话 3'
  ]);
  await expect.poll(() => queries.some((query) => query.treeAnchor === 'tree-1')).toBe(true);
  const child = network.locator('[data-network-node="tree-2"]');
  await child.locator('.network-node').hover();
  const actions = child.locator('.network-node-more');
  await expect(actions).toHaveClass(/mar-icon-action/);
  await actions.click();
  await expect(
    page.getByRole('menuitem', { name: '在侧栏打开' }).locator('[data-mar-icon="split"]')
  ).toHaveCount(1);
  await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(
    page.locator('.workspace-aside').getByText('正文 tree-2', { exact: true })
  ).toBeVisible();
  await expect(network).toHaveCount(0);
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.locator('.workspace-aside').getByRole('button', { name: '查看协作网络' }).click();
  await expect(network.locator('[data-network-node="tree-1"]')).toContainText('树会话 1');
  await network.locator('[data-network-node="tree-3"] .network-node').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在主工作面打开' }).click();
  await expect(page.getByText('正文 tree-3', { exact: true })).toBeVisible();
  await expect(network).toHaveCount(0);
  await page.locator('.workspace-aside .conversation-title-button').click();
  const asideTitleMenu = page.locator('.conversation-title-menu:visible');
  await expect(asideTitleMenu.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await expect(asideTitleMenu.getByRole('menuitem', { name: listOnlySessionActions })).toHaveCount(
    0
  );
  await page.keyboard.press('Escape');
  await expect(page.locator('.workspace-grid > .conversation-panel')).toContainText('正文 tree-3');
  await expect(page.locator('.workspace-aside')).toContainText('正文 tree-2');
  const mainHeader = page.locator('.workspace-grid > .conversation-panel .conversation-header');
  const collapse = mainHeader.getByRole('button', { name: '收起辅助工作面' });
  await collapse.press('Space');
  const expand = mainHeader.getByRole('button', { name: '打开辅助工作面' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(expand).toBeFocused();
  await expect(aside).toBeHidden();
  await expand.press('Enter');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await expect(
    aside.locator('.conversation-header').getByRole('button', { name: '收起辅助工作面' })
  ).toHaveCount(0);
  await collapse.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expand.click();
  const filesTab = aside.getByRole('tab', { name: '文件', exact: true });
  await filesTab.click();
  await expect(filesTab).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(aside).toBeHidden();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.click();
  await expect(filesTab).toHaveAttribute('aria-selected', 'true');
  expect(legacyTreeReads()).toBe(0);
});

test('Mobile session title opens its actions without overlapping the collaboration network', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepareNetwork(page);
  const header = page.locator('.conversation-header');
  const title = header.locator('.conversation-title-button');
  const entry = header.getByRole('button', { name: '查看协作网络' });
  const tools = header.locator('.conversation-header-tools');
  await expect(tools.getByRole('button')).toHaveCount(4);
  await expect(tools.locator('[data-mar-icon]')).toHaveCount(4);
  const icons = await tools
    .locator('[data-mar-icon]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-mar-icon')));
  expect(icons).toEqual(['queue', 'search', 'collaboration-network', 'panel-right']);
  const [titleBounds, networkBounds, listBounds, searchBounds, asideBounds, headerBounds] =
    await Promise.all([
      title.boundingBox(),
      entry.boundingBox(),
      tools.getByRole('button', { name: '打开会话列表' }).boundingBox(),
      tools.getByRole('button', { name: '在当前会话中查找' }).boundingBox(),
      tools.getByRole('button', { name: '打开辅助工作面' }).boundingBox(),
      header.boundingBox()
    ]);
  const titleGap = listBounds!.x - (titleBounds!.x + titleBounds!.width);
  const searchGap = searchBounds!.x - (listBounds!.x + listBounds!.width);
  const networkGap = networkBounds!.x - (searchBounds!.x + searchBounds!.width);
  const toolsGap = asideBounds!.x - (networkBounds!.x + networkBounds!.width);
  const rightInset = headerBounds!.x + headerBounds!.width - (asideBounds!.x + asideBounds!.width);
  // Compact header tools have adjacent, non-overlapping touch targets.
  expect(searchGap).toBe(0);
  expect(networkGap).toBe(0);
  expect(networkGap).toBeCloseTo(toolsGap, 1);
  expect(titleGap).toBeGreaterThan(networkGap);
  expect(rightInset).toBeCloseTo(titleBounds!.x - headerBounds!.x, 1);
  const scroll = page.locator(
    '.conversation-header + .conversation-scroll-region .conversation-scroll'
  );
  await expect(scroll.getByText('正文 tree-1', { exact: true })).toBeVisible();
  const topInset = await scroll.evaluate(
    (element) =>
      parseFloat(getComputedStyle(element).paddingBlockStart) /
      parseFloat(getComputedStyle(document.documentElement).fontSize)
  );
  expect(topInset).toBeCloseTo(0.5);
  await page.screenshot({
    path: testInfo.outputPath('conversation-header-mobile.png'),
    animations: 'disabled'
  });
  await title.click();
  const titleMenu = page.locator('.conversation-title-menu');
  const actions = titleMenu.getByRole('menuitem');
  await expect(actions).toHaveText(['分享对话', '重命名', '查看协作网络', '复制会话 ID']);
  await expect(entry).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('conversation-title-menu-mobile.png'),
    animations: 'disabled'
  });
  await titleMenu.getByRole('menuitem', { name: '查看协作网络' }).click();
  const networkPopup = networkDialog(page);
  await expect(networkPopup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(networkPopup).toHaveCount(0);
  await title.click();
  await expect(titleMenu).toBeVisible();
  await expect(networkPopup).toHaveCount(0);
  await titleMenu.getByRole('menuitem', { name: '查看协作网络' }).click();
  await expect(networkPopup).toBeVisible();
  await page.keyboard.press('Escape');
  await header.getByRole('button', { name: '打开会话列表' }).click();
  const listRow = page.locator('[data-session-id="tree-1"]');
  await listRow.hover();
  await listRow.locator('.session-more-button').click();
  const rowMenu = page.locator('.session-action-menu:visible');
  await expect(rowMenu.getByRole('menuitem')).toHaveText([
    '在侧栏打开',
    '在主工作面打开',
    '置顶',
    '分享对话',
    '重命名',
    '查看协作网络',
    '复制会话 ID',
    '删除'
  ]);
  await rowMenu.getByRole('menuitem', { name: '在主工作面打开' }).click();
  await expect(title).toBeVisible();
  await title.click();
  await titleMenu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '重命名会话' }).getByRole('textbox')).toHaveValue(
    '树会话 1'
  );
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await header.getByRole('button', { name: '打开会话列表' }).click();
  await listRow.hover();
  await listRow.locator('.session-more-button').click();
  await rowMenu.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(page.locator('.workspace-aside')).toContainText('正文 tree-1');
  await expect(page.locator('.workspace-aside .conversation-title-button')).toBeVisible();
});

test('sidebar opens the current Main in Aside and keeps its title during Main selection', async ({
  page
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  let releaseNavigation!: () => void;
  const navigationBarrier = new Promise<void>((resolve) => {
    releaseNavigation = resolve;
  });
  let navigationHeld = false;
  const watches: Array<{ sessionId: string; position?: string }> = [];
  page.on('request', (request) => {
    const match = /\/api\/agent-sessions\/(tree-[123])\/watch$/.exec(
      new URL(request.url()).pathname
    );
    if (request.method() !== 'POST' || match === null) return;
    const body = request.postDataJSON();
    if (body.mode !== 'initial') return;
    watches.push({ sessionId: match[1]!, position: body.position });
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await prepareNetwork(page, true, () => (navigationHeld ? navigationBarrier : Promise.resolve()));
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const sidebar = page.locator('.conversation-sidebar');
  const mainRow = sidebar.locator('[data-session-id="tree-1"]');
  await mainRow.hover();
  await mainRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(main).toContainText('正文 tree-1');
  await expect(aside).toContainText('正文 tree-1');
  const title = aside.getByRole('tab', { name: /树会话 1/ });
  await expect(title).toBeVisible();
  expect(watches).toEqual(
    expect.arrayContaining([
      { sessionId: 'tree-1', position: undefined },
      { sessionId: 'tree-1', position: 'secondary' }
    ])
  );
  const childRow = sidebar.locator('[data-session-id="tree-2"]');
  await expect(childRow).toBeVisible();
  await page.evaluate(() => {
    const pane = document.querySelector('.workspace-aside')!;
    const title = () =>
      pane.querySelector('[role="tab"][aria-selected="true"] .workbench-aside-label')
        ?.textContent ?? '';
    const state = window as unknown as { asideMainSelectionTitles: string[] };
    state.asideMainSelectionTitles = [title()];
    new MutationObserver(() => {
      state.asideMainSelectionTitles.push(title());
    }).observe(pane, { childList: true, subtree: true, characterData: true });
  });
  navigationHeld = true;
  try {
    await childRow.locator('.session-link').click();
    await expect(main).toContainText('正文 tree-2');
    await expect(aside).toContainText('正文 tree-1');
    await expect(title).toBeVisible();
    const titles = await page.evaluate(
      () => (window as unknown as { asideMainSelectionTitles: string[] }).asideMainSelectionTitles
    );
    expect(titles.length).toBeGreaterThan(0);
    expect(
      titles.every((value) => value === '树会话 1'),
      JSON.stringify(titles)
    ).toBe(true);
  } finally {
    navigationHeld = false;
    releaseNavigation();
  }
  await expect(title).toBeVisible();
  await childRow.hover();
  await childRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(main).toContainText('正文 tree-2');
  await expect(aside).toContainText('正文 tree-2');
  await expect(aside.getByRole('tab', { name: /树会话 2/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('sent image attachments in Aside use the shared preview dialog and their own validation', async ({
  page
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  const name = 'aside-image.png';
  const path = `mar-attachment://00000000-0000-4000-8000-000000000001/${name}`;
  const attachments = serializeComposerTag('mar_attachments', {
    files: [{ name, mime: 'image/png', path }]
  });
  await prepareNetwork(page, true, undefined, { userAttachments: attachments });
  let expired = false;
  let reads = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    expect(new URL(route.request().url()).searchParams.get('path')).toBe(path);
    reads++;
    return expired
      ? json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404)
      : json(route, {
          file: { path, encoding: 'base64', size: 68, content: '', truncated: true, nextOffset: 1 }
        });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': '0' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#59758d" /></svg>'
    })
  );
  const row = page.locator('.conversation-sidebar [data-session-id="tree-2"]');
  await row.hover();
  await row.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  const asideImage = page.locator('.workspace-aside .conversation-file-attachment');
  await expect(asideImage).toBeVisible();
  await asideImage.click();
  const dialog = page.locator('.file-preview-surface').filter({ has: page.locator('img') });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('img')).toHaveAttribute('alt', name);
  await expect
    .poll(() => dialog.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(320);
  expect(reads).toBe(1);
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).not.toBeVisible();
  await page.locator('.workspace-grid > .conversation-panel .conversation-file-attachment').click();
  await expect(dialog).toBeVisible();
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).not.toBeVisible();
  expired = true;
  await asideImage.click();
  await expect(page.locator('.file-preview-surface').getByText('文件已过期')).toBeVisible();
  await expect(dialog).not.toBeVisible();
  expect(reads).toBe(3);
});

test('same session stays independent in Main and Aside without a title flash during network navigation', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  await prepareNetwork(page, true, async () => {
    const gate = pending;
    if (gate !== undefined) {
      pending = undefined;
      entered?.();
      await gate;
    }
  });
  const watches: Array<{ method: string; sessionId: string; position?: string; mode?: string }> =
    [];
  await page.route(/\/api\/agent-sessions\/tree-[123]\/watch(?:\?.*)?$/, (route) => {
    const body = route.request().postDataJSON() as { position?: string; mode?: string };
    watches.push({
      method: route.request().method(),
      sessionId: new URL(route.request().url()).pathname.split('/').at(-2)!,
      ...body
    });
    return route.fallback();
  });
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  await main.getByRole('textbox', { name: '输入消息' }).fill('main pane draft');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const tab = aside.getByRole('tab', { name: '树会话 2', exact: true });
  await expect(tab).toBeVisible();
  await aside.getByRole('textbox', { name: '输入消息' }).fill('aside pane draft');
  await page.evaluate(() => {
    const title = () =>
      document.querySelector(
        '.workspace-aside [role="tab"][aria-selected="true"] .workbench-aside-label'
      )?.textContent ?? '';
    const labels: string[] = [title()];
    (window as unknown as { __asideTitleChanges: string[] }).__asideTitleChanges = labels;
    new MutationObserver(() => {
      labels.push(title());
    }).observe(document.querySelector('.workspace-aside')!, {
      childList: true,
      subtree: true,
      characterData: true
    });
  });
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await requested;
  await expect(tab).toBeVisible();
  release!();
  await chooseNetworkSession(page, 'tree-2', 'main');
  await expect(page.locator('.conversation-panel').filter({ hasText: '正文 tree-2' })).toHaveCount(
    2
  );
  await expect
    .poll(() =>
      watches
        .filter(
          (watch) =>
            watch.method === 'POST' && watch.sessionId === 'tree-2' && watch.mode === 'initial'
        )
        .map((watch) => watch.position ?? 'primary')
        .sort()
    )
    .toEqual(['primary', 'secondary']);
  await expect(tab).toBeVisible();
  const titleChanges = await page.evaluate(
    () => (window as unknown as { __asideTitleChanges: string[] }).__asideTitleChanges
  );
  expect(titleChanges.length).toBeGreaterThan(0);
  expect(
    titleChanges.every((value) => value === '树会话 2'),
    JSON.stringify(titleChanges)
  ).toBe(true);
  const mainSame = page.locator('.conversation-panel').filter({ hasText: '正文 tree-2' }).first();
  const draft = mainSame.getByRole('textbox', { name: '输入消息' });
  await expect(draft).toHaveValue('main pane draft');
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
  await aside.getByRole('button', { name: /关闭.*树会话 2/ }).click();
  await expect
    .poll(() =>
      watches.some(
        (watch) =>
          watch.method === 'DELETE' &&
          watch.sessionId === 'tree-2' &&
          watch.position === 'secondary'
      )
    )
    .toBe(true);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toHaveCount(0);
  await expect(
    page.locator('.conversation-panel').getByText('正文 tree-2', { exact: true })
  ).toBeVisible();
  await expect(draft).toHaveValue('main pane draft');
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'tree-2',
    runId: 'run-1',
    item: {
      itemId: 'post-close-message',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-tree-2:segment:0',
      segmentIndex: 0,
      payload: { text: 'Main remains live', format: 'markdown', model: null }
    }
  });
  await expect(mainSame.getByText('Main remains live', { exact: true })).toBeVisible();
  await mainSame.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page, 'tree-3');
  await expect(aside.getByText('正文 tree-3', { exact: true })).toBeVisible();
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
  await expect(draft).toHaveValue('main pane draft');
  await aside.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
});

test('samples mobile Aside open and close with a long mounted conversation', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 844 });
  await prepareNetwork(page);
  const session = { id: 'tree-2', workspaceId: 'workspace-1' };
  const text = Array.from(
    { length: 120 },
    (_, index) => `Long conversation paragraph ${index}: ${'content '.repeat(30)}`
  ).join('\n\n');
  await page.route(/\/api\/agent-sessions\/tree-2\/watch(?:\?.*)?$/, (route) =>
    route.request().method() === 'DELETE'
      ? json(route, { released: true })
      : fulfillMockSessionWatch(page, route, session, sessionWatchSnapshot(session, text))
  );
  await page.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(
    page.locator('.workspace-aside').getByText(/Long conversation paragraph 119/)
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  const aside = page.locator('.workspace-aside');
  await expect(aside).toBeHidden();
  await main.getByRole('button', { name: '打开辅助工作面' }).click();
  await expect(aside).toBeVisible();
  await page.evaluate(() => {
    const state = { frames: [] as number[], longTasks: [] as number[], last: 0 };
    (window as unknown as { __asidePerformance: typeof state }).__asidePerformance = state;
    new PerformanceObserver((list) =>
      state.longTasks.push(...list.getEntries().map((entry) => entry.duration))
    ).observe({ type: 'longtask' });
    const frame = (time: number) => {
      if (state.last) state.frames.push(time - state.last);
      state.last = time;
      if (state.frames.length < 120) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  for (let index = 0; index < 3; index++) {
    await aside.getByRole('button', { name: '关闭工作区工具' }).click();
    await expect(aside).toBeHidden();
    await main.getByRole('button', { name: '打开辅助工作面' }).click();
    await expect(aside.getByText(/Long conversation paragraph 119/)).toBeVisible();
  }
  await page.waitForTimeout(250);
  const samples = await page.evaluate(
    () =>
      (window as unknown as { __asidePerformance: { frames: number[]; longTasks: number[] } })
        .__asidePerformance
  );
  expect(samples.frames.length).toBeGreaterThan(5);
  await test.info().attach('aside-mobile-frame-sample.json', {
    body: JSON.stringify(samples),
    contentType: 'application/json'
  });
});

test('Aside animates mobile visibility and desktop widths without remounting or delaying drag', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 2400, height: 900 });
  await prepareNetwork(page);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  const grid = page.locator('.workspace-grid');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect.poll(() => grid.evaluate((element) => element.getAnimations().length)).toBe(0);
  const wide = await aside.evaluate((element) => element.getBoundingClientRect().width);
  await grid.evaluate((element) => {
    element.addEventListener('transitionrun', (event) => {
      if (
        event.target === element &&
        (event as TransitionEvent).propertyName === 'grid-template-columns'
      )
        (element as HTMLElement).dataset.widthMotion = 'running';
    });
  });
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(grid).toHaveAttribute('data-width-motion', 'running');
  await expect.poll(() => grid.evaluate((element) => element.getAnimations().length)).toBe(0);
  const compact = await aside.evaluate((element) => element.getBoundingClientRect().width);
  expect(compact).toBeLessThan(wide);
  const handle = await aside.locator('.workbench-aside-resize').boundingBox();
  expect(handle).not.toBeNull();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 80);
  await page.mouse.down();
  await expect(grid).toHaveCSS('transition-duration', '0s');
  await page.mouse.move(handle!.x + handle!.width / 2 - 30, handle!.y + 80);
  await expect
    .poll(() => aside.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(compact + 30, 0);
  await page.mouse.up();
  await aside.locator('.workbench-aside').evaluate((element) => {
    (element as HTMLElement).dataset.mountMarker = 'retained';
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(aside).toBeHidden();
  await aside.evaluate((element) => {
    element.addEventListener('transitionrun', (event) => {
      if (event.target !== element || (event as TransitionEvent).propertyName !== 'opacity') return;
      const root = element as HTMLElement;
      if (root.getAttribute('aria-hidden') === 'true') {
        root.dataset.closingInert = String(
          element.querySelector('.workbench-aside')!.hasAttribute('inert')
        );
        for (const animation of element.getAnimations()) animation.pause();
      } else root.dataset.openingMotion = 'running';
    });
  });
  const more = page.getByRole('button', { name: '打开辅助工作面', exact: true });
  await more.click();
  await expect(aside).toHaveAttribute('data-opening-motion', 'running');
  await expect.poll(() => aside.evaluate((element) => element.getAnimations().length)).toBe(0);
  await aside.getByRole('button', { name: '关闭工作区工具' }).click();
  await expect(aside).toHaveAttribute('data-closing-inert', 'true');
  const moreBounds = await more.boundingBox();
  expect(moreBounds).not.toBeNull();
  await page.mouse.click(
    moreBounds!.x + moreBounds!.width / 2,
    moreBounds!.y + moreBounds!.height / 2
  );
  await expect(aside).toHaveAttribute('aria-hidden', 'true');
  await aside.evaluate((element) => {
    for (const animation of element.getAnimations()) animation.play();
  });
  await expect(aside).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await more.click();
  await expect(aside).toBeVisible();
  expect(await aside.evaluate((element) => element.getAnimations().length)).toBe(0);
  await expect(aside.locator('.workbench-aside')).toHaveAttribute('data-mount-marker', 'retained');
  await aside.getByRole('button', { name: '关闭工作区工具' }).click();
  await expect(aside).toBeHidden();
  await page.setViewportSize({ width: 2400, height: 900 });
  await expect(grid).toHaveCSS('transition-duration', '0s');
});

for (const width of [390, 1600]) {
  test(`first message retains the Main pane while its provisional session is pending (${width}px)`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      let copied = '';
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          readText: async () => copied,
          writeText: async (text: string) => {
            copied = text;
          }
        }
      });
    });
    await prepareNetwork(page);
    const main = page.locator('.workspace-grid > .conversation-panel');
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await aside.locator('.conversation-header').evaluate((element) => {
      (element as HTMLElement).dataset.retained = 'aside';
    });
    if (width < 768) {
      await aside.getByRole('button', { name: '关闭工作区工具' }).click();
      await expect(aside).toBeHidden();
      await main.getByRole('button', { name: '打开会话列表', exact: true }).click();
    }
    await page.locator('.new-session-button').click();
    const composer = main.getByRole('textbox', { name: '输入消息' });
    await composer.fill('Start a new conversation without a blank pane');
    await main.evaluate((element) => {
      const root = element as HTMLElement;
      const header = element.querySelector('.conversation-header')!;
      const input = element.querySelector('textarea')!;
      root.dataset.detached = 'false';
      (header as HTMLElement).dataset.retained = 'main';
      (input as HTMLElement).dataset.retained = 'input';
      new MutationObserver(() => {
        if (!header.isConnected || !input.isConnected) root.dataset.detached = 'true';
      }).observe(element, { childList: true, subtree: true });
    });
    const saved = {
      id: 'tree-4',
      workspaceId: 'workspace-1',
      runner: 'codex',
      runnerTitle: 'First message saved',
      nativeControl: 'MAR_MANAGED',
      activity: 'IDLE'
    };
    let releaseStart!: () => void;
    const pendingStart = new Promise<void>((resolve) => (releaseStart = resolve));
    await page.route('**/api/agent-sessions/start', async (route) => {
      await pendingStart;
      await json(route, {
        session: saved,
        run: {
          id: 'first-run',
          sessionId: saved.id,
          workspaceId: saved.workspaceId,
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2
        },
        delivery: 'STARTED'
      });
    });
    await page.route('**/api/agent-sessions/tree-4/watch*', (route) =>
      fulfillMockSessionWatch(page, route, saved, sessionWatchSnapshot(saved, 'First reply'))
    );
    try {
      await Promise.all([
        page.waitForRequest(
          (request) => new URL(request.url()).pathname === '/api/agent-sessions/start'
        ),
        main.getByRole('button', { name: '发送', exact: true }).click()
      ]);
      await expect(main.locator('.conversation-header')).toHaveAttribute('data-retained', 'main');
      await expect(composer).toHaveAttribute('data-retained', 'input');
      await expect(main).toHaveAttribute('data-detached', 'false');
    } finally {
      releaseStart();
    }
    await expect(main.getByText('First reply', { exact: true })).toBeVisible();
    await main.getByRole('button', { name: 'First message saved', exact: true }).click();
    await page
      .locator('.conversation-title-menu:visible')
      .getByRole('menuitem', { name: '复制会话 ID', exact: true })
      .click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('tree-4');
    await expect(main.locator('.conversation-header')).toHaveAttribute('data-retained', 'main');
    await expect(composer).toHaveAttribute('data-retained', 'input');
    await expect(main).toHaveAttribute('data-detached', 'false');
    await expect(aside.locator('.conversation-header')).toHaveAttribute('data-retained', 'aside');
  });
}

test('mobile More restores an Aside session without file or terminal capabilities', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  const page = await context.newPage();
  try {
    await prepareNetwork(page, false);
    const main = page.locator('.workspace-grid > .conversation-panel');
    await main.getByRole('button', { name: '查看协作网络' }).tap();
    await networkDialog(page).locator('[data-network-node="tree-2"] .network-node-more').tap();
    await page.getByRole('menuitem', { name: '在侧栏打开' }).tap();
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByRole('tab')).toHaveCount(1);
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await aside.getByRole('button', { name: '关闭工作区工具' }).tap();
    await expect(aside).toBeHidden();
    await main.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await expect(aside.getByRole('tab')).toHaveCount(1);
  } finally {
    await context.close();
  }
});

test('mobile collaboration network fits the viewport and Back closes only the dialog', async ({
  browser
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    const { queries } = await prepareNetwork(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
    const button = main.getByRole('button', { name: '查看协作网络' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await button.tap();
    const network = networkDialog(page);
    await expect(network.locator('.network-node')).toHaveCount(3);
    const box = await network.locator('.mar-ui-dialog').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await network.locator('[data-network-node="tree-2"] .network-node-more').tap();
    await expect(page.getByRole('menuitem', { name: '在主工作面打开' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: '在主工作面打开' })).toBeHidden();
    await expect(network).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(network).toHaveCount(0);
    await button.tap();
    await expect(network).toBeVisible();
    await expect.poll(() => queries.at(-1)?.treeAnchor).toBe('tree-1');
    await page.goBack();
    await expect(network).toHaveCount(0);
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
    await expect.poll(() => queries.at(-1)?.treeAnchor).toBeUndefined();
  } finally {
    await context.close();
  }
});

test('mobile Aside preserves reading position after Back and repositions a remounted session', async ({
  browser
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await prepareNetwork(page);
    await page.route(/\/api\/agent-sessions\/tree-2\/watch(?:\?.*)?$/, (route) => {
      if (route.request().method() === 'DELETE') return json(route, { released: true });
      const session = {
        id: 'tree-2',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'native-tree-2',
        customTitle: '树会话 2',
        sessionGroup: 'CHILD',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      };
      const text = Array.from(
        { length: 80 },
        (_, index) =>
          `Reading paragraph ${String(index).padStart(2, '0')} with enough text to occupy a line.`
      ).join('\n\n');
      return fulfillMockSessionWatch(page, route, session, sessionWatchSnapshot(session, text));
    });
    await page
      .locator('.conversation-panel')
      .filter({ hasText: '正文 tree-1' })
      .getByRole('button', { name: '查看协作网络' })
      .click();
    await chooseNetworkSession(page);
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    const scroll = aside.locator('.conversation-scroll');
    await expect
      .poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(1000);
    await scroll.evaluate((element) => {
      element.scrollTop = Math.round(element.scrollHeight / 2);
    });
    await expect(aside.locator('.conversation-latest')).toBeVisible();
    const before = await scroll.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const atCenter = element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2
      );
      return { top: element.scrollTop, text: atCenter?.textContent };
    });
    expect(before.text).toContain('Reading paragraph');
    await page.goBack();
    await expect(aside).toBeHidden();
    await page.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(before.top);
    await expect(aside.locator('.conversation-latest')).toBeVisible();
    const afterText = await scroll.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2
      )?.textContent;
    });
    expect(afterText).toBe(before.text);
    await aside.getByRole('tab', { name: '文件', exact: true }).tap();
    await aside.getByRole('tab', { name: '树会话 2', exact: true }).tap();
    await expect
      .poll(() =>
        scroll.evaluate(
          (element) => element.scrollHeight - element.clientHeight - element.scrollTop
        )
      )
      .toBeLessThanOrEqual(2);
  } finally {
    await context.close();
  }
});

test('Main and Aside keep independent session watches through width constraints and tab hiding', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1920, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  const sessions = [1, 2, 3].map((index) => ({
    id: `session-${index}`,
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: `native-${index}`,
    customTitle: `双工作面会话 ${index}`,
    activity: 'RUNNING',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  await mockWorkspaceUploadRelay(page, {
    received: (_upload, body) => expect(body).toEqual(Buffer.from('note'))
  });
  const watches: { sessionId: string; method: string; mode?: string; position?: string }[] = [];
  const messages: { sessionId: string; content: string }[] = [];
  const approvals: { runId: string; approvalId: string; decision: string }[] = [];
  let releaseApprovals!: () => void;
  const pendingApprovals = new Promise<void>((resolve) => {
    releaseApprovals = resolve;
  });
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: false, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        },
        sessionAside: { apiVersion: 1 }
      }
    })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
    json(route, { sessions, nextCursor: null })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(page, route, undefined, 'DIRECTORY')
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\?nodeId=node-1$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return json(route, { session: sessions.find((item) => item.id === id) });
  });
  await page.route(/\/api\/agent-sessions\/session-[123]\/watch(?:\?.*)?$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const session = sessions.find((item) => item.id === id)!;
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      mode?: string;
      position?: string;
    };
    watches.push({ sessionId: id, method: route.request().method(), ...body });
    if (route.request().method() === 'DELETE') return json(route, { released: true });
    const snapshot = sessionWatchSnapshot(session, `正文 ${id}`);
    return fulfillMockSessionWatch(page, route, session, {
      ...snapshot,
      conversation: {
        ...snapshot.conversation,
        segments: snapshot.conversation.segments.map((segment) => ({
          ...segment,
          status: 'RUNNING',
          runId: `approval-run-${id}`,
          items: [
            ...segment.items,
            {
              id: `approval-${id}`,
              kind: 'approval_request',
              status: 'PENDING',
              payload: {
                approvalId: `approval-${id}`,
                approvalStatus: 'PENDING',
                approval: { toolName: 'Bash', reason: `Approve ${id}`, input: { command: 'pwd' } },
                expiresAt: 0
              }
            }
          ]
        }))
      }
    });
  });
  await page.route(
    /\/api\/agent-runs\/approval-run-session-[12]\/approvals\/approval-session-[12]\/decision$/,
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split('/');
      approvals.push({
        runId: parts.at(-4)!,
        approvalId: parts.at(-2)!,
        decision: (route.request().postDataJSON() as { decision: string }).decision
      });
      await pendingApprovals;
      await json(route, {});
    }
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/context\?nodeId=node-1$/, (route) =>
    json(route, { context: null })
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/runs\?nodeId=node-1$/, (route) =>
    json(route, { runs: [] })
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/messages$/, (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      content: string;
      clientMessageId: string;
    };
    messages.push({ sessionId, content: body.content });
    return json(route, {
      session: sessions.find((item) => item.id === sessionId),
      run: {
        id: `run-${sessionId}`,
        sessionId,
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: body.clientMessageId
      }
    });
  });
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
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await page.locator('.session-link').filter({ hasText: '双工作面会话 1' }).click();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  const secondRow = page.locator('.session-row').filter({ hasText: '双工作面会话 2' });
  await secondRow.hover();
  await secondRow.locator('.session-more-button').click();
  await expect(
    page.getByRole('menuitem', { name: '在侧栏打开' }).locator('[data-mar-icon="split"]')
  ).toHaveCount(1);
  await page.getByText('在侧栏打开', { exact: true }).click();
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches.some(
        (item) =>
          item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
      )
    )
    .toBe(true);
  await expect
    .poll(() =>
      watches.some(
        (item) =>
          item.sessionId === 'session-2' && item.mode === 'initial' && item.position === 'secondary'
      )
    )
    .toBe(true);
  const mainApproval = page
    .locator('.conversation-panel')
    .filter({ hasText: '正文 session-1' })
    .locator('.approval_request');
  const asideApproval = aside.locator('.approval_request');
  await mainApproval.getByRole('button', { name: '允许', exact: true }).click();
  await asideApproval.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect.poll(() => approvals.length).toBe(2);
  expect(approvals).toEqual(
    expect.arrayContaining([
      { runId: 'approval-run-session-1', approvalId: 'approval-session-1', decision: 'APPROVED' },
      { runId: 'approval-run-session-2', approvalId: 'approval-session-2', decision: 'REJECTED' }
    ])
  );
  const approvalResponses = Promise.all(
    [1, 2].map((index) =>
      page.waitForResponse(
        (response) =>
          response.url().includes(`/approvals/approval-session-${index}/decision`) &&
          response.status() === 200
      )
    )
  );
  releaseApprovals();
  await approvalResponses;
  const mainComposer = page
    .locator('.conversation-panel')
    .filter({ hasText: '正文 session-1' })
    .locator('textarea');
  const asideComposer = aside.locator('.conversation-panel textarea');
  await asideComposer.fill('aside keyboard message');
  await asideComposer.press('Enter');
  await expect
    .poll(() => messages)
    .toContainEqual({ sessionId: 'session-2', content: 'aside keyboard message' });
  await mainComposer.fill('main keyboard message');
  await mainComposer.press('Enter');
  await expect
    .poll(() => messages)
    .toContainEqual({ sessionId: 'session-1', content: 'main keyboard message' });
  const beforeConstraint = watches.length;
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(aside).toBeHidden();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeConstraint)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  expect(
    watches
      .slice(beforeConstraint)
      .some((item) => item.sessionId === 'session-1' && item.method === 'DELETE')
  ).toBe(false);
  const beforeRestore = watches.length;
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeRestore)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  const beforeToolSwitch = watches.length;
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(beforeToolSwitch)
        .some((item) => item.sessionId === 'session-2' && item.method === 'DELETE')
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileStart = watches.length;
  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(mobileStart)
        .some(
          (item) =>
            item.sessionId === 'session-1' &&
            item.method === 'DELETE' &&
            item.position === undefined
        )
    )
    .toBe(true);
  const afterPrimaryStop = watches.length;
  await aside.getByRole('tab', { name: 'session-2', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(afterPrimaryStop)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  expect(
    watches
      .slice(afterPrimaryStop)
      .some((item) => item.sessionId === 'session-1' && item.mode === 'initial')
  ).toBe(false);
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(afterPrimaryStop)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  const beforeBack = watches.length;
  await page.goBack();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeBack)
        .some(
          (item) =>
            item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
        )
    )
    .toBe(true);

  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await aside.getByRole('tab', { name: 'session-2', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  const beforeDesktop = watches.length;
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect
    .poll(() =>
      watches
        .slice(beforeDesktop)
        .some(
          (item) =>
            item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
        )
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1920, height: 900 });
  await asideComposer.fill('retained Aside draft');
  await aside.locator('.attachment-file-input').setInputFiles({
    name: 'aside-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('note')
  });
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect(aside.getByText('已上传', { exact: true })).toBeVisible();
  await expect(aside.locator('.composer-keyboard-hint')).toBeHidden();
  const actions = await aside.locator('.composer-toolbar').evaluate((el) => {
    const stop = el.querySelector('.composer-stop-button')!.getBoundingClientRect();
    const send = el.querySelector('.composer-send-button')!.getBoundingClientRect();
    return { stopY: stop.top + stop.height / 2, sendY: send.top + send.height / 2 };
  });
  expect(Math.abs(actions.stopY - actions.sendY)).toBeLessThan(1);
  await aside.screenshot({ path: test.info().outputPath('aside-running-draft-attachment.png') });

  const beforeReplacement = watches.length;
  const thirdRow = page.locator('.session-row').filter({ hasText: '双工作面会话 3' });
  await thirdRow.hover();
  await thirdRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(aside.getByText('正文 session-3', { exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: /^session-/ })).toHaveCount(1);
  await expect(aside.getByRole('tab', { name: 'session-2', exact: true })).toHaveCount(0);
  await expect(asideComposer).toHaveValue('retained Aside draft');
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect
    .poll(() =>
      watches
        .slice(beforeReplacement)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  await expect
    .poll(() =>
      watches
        .slice(beforeReplacement)
        .some(
          (item) =>
            item.sessionId === 'session-3' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();

  await secondRow.hover();
  await secondRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: /^session-/ })).toHaveCount(1);
  await expect(asideComposer).toHaveValue('retained Aside draft');
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect(aside.getByRole('tab', { name: '文件', exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: '终端', exact: true })).toHaveCount(0);
  await aside.getByRole('button', { name: '添加辅助面标签页' }).click();
  await expect(page.getByRole('menuitem', { name: '终端', exact: true })).toBeVisible();
});

test('Chat tab shares the direct indicator only while selected and connected', async ({ page }) => {
  for (const placement of ['body', 'header']) {
    await page.goto(
      '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?chat&placement=' + placement
    );
    const chat = page.locator('.workspace-tab[data-type=chat]');
    await expect(chat.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await chat.getByRole('tab').click();
    await expect(chat.locator('.workspace-tab-direct-icon')).toBeVisible();
    await expect(chat.locator('.direct-available-node')).toHaveAttribute(
      'aria-description',
      /Private network/
    );
    await expect(
      page.locator('.workspace-tab[data-type=workspace] .workspace-tab-direct-icon')
    ).toHaveCount(0);
    await expect(page.locator('.workspace-tab-direct-icon:visible')).toHaveCount(1);
    await page.getByRole('button', { name: 'Toggle connection' }).click();
    await expect(page.locator('.workspace-tab-direct-icon')).toHaveCount(0);
  }
});

test('Workspace tab direct Link icon preserves hover and compact status layout', async ({
  page
}) => {
  for (const locale of ['en-US', 'zh-CN']) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?locale=' + locale
    );
    const first = page.locator('.workspace-tab').first();
    const second = page.locator('.workspace-tab').nth(1);
    const node = first.locator('.direct-available-node');
    await expect(first.getByRole('tab')).toHaveAccessibleName('Workspace one');
    await expect(node.locator('.workspace-tab-node-label')).toHaveText(
      'A very long Node name that must truncate before status indicators'
    );
    const icon = node.locator('.workspace-tab-direct-icon');
    await expect(node).toHaveCSS('text-decoration-line', 'none');
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
    await expect(node).toHaveAttribute(
      'aria-description',
      'Peer-to-peer connection available (Private network IPv4 UDP)'
    );
    await icon.hover();
    await expect(
      page.getByRole('tooltip', {
        name: 'Peer-to-peer connection available (Private network IPv4 UDP)',
        exact: true
      })
    ).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(first.locator('.workspace-tab-running')).toBeVisible();
    await expect(first.locator('.workspace-tab-unread')).toHaveText(
      locale === 'en-US' ? 'Unread' : '未读'
    );
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of ['daylight', 'dark']) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute('data-theme', value),
          theme
        );
        const badge = first.locator('.workspace-tab-unread');
        await expect(badge).toHaveCSS('font-size', '10px');
        await expect(badge).toHaveCSS('font-weight', '500');
        await expect(badge).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(badge).toHaveCSS('border-top-width', '1px');
        await expect(badge).toHaveCSS('border-radius', '4px');
        await expect(first.locator('.workspace-tab-meta')).toHaveCSS('font-size', '11px');
        await expect(icon).toHaveCSS('font-size', '11px');
        const runningDot = first.locator('.workspace-tab-running i');
        await expect(runningDot).toHaveCSS('width', '6px');
        await expect(runningDot).toHaveCSS('height', '6px');
        await expect(runningDot).toHaveCSS('box-shadow', 'none');
        await expect(runningDot).toHaveCSS(
          'background-color',
          theme === 'daylight' ? 'rgb(0, 132, 61)' : 'rgb(53, 213, 110)'
        );
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await expect(runningDot).toHaveCSS('animation-name', 'none');
          await expect(runningDot).toHaveCSS('opacity', '1');
        }
        await first.screenshot({
          path: test.info().outputPath(`workspace-tab-unread-${locale}-${width}-${theme}.png`)
        });
      }
    }
    expect(
      await node
        .locator('.workspace-tab-node-label')
        .evaluate((element) => element.scrollWidth > element.clientWidth)
    ).toBe(true);
    const labelBox = await node.locator('.workspace-tab-node-label').boundingBox();
    const iconBox = await icon.boundingBox();
    const runningBox = await first.locator('.workspace-tab-running').boundingBox();
    expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(iconBox!.x);
    expect(iconBox!.x + iconBox!.width).toBeLessThanOrEqual(runningBox!.x);
    const unread = await first.locator('.workspace-tab-unread').boundingBox();
    const tab = await first.boundingBox();
    expect(unread!.x + unread!.width).toBeLessThanOrEqual(tab!.x + tab!.width);
    await first.screenshot({
      path: test.info().outputPath('workspace-tab-direct-' + locale + '.png')
    });
    await second.getByRole('tab').focus();
    await page.keyboard.press('Enter');
    await expect(second.locator('.direct-available-node')).toHaveCount(1);
    await expect(first.locator('.direct-available-node')).toHaveCount(0);
    await expect(second.locator('.workspace-tab-direct-icon')).toBeVisible();
    await expect(first.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await expect(first.locator('.workspace-tab-running')).toBeVisible();
    await page.getByRole('button', { name: 'Toggle connection' }).click();
    await expect(page.locator('.direct-available-node')).toHaveCount(0);
    await expect(page.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await expect(first.locator('.workspace-tab-unread')).toBeVisible();
  }
});

test('Workspace tab status width changes preserve tab spacing and update overflow controls', async ({
  page
}) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto(
    '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?locale=en-US&layout=dynamic'
  );
  const tabs = page.locator('.workspace-tab');
  const first = tabs.first();
  await expect(first.getByRole('button', { name: 'Unpin Workspace one' })).toBeVisible();
  await expect(tabs.nth(1).getByRole('button', { name: 'Unpin Workspace two' })).toBeVisible();
  await expect(first.locator('.workspace-tab-content > span')).toHaveCSS('font-size', '13px');
  await expect(first.locator('.workspace-tab-content > span')).toHaveCSS('font-weight', '400');
  await expect(first.locator('small')).toHaveCSS('font-size', '11px');
  const initialWidth = (await first.boundingBox())!.width;
  const pinnedGapDifference = () =>
    tabs.evaluateAll(([first, second]) => {
      const gap = second!.getBoundingClientRect().left - first!.getBoundingClientRect().right;
      return Math.abs(gap - parseFloat(getComputedStyle(first!.parentElement!).columnGap));
    });
  await expect.poll(pinnedGapDifference).toBeLessThan(1);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toBeVisible();
  expect((await first.boundingBox())!.width).toBeGreaterThan(initialWidth + 4);
  await expect.poll(pinnedGapDifference).toBeLessThan(1);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toHaveCount(0);
  await expect.poll(pinnedGapDifference).toBeLessThan(1);

  await page.locator('.workspace-tabs').evaluate((element) => {
    const style = getComputedStyle(element);
    const width =
      [...element.children].reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) +
      parseFloat(style.columnGap) * (element.children.length - 1) +
      parseFloat(style.paddingLeft) +
      parseFloat(style.paddingRight) +
      4;
    element.closest('main')!.style.maxWidth = width + 'px';
  });
  const menu = page.getByRole('button', { name: 'All open workspaces', exact: true });
  await expect(menu).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toBeVisible();
  await expect(menu).toBeVisible();
});

for (const language of [
  {
    locale: 'zh-CN',
    open: '进入控制台',
    work: '工作',
    menu: '全部已打开工作区',
    browsePrevious: '向左浏览工作区标签',
    browseNext: '向右浏览工作区标签',
    unread: '未读',
    running: '运行中',
    workspaceRunning: '工作区有活动任务',
    workspaceUnread: '工作区有未读会话通知'
  },
  {
    locale: 'en-US',
    open: 'Open console',
    work: 'Work',
    menu: 'All open workspaces',
    browsePrevious: 'Browse previous workspace tabs',
    browseNext: 'Browse next workspace tabs',
    unread: 'Unread',
    running: 'Running',
    workspaceRunning: 'Workspace has an active task',
    workspaceUnread: 'Workspace has unread session notifications'
  }
] as const) {
  test(
    'Workspace tab indicators follow authoritative task and unread refreshes: ' + language.locale,
    async ({ page }) => {
      await mockConsoleApi(
        page,
        'MANAGED',
        ['history.read', 'turn.start'],
        [],
        'GIT_WORKSPACE',
        true,
        'RUNNING'
      );
      await page.addInitScript(
        (locale) => localStorage.setItem('mar.locale.v2', locale),
        language.locale
      );
      await mockEmptyWorkspaceFiles(
        page,
        Array.from({ length: 7 }, (_, i) => 'workspace-' + (i + 2))
      );
      await page.route('**/api/workspaces?nodeId=node-1', (route) =>
        json(route, {
          workspaces: Array.from({ length: 8 }, (_, i) => ({
            id: 'workspace-' + (i + 1),
            path: '/project-' + (i + 1),
            kind: 'DIRECTORY'
          }))
        })
      );
      await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
        if (new URL(route.request().url()).searchParams.get('workspaceId') === 'workspace-1')
          return route.fallback();
        return json(route, { sessions: [], nextCursor: null });
      });
      const now = Date.now();
      const entry = (id: string, sessionId: string) => ({
        id,
        kind: 'run',
        title: 'Task complete',
        message: 'Open the session',
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 3_600_000,
        read: false,
        target: {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId
        }
      });
      const run = (id: string, status: string) => ({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runId: id,
        sessionId: id,
        sessionTitle: 'Workspace task',
        runner: 'codex',
        status,
        createdAt: now,
        startedAt: now,
        sortAt: now,
        updatedAt: now,
        completedAt: null,
        version: 1
      });
      let notifications: ReturnType<typeof entry>[] = [];
      let recentRuns: ReturnType<typeof run>[] = [];
      const reads: string[] = [];
      await page.route('**/api/notifications', (route) =>
        json(route, { notifications, recentRuns })
      );
      await page.route('**/api/notifications/session/read', (route) => {
        const target = route.request().postDataJSON() as { sessionId: string };
        reads.push(target.sessionId);
        notifications = notifications.map((value) =>
          value.target.sessionId === target.sessionId ? { ...value, read: true } : value
        );
        return json(route, {});
      });
      const invalidate = async (message: Record<string, unknown>) =>
        page.evaluate((value) => {
          const sockets = (
            window as unknown as {
              __consoleMockWorkbenchWebSocket: {
                instances: { url: string; readyState: number; dispatchEvent(event: Event): void }[];
              };
            }
          ).__consoleMockWorkbenchWebSocket.instances;
          const socket = sockets.find(
            (value) => value.url.includes('/api/workbench/live') && value.readyState === 1
          );
          if (socket === undefined) throw new Error('Mock workbench connection is not ready');
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
        }, message);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/console');
      await page.getByRole('button', { name: language.open }).click();
      await page.getByRole('button', { name: language.work, exact: true }).click();
      const tree = page.locator('.workspace-tree');
      await tree.getByRole('button', { name: /node-1/ }).click();
      await tree.getByRole('button', { name: 'project-1', exact: true }).click();
      await page.locator('.session-list button').first().click();
      await expect(page.locator('.session-link.selected')).toHaveCount(1);
      await tree.getByRole('button', { name: 'project-2', exact: true }).click();
      const first = page.locator('.workspace-tab[data-tab-id="node-1:workspace-1"]');
      const second = page.locator('.workspace-tab[data-tab-id="node-1:workspace-2"]');
      notifications = [entry('first', 'session-1'), entry('second', 'unloaded-session')];
      recentRuns = [run('first-task', 'RUNNING'), run('second-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.getByRole('tab')).toHaveAttribute('aria-selected', 'false');
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      await expect(first.locator('.workspace-tab-unread')).toHaveText(language.unread);
      await expect(second.locator('.workspace-tab-running, .workspace-tab-unread')).toHaveCount(0);
      const beforeRead = reads.length;
      await first.getByRole('tab').click();
      await page.locator('.session-list button').first().click();
      await expect.poll(() => reads.length).toBeGreaterThan(beforeRead);
      expect(notifications.find((value) => value.id === 'first')?.read).toBe(true);
      expect(notifications.find((value) => value.id === 'second')?.read).toBe(false);
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await expect(page.locator('.conversation-header .mar-session-activity')).toHaveCount(0);
      const palette = await page.locator('html').evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        try {
          probe.style.color = 'var(--mar-control-color-success)';
          return getComputedStyle(probe).color;
        } finally {
          probe.remove();
        }
      });
      const expectActivityIndicator = async (dot: Locator, label: string, color: string) => {
        await expect(dot).toBeVisible();
        await expect(dot).not.toHaveAttribute('tabindex', '0');
        await expect(dot.locator('i')).toHaveCSS('animation-name', 'none');
        await expect(dot.locator('i')).toHaveCSS('box-shadow', 'none');
        await expect(dot.locator('i')).toHaveCSS('background-color', color);
        await expect(dot).not.toHaveAttribute('title');
        await dot.hover();
        await expect(page.getByRole('tooltip')).toHaveText(label);
        await page.mouse.move(0, 0);
      };
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const workspaceDot = first.locator('.workspace-tab-running');
      const sessionDot = page.locator('.session-list .mar-session-activity').first();
      await expectActivityIndicator(workspaceDot, language.workspaceRunning, palette);
      await expectActivityIndicator(sessionDot, language.running, palette);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const dot of [workspaceDot, sessionDot])
        await expect(dot.locator('i')).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      notifications = notifications.map((value) => ({ ...value, read: true }));
      await invalidate({
        type: 'notification.session-read',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'unloaded-session'
      });
      await expect(first.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      await second.getByRole('tab').click();
      notifications = [entry('last-unread', 'session-1')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await first.getByRole('tab').click();
      await page.locator('.session-list button').first().click();
      await expect(first.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      recentRuns = [run('first-task', 'SUCCEEDED'), run('second-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(language.workspaceRunning);
      await expect(workspaceDot.locator('i')).toHaveCSS('background-color', palette);
      recentRuns = [];
      await invalidate({ type: 'recent-run.removed', nodeId: 'node-1', runId: 'second-task' });
      await expect(first.locator('.workspace-tab-running')).toHaveCount(0);

      for (let i = 2; i <= 8; i += 1) {
        await tree.getByRole('button', { name: 'project-' + i, exact: true }).click();
      }
      notifications = [entry('menu-unread', 'unloaded-session')];
      recentRuns = [run('menu-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await page.setViewportSize({ width: 1024, height: 900 });
      // The newest tab is at the left edge. Wait for scrolling to settle before hovering.
      await expect(
        page.getByRole('button', { name: language.browsePrevious, exact: true })
      ).toBeDisabled();
      await expect(
        page.getByRole('button', { name: language.browseNext, exact: true })
      ).toBeEnabled();
      await page.getByRole('button', { name: language.menu, exact: true }).click();
      const menuItem = page
        .locator('.workspace-tab-menu-list [role="menuitem"]')
        .filter({ hasText: 'project-1' });
      await expect(menuItem.locator('.workspace-tab-unread')).toHaveText(language.unread);
      await expect(menuItem).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expectActivityIndicator(
        menuItem.locator('.workspace-tab-running'),
        language.workspaceRunning,
        palette
      );
      await page.keyboard.press('Escape');
      await expect(menuItem).toBeHidden();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('.workspace-tab-strip-header')).toHaveCount(0);
      await expect(page.locator('.workspace-tab-strip-body')).toHaveCount(1);
      await first.scrollIntoViewIfNeeded();
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await expect(first.locator('.workspace-tab-running')).toHaveCSS('flex-shrink', '0');
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expectActivityIndicator(workspaceDot, language.workspaceRunning, palette);
      const bounds = await first.locator('.workspace-tab-unread').boundingBox();
      const tabBounds = await first.boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(tabBounds!.x + tabBounds!.width);
      await page.locator('.workspace-tabs').screenshot({
        path: test.info().outputPath('workspace-tab-indicators-' + language.locale + '.png')
      });
    }
  );
}

test('Automations, Settings and Admin resize the shared desktop sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) =>
    json(route, {
      items: [],
      nodes: [],
      unavailableNodeIds: [],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false
    })
  );
  await page.route('**/api/oauth-bindings', (route) => json(route, { bindings: [] }));
  await page.route(/\/api\/resources(?:\?.*)?$/, (route) =>
    json(route, { nodes: [], workspaces: [], page: 1, pageSize: 20, total: 0, hasMore: false })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const rail = page.locator('.activity-rail');
  const sidebar = page.locator('#workbench-secondary-sidebar');
  const handle = page.getByRole('separator', { name: '调整侧栏宽度' });
  const surface = page.locator('.workbench');
  await expect(sidebar).toBeVisible();
  let expectedWidth = (await sidebar.boundingBox())!.width;
  for (const [name, delta] of [
    ['自动化', 35],
    ['设置', 40],
    ['管理', -25]
  ] as const) {
    const entry = rail.getByRole('button', { name, exact: true });
    await entry.click();
    await expect(entry).toHaveAttribute('aria-current', 'page');
    await expect(handle).toBeVisible();
    await expect
      .poll(async () => (await sidebar.boundingBox())!.width)
      .toBeCloseTo(expectedWidth, 0);
    await expect(handle).toHaveAttribute('aria-controls', 'workbench-secondary-sidebar');

    const { x, y, width } = (await handle.boundingBox())!;
    await page.mouse.move(x + width / 2, y + 100);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + delta, y + 100, { steps: 5 });
    expectedWidth += delta;
    await expect
      .poll(async () => (await sidebar.boundingBox())?.width, {
        message: `${name} resizes the shared sidebar`
      })
      .toBeCloseTo(expectedWidth, 0);
    await expect
      .poll(async () => {
        const box = (await sidebar.boundingBox())!;
        return (await surface.boundingBox())!.x - (box.x + box.width);
      })
      .toBeCloseTo(0, 0);
    await page.mouse.up();
    await expect(entry).toHaveAttribute('aria-current', 'page');
  }

  await page.getByRole('button', { name: '收起侧栏' }).click();
  await expect(handle).toBeHidden();
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await expect(handle).toBeVisible();
  await handle.press('ArrowRight');
  expectedWidth += 10;
  await expect(handle).toHaveAttribute('aria-valuenow', String(expectedWidth));
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
  await expect(rail.getByRole('button', { name: '管理', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await rail.getByRole('button', { name: '工作', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
  await page.reload();
  await expect(handle).toBeVisible();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
});

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Workspace sidebar resizing respects boundaries and restores after reload: ${locale}`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/console');
    await page
      .getByRole('button', { name: locale === 'zh-CN' ? '进入控制台' : 'Open console' })
      .click();
    const tree = page.locator('aside.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    await tree.getByRole('button', { name: 'project', exact: true }).click();
    const treeHandle = page.getByRole('separator', {
      name: locale === 'zh-CN' ? '调整侧栏宽度' : 'Resize sidebar'
    });
    const asideHandle = page.getByRole('separator', {
      name: locale === 'zh-CN' ? '调整工作区侧栏宽度' : 'Resize workspace aside'
    });
    const aside = page.locator('.workbench-aside');
    await expect(asideHandle).toBeVisible();
    await expect(aside).toHaveCSS('width', '320px');
    const initialTree = (await tree.boundingBox())!.width;
    const initialAside = (await aside.boundingBox())!.width;
    await treeHandle.evaluate((element) => {
      element.addEventListener('pointermove', () => {
        requestAnimationFrame(() => {
          const treeBox = document.querySelector('aside.workspace-tree')!.getBoundingClientRect();
          const treeRight = treeBox.right;
          const box = element.getBoundingClientRect();
          const line = box.left + parseFloat(getComputedStyle(element, '::before').left);
          const sample = {
            headerGap:
              document.querySelector('.workbench-header')!.getBoundingClientRect().left - treeRight,
            surfaceGap:
              document.querySelector('.workbench')!.getBoundingClientRect().left - treeRight,
            lineGap: line - (treeRight - 1),
            topGap: box.top - treeBox.top,
            bottomGap: box.bottom - treeBox.bottom
          };
          const samples = JSON.parse(
            element.getAttribute('data-test-alignment') ?? '[]'
          ) as (typeof sample)[];
          element.setAttribute(
            'data-test-alignment',
            JSON.stringify([...samples, sample].slice(-32))
          );
        });
      });
    });
    for (const [handle, delta] of [
      [treeHandle, 65],
      [asideHandle, -100]
    ] as const) {
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + 100, { steps: 8 });
      if (handle === treeHandle) {
        const x = box.x + box.width / 2 + delta;
        await page.mouse.move(x, 20, { steps: 4 });
        await page.mouse.move(x, 1040, { steps: 4 });
        const samples = await handle.evaluate(async (element) => {
          await new Promise(requestAnimationFrame);
          return JSON.parse(element.getAttribute('data-test-alignment') ?? '[]') as {
            headerGap: number;
            surfaceGap: number;
            lineGap: number;
            topGap: number;
            bottomGap: number;
          }[];
        });
        expect(samples.length).toBeGreaterThan(0);
        expect(
          Math.max(...samples.map((sample) => Math.abs(sample.headerGap)))
        ).toBeLessThanOrEqual(0.5);
        for (const sample of samples) {
          expect(Math.abs(sample.headerGap)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(sample.surfaceGap)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(sample.lineGap)).toBeLessThanOrEqual(0.5);
          expect(sample.topGap).toBe(0);
          expect(sample.bottomGap).toBe(0);
        }
        if (locale === 'zh-CN') {
          await page.screenshot({ path: test.info().outputPath('sidebar-divider.png') });
        }
      }
      await page.mouse.up();
    }
    await expect
      .poll(async () => (await tree.boundingBox())!.width)
      .toBeCloseTo(initialTree + 65, 0);
    await expect
      .poll(async () => (await aside.boundingBox())!.width)
      .toBeCloseTo(initialAside + 100, 0);
    const saved = await page.evaluate(() => localStorage.getItem('mar.workbench.panel-widths.v1'));
    await page.reload();
    await expect(asideHandle).toBeVisible();
    await expect
      .poll(async () => (await tree.boundingBox())!.width)
      .toBeCloseTo(initialTree + 65, 0);
    await expect
      .poll(async () => (await aside.boundingBox())!.width)
      .toBeCloseTo(initialAside + 100, 0);
    for (const [handle, target, initial] of [
      [treeHandle, tree, initialTree + 65],
      [asideHandle, aside, initialAside + 100]
    ] as const) {
      await expect(handle).toHaveAttribute('tabindex', '0');
      await handle.evaluate((element) => {
        element.addEventListener(
          'pointerdown',
          (event) => {
            element.setAttribute('data-test-pointer', String((event as PointerEvent).pointerId));
          },
          { once: true }
        );
      });
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 100);
      await page.mouse.down();
      await expect(handle).toHaveClass(/dragging/);
      await page.mouse.move(box.x + box.width / 2, box.y + 101);
      await handle.evaluate((element) => {
        element.releasePointerCapture(Number(element.getAttribute('data-test-pointer')));
        element.removeAttribute('data-test-pointer');
      });
      await page.mouse.move(box.x + 70, box.y + 100);
      await expect(handle).not.toHaveClass(/dragging/);
      await page.mouse.up();
      await expect.poll(async () => (await target.boundingBox())!.width).toBeCloseTo(initial, 0);
    }
    for (const [handle, target, min, max, direction] of [
      [treeHandle, tree, 211, 411, 1],
      [asideHandle, aside, 275, 600, -1]
    ] as const) {
      const dragTo = async (x: number) => {
        const box = (await handle.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + 100);
        await page.mouse.down();
        await page.mouse.move(x, box.y + 100, { steps: 8 });
        await page.mouse.up();
      };
      await dragTo(direction === 1 ? 0 : 1919);
      await expect.poll(async () => (await target.boundingBox())!.width).toBe(min);
      await dragTo(direction === 1 ? 1919 : 0);
      await expect.poll(async () => (await target.boundingBox())!.width).toBe(max);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect
      .poll(async () => (await page.locator('.conversation-panel').boundingBox())!.width)
      .toBeGreaterThanOrEqual(359);
    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(asideHandle).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(treeHandle).toBeHidden();
    await expect(page.locator('.workbench')).toHaveClass(/compact/);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page
      .getByRole('button', { name: locale === 'zh-CN' ? '展开侧栏' : 'Expand sidebar' })
      .click();
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(411);
    await expect.poll(async () => (await aside.boundingBox())!.width).toBe(600);
    expect(saved).not.toBeNull();
    await page.evaluate(() => localStorage.setItem('mar.workbench.panel-widths.v1', '{'));
    await page.reload();
    await expect(asideHandle).toBeVisible();
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(initialTree);
    await expect.poll(async () => (await aside.boundingBox())!.width).toBe(initialAside);
  });
}

test('Resource-tree whitespace and Node context menus refresh Workspaces added by other users', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let nodesRequestCount = 0;
  let workspacesRequestCount = 0;
  await page.route('**/api/nodes', (route) => {
    nodesRequestCount += 1;
    return json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '共享节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {}
        }
      ]
    });
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) => {
    workspacesRequestCount += 1;
    return json(route, {
      workspaces: [
        { id: 'workspace-1', displayName: '原有工作区', path: '/project', kind: 'DIRECTORY' },
        ...(workspacesRequestCount > 1
          ? [{ id: 'workspace-2', displayName: '新增工作区', path: '/new', kind: 'DIRECTORY' }]
          : [])
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('aside.workspace-tree');
  await tree.getByRole('button', { name: '共享节点', exact: true }).click();
  await expect(tree.getByRole('button', { name: '原有工作区', exact: true })).toBeVisible();

  await tree.getByRole('button', { name: '共享节点', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '刷新工作区' }).click();
  await expect(tree.getByRole('button', { name: '新增工作区', exact: true })).toBeVisible();
  expect(nodesRequestCount).toBe(1);

  const bounds = (await tree.boundingBox())!;
  const refresh = page.getByRole('menuitem', { name: '刷新工作区' });
  const menu = page.getByRole('menu').filter({ has: refresh });
  for (const point of [
    { x: bounds.x + 30, y: bounds.y + 350 },
    { x: bounds.x + 60, y: bounds.y + 450 }
  ]) {
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await expect(menu).toBeVisible();
    await expect(async () => {
      const menuBounds = (await menu.boundingBox())!;
      expect(Math.abs(menuBounds.x - point.x)).toBeLessThan(12);
      expect(Math.abs(menuBounds.y - point.y)).toBeLessThan(12);
    }).toPass({ timeout: 3_000 });
  }
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(tree).toBeFocused();

  await page.mouse.click(bounds.x + 60, bounds.y + 450, { button: 'right' });
  await expect(menu).toBeVisible();
  await tree.getByRole('button', { name: '共享节点', exact: true }).click({ button: 'right' });
  await expect(menu).toHaveCount(1);
  await expect(menu.getByRole('menuitem', { name: '节点详情', exact: true })).toBeVisible();
  await page.mouse.click(bounds.x + 60, bounds.y + 450);

  const bottom = bounds.y + bounds.height - 5;
  await page.mouse.click(bounds.x + 60, bottom, { button: 'right' });
  await expect(async () => {
    const menuBounds = (await menu.boundingBox())!;
    expect(Math.abs(menuBounds.y + menuBounds.height - bottom)).toBeLessThan(12);
  }).toPass({ timeout: 3_000 });
  await refresh.click();
  await expect.poll(() => nodesRequestCount).toBe(2);
  await expect.poll(() => workspacesRequestCount).toBe(3);
});

test('Work resource trees support local filtering and desktop and mobile sidebar scrolling', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '前端节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        },
        {
          id: 'node-2',
          displayName: '运维节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        },
        {
          id: 'node-3',
          displayName: '127.0.0.1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  await page.route('**/api/nodes/node-2/workbench-capabilities', (route) =>
    json(route, {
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
    })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-2(?:&|$)/, (route) =>
    json(route, { profiles: [] })
  );
  let workspaceRequests = 0;
  await page.route('**/api/workspaces?nodeId=node-1', (route) => {
    workspaceRequests += 1;
    return json(route, {
      workspaces: [
        {
          id: 'workspace-console',
          displayName: '控制台',
          path: '/srv/frontend/console',
          kind: 'DIRECTORY',
          groupName: '产品'
        },
        {
          id: 'workspace-assets',
          displayName: '素材',
          path: '/srv/frontend/assets',
          kind: 'DIRECTORY',
          groupName: null
        }
      ]
    });
  });
  await page.route('**/api/workspaces?nodeId=node-2', (route) => {
    workspaceRequests += 1;
    return json(route, {
      workspaces: [
        {
          id: 'workspace-runbooks',
          displayName: '运行手册',
          path: '/srv/operations/runbooks',
          kind: 'DIRECTORY',
          groupName: '运维'
        }
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await expect(tree.getByRole('button', { name: '127.0.0.1', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: '前端节点', exact: true }).click();
  await expect(tree.getByRole('button', { name: '素材', exact: true })).toBeVisible();
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 产品', exact: true })
  ).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  const frontendTreeItem = tree.locator('.node-tree > li').filter({
    has: page.getByRole('button', { name: '前端节点', exact: true })
  });
  const firstLevelEntries = frontendTreeItem.locator(':scope > .workspace-branches > li');
  await expect(firstLevelEntries).toHaveCount(2);
  await expect(firstLevelEntries.nth(0)).toHaveClass(/workspace-group/);
  await expect(
    firstLevelEntries.nth(1).getByRole('button', { name: '素材', exact: true })
  ).toBeVisible();
  const productGroup = firstLevelEntries.nth(0);
  await expect(productGroup).toHaveCSS('display', 'block');
  await productGroup.getByRole('button', { name: '展开工作区分组 产品', exact: true }).click();
  const consoleWorkspace = productGroup.getByRole('button', { name: '控制台', exact: true });
  await expect(consoleWorkspace).toBeVisible();
  const [groupBox, workspaceBox, workspaceRowBox, groupIconBox, workspaceLabelBox, assetsBox] =
    await Promise.all([
      productGroup.getByRole('button', { name: /工作区分组 产品$/ }).boundingBox(),
      consoleWorkspace.boundingBox(),
      productGroup.locator('.workspace-group-branches > li').boundingBox(),
      productGroup.locator('.workspace-group-toggle .tree-type-icon').boundingBox(),
      consoleWorkspace.locator('.workspace-branch-content > span').boundingBox(),
      firstLevelEntries.nth(1).locator('.workspace-branch-content > span').boundingBox()
    ]);
  if (
    groupBox === null ||
    workspaceBox === null ||
    workspaceRowBox === null ||
    groupIconBox === null ||
    workspaceLabelBox === null ||
    assetsBox === null
  )
    throw new Error('WORKSPACE_GROUP_LAYOUT_MISSING');
  expect(workspaceBox.y).toBeGreaterThan(groupBox.y);
  expect(workspaceRowBox.x).toBe(groupBox.x);
  expect(workspaceRowBox.width).toBe(groupBox.width);
  expect(workspaceBox.x).toBe(workspaceRowBox.x + 36);
  expect(Math.abs(assetsBox.x - groupIconBox.x)).toBeLessThanOrEqual(1);
  expect(workspaceLabelBox.x - assetsBox.x).toBe(16);
  await expect(frontendTreeItem.locator('.tree-node-icon .tree-type-icon')).toBeVisible();
  await expect(productGroup.locator('.workspace-group-toggle .tree-type-icon')).toBeVisible();
  await expect(tree.locator('.workspace-branch-button .tree-type-icon')).toHaveCount(0);
  await expect(productGroup.locator('.workspace-group-toggle')).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await page.mouse.move(800, 500);
  for (const theme of ['daylight', 'dark']) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await tree.screenshot({ path: test.info().outputPath(`workspace-tree-${theme}.png`) });
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'daylight'));
  await tree.getByRole('button', { name: '运维节点', exact: true }).click();
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 运维', exact: true })
  ).toBeVisible();
  await tree.getByRole('button', { name: '展开工作区分组 运维', exact: true }).click();
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toBeVisible();
  expect(workspaceRequests).toBe(2);

  const filter = tree.getByRole('textbox', { name: '搜索节点和工作区' });
  await filter.fill('console');
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toHaveCount(0);

  await filter.fill('运维');
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toBeVisible();

  await filter.fill('前端');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  await expect(tree.getByRole('button', { name: '素材', exact: true })).toHaveCount(0);

  await filter.fill('127');
  await expect(tree.getByRole('button', { name: '127.0.0.1', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toHaveCount(0);

  await filter.fill('/srv/frontend');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toBeVisible();

  await filter.fill('not-found');
  await expect(tree.getByText('没有匹配的节点或工作区。', { exact: true })).toBeVisible();
  await filter.fill('');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toBeVisible();
  expect(workspaceRequests).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await selectMobileMode(page, '工作');
  await expect(tree).toBeVisible();
  const mobileGroupToggle = productGroup.locator('.workspace-group-toggle');
  if ((await mobileGroupToggle.getAttribute('aria-expanded')) === 'false')
    await mobileGroupToggle.click();
  for (const control of [
    frontendTreeItem.locator('.node-expand-button'),
    mobileGroupToggle,
    consoleWorkspace
  ]) {
    await expect(control).toBeVisible();
    const bounds = await control.boundingBox();
    expect(bounds?.height).toBeGreaterThanOrEqual(30);
  }
  const mobileOffsets = await frontendTreeItem.evaluate((element) => {
    const left = element.getBoundingClientRect().left;
    const offset = (selector: string) => {
      const target = element.querySelector(selector);
      if (!target) throw new Error(`WORKSPACE_TREE_LAYOUT_MISSING: ${selector}`);
      return target.getBoundingClientRect().left - left;
    };
    return {
      nodeIcon: offset('.tree-node-icon'),
      groupIcon: offset('.workspace-group-toggle .tree-type-icon'),
      workspace: offset(
        ':scope > .workspace-branches > li:not(.workspace-group) .workspace-branch-content'
      ),
      groupedWorkspace: offset('.workspace-group-branches .workspace-branch-content')
    };
  });
  expect(mobileOffsets).toEqual({
    nodeIcon: 26,
    groupIcon: 42,
    workspace: 42,
    groupedWorkspace: 58
  });
  await expect
    .poll(() =>
      frontendTreeItem.evaluate((element) => {
        const gap = (arrowSelector: string, iconSelector: string) => {
          const arrow = element.querySelector(arrowSelector)?.getBoundingClientRect();
          const icon = element.querySelector(iconSelector)?.getBoundingClientRect();
          if (!arrow || !icon) throw new Error('WORKSPACE_TREE_ICON_LAYOUT_MISSING');
          return icon.left - arrow.right;
        };
        return {
          node: gap('.node-expand-button .tree-chevron', '.tree-node-icon'),
          group: gap(
            '.workspace-group-toggle .tree-chevron',
            '.workspace-group-toggle .tree-type-icon'
          )
        };
      })
    )
    .toEqual({ node: 4, group: 4 });
  await tree.screenshot({ path: test.info().outputPath('workspace-tree-mobile.png') });

  for (const viewport of [
    { width: 390, height: 240 },
    { width: 1280, height: 240 }
  ]) {
    await page.setViewportSize(viewport);
    if (viewport.width > 767) {
      await page.getByRole('button', { name: '展开侧栏' }).click();
    }
    const scroller = tree.locator('.work-tree-scroll');
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    await expect
      .poll(() => scroller.evaluate((element) => element.getBoundingClientRect().width))
      .toBeGreaterThan(200);
    expect(
      await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)
    ).toBeGreaterThan(0);
    await scroller.evaluate((element) => (element.scrollTop = 0));
    const bounds = await scroller.boundingBox();
    if (!bounds) throw new Error('WORKSPACE_TREE_SCROLL_TARGET_MISSING');
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    if (viewport.width <= 767 && page.context().browser()?.browserType().name() === 'chromium') {
      await scroller.evaluate((element) => (element.scrollTop = 0));
      const client = await page.context().newCDPSession(page);
      try {
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        const x = Math.round(bounds.x + bounds.width / 2);
        const y = Math.round(bounds.y + bounds.height * 0.75);
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }]
        });
        for (let step = 1; step <= 5; step++) {
          await client.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: y - step * 18 }]
          });
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          );
        }
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect
          .poll(() => scroller.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
      } finally {
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await client.detach();
      }
    }
  }
});

test('Workspace group moves and drags use Workspace-registration permission', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '可分组节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          manageable: false,
          workspaceCreatable: true,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  const groupNames = new Map<string, string | null>([
    ['workspace-new', null],
    ['workspace-ungrouped', null],
    ['workspace-ungrouped-target', null],
    ['workspace-existing', '已有分组']
  ]);
  const updates: Array<{ readonly workspaceId: string; readonly groupName: string | null }> = [];
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-new',
          displayName: '待分组工作区',
          path: '/srv/new',
          kind: 'DIRECTORY',
          groupName: groupNames.get('workspace-new')
        },
        {
          id: 'workspace-ungrouped',
          displayName: '未分组工作区',
          path: '/srv/ungrouped',
          kind: 'DIRECTORY',
          manageable: false,
          groupName: groupNames.get('workspace-ungrouped')
        },
        {
          id: 'workspace-ungrouped-target',
          displayName: '未分组目标工作区',
          path: '/srv/ungrouped-target',
          kind: 'DIRECTORY',
          manageable: true,
          groupName: groupNames.get('workspace-ungrouped-target')
        },
        {
          id: 'workspace-existing',
          displayName: '已有分组工作区',
          path: '/srv/existing',
          kind: 'DIRECTORY',
          groupName: groupNames.get('workspace-existing')
        }
      ]
    })
  );
  const removals: string[] = [];
  await page.route(
    /\/api\/workspaces\/(workspace-new|workspace-ungrouped|workspace-ungrouped-target|workspace-existing)\?nodeId=node-1$/,
    (route) => {
      const workspaceId = new URL(route.request().url()).pathname.split('/').at(-1)!;
      if (route.request().method() === 'DELETE') {
        removals.push(workspaceId);
        return json(route, {});
      }
      if (route.request().method() !== 'PATCH') return route.fulfill({ status: 405 });
      const body = JSON.parse(route.request().postData() ?? '{}') as {
        readonly groupName?: string | null;
      };
      if (!('groupName' in body)) return route.fulfill({ status: 400 });
      const groupName = body.groupName ?? null;
      groupNames.set(workspaceId, groupName);
      updates.push({ workspaceId, groupName });
      return json(route, { groupName });
    }
  );

  const drag = async (source: Locator, target: Locator) => {
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await source.dispatchEvent('dragstart', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });
    await source.dispatchEvent('dragend', { dataTransfer });
  };

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: '可分组节点', exact: true }).click();
  const newWorkspaceRow = tree
    .getByRole('button', { name: '待分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await newWorkspaceRow.hover();
  await newWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const moveGroupDialog = page.getByRole('dialog', { name: '移动到分组' });
  await moveGroupDialog.getByRole('combobox', { name: '工作区分组' }).click();
  await page.getByRole('listbox').getByRole('option', { name: '已有分组', exact: true }).click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toEqual([{ workspaceId: 'workspace-new', groupName: '已有分组' }]);

  const ungroupedWorkspaceRow = tree
    .getByRole('button', { name: '未分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await ungroupedWorkspaceRow.hover();
  await ungroupedWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const groupInput = moveGroupDialog.getByRole('combobox', { name: '工作区分组' });
  await groupInput.fill('a'.repeat(129));
  await groupInput.press('Enter');
  const groupError = moveGroupDialog.getByRole('alert');
  await expect(groupError).toBeVisible();
  await expect(groupError).toHaveCSS('margin-top', '6px');
  await expect(groupInput).toHaveAttribute('aria-invalid', 'true');
  await expect(moveGroupDialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.screenshot({
    path: testInfo.outputPath('group-validation.png'),
    animations: 'disabled'
  });
  await groupInput.fill('新分组');
  await moveGroupDialog.getByRole('combobox', { name: '工作区分组' }).press('Enter');
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-ungrouped',
      groupName: '新分组'
    });
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 新分组', exact: true })
  ).toBeVisible();

  await tree.getByRole('button', { name: '展开工作区分组 已有分组', exact: true }).click();
  const existingWorkspaceRow = tree
    .getByRole('button', { name: '已有分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await existingWorkspaceRow.hover();
  await existingWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const clearGroup = moveGroupDialog.getByRole('button', { name: '清空', exact: true });
  await groupInput.hover();
  await expect(clearGroup).toBeVisible();
  await expect(clearGroup).toHaveCSS('opacity', '1');
  await clearGroup.click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-existing',
      groupName: null
    });

  const existingGroup = tree.getByRole('button', {
    name: '收起工作区分组 已有分组',
    exact: true
  });
  const groupedNewWorkspaceRow = tree
    .getByRole('button', { name: '待分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await tree.getByRole('button', { name: '展开工作区分组 新分组', exact: true }).click();
  const newlyGroupedWorkspaceRow = tree
    .getByRole('button', { name: '未分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  const ungroupedTargetWorkspaceRow = tree
    .getByRole('button', { name: '未分组目标工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await drag(newlyGroupedWorkspaceRow, existingGroup);
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-ungrouped',
      groupName: '已有分组'
    });

  await drag(groupedNewWorkspaceRow, ungroupedTargetWorkspaceRow);
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-new',
      groupName: null
    });

  await ungroupedTargetWorkspaceRow.hover();
  await ungroupedTargetWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeEnabled();
  await page.getByRole('menuitem', { name: '移除工作区' }).click();
  const removeDialog = page.getByRole('dialog', { name: '移除工作区' });
  await removeDialog.getByRole('button', { name: '移除工作区', exact: true }).click();
  await expect.poll(() => removals).toEqual(['workspace-ungrouped-target']);

  await tree.getByRole('button', { name: '未分组工作区', exact: true }).click();
  await page.getByRole('button', { name: '更多工作区操作' }).click();
  const menu = page.getByRole('menu', { name: '更多工作区操作' });
  await expect(menu.getByRole('menuitem', { name: '重命名' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: /上移|下移|移除工作区/ })).toHaveCount(0);
  await menu.getByRole('menuitem', { name: '移动到分组' }).click();
  await groupInput.hover();
  await clearGroup.click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates.at(-1))
    .toEqual({ workspaceId: 'workspace-ungrouped', groupName: null });
});

test('Work resource trees do not substitute Workspace-management permission for grouping permission', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '只可管理节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          manageable: true,
          workspaceCreatable: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  await page.route('**/api/connectors/nodes/node-1/workspaces/workspace-1/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/workspaces/workspace-1/git-policy?nodeId=node-1', (route) =>
    json(route, { preserveGitConfig: false })
  );
  const changes: string[] = [];
  await page.route('**/api/workspaces/workspace-1?nodeId=node-1', (route) => {
    changes.push(route.request().method());
    return route.fulfill({ status: 403 });
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-1',
          displayName: '受限工作区',
          path: '/srv/restricted',
          manageable: true,
          kind: 'DIRECTORY'
        },
        {
          id: 'workspace-2',
          displayName: 'Target',
          path: '/srv/target',
          kind: 'DIRECTORY',
          groupName: 'Restricted'
        }
      ]
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: '只可管理节点', exact: true }).click();
  const workspaceRow = tree
    .getByRole('button', { name: '受限工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  // Local reordering remains available, but cannot move a workspace across groups.
  const group = tree.getByRole('button', { name: '展开工作区分组 Restricted', exact: true });
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await workspaceRow.dispatchEvent('dragstart', { dataTransfer });
  await group.dispatchEvent('dragover', { dataTransfer });
  await expect(group.locator('..')).not.toHaveClass(/drop-target/);
  await group.dispatchEvent('drop', { dataTransfer });
  await workspaceRow.dispatchEvent('dragend', { dataTransfer });
  await workspaceRow.hover();
  await workspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移动到分组' })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await workspaceRow.getByRole('button', { name: '受限工作区', exact: true }).click();
  const more = page.getByRole('button', { name: '更多工作区操作' });
  await more.click();
  await expect(page.getByRole('menuitem', { name: '移动到分组' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '重命名' }).click();
  const rename = page.getByRole('dialog', { name: '重命名工作区' });
  await expect(rename.getByRole('textbox')).toHaveValue('受限工作区');
  await rename.getByRole('button', { name: '取消' }).click();
  await more.click();
  await page.getByRole('menuitem', { name: '工作区详情' }).click();
  await expect(page.getByRole('dialog', { name: '工作区详情' })).toContainText('/srv/restricted');
  expect(changes).toEqual([]);
});

test('Reload restores Workspace Tabs and valid sessions, and defaults to a new draft otherwise', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
  await page.route(/\/api\/workspaces\/workspace-2\/changes(?:\?.*)?$/, (route) =>
    json(route, { changes: [] })
  );
  const sessions = [1, 2].map((index) => ({
    id: `session-${index}`,
    workspaceId: `workspace-${index}`,
    runner: 'codex',
    externalSessionId: `native-${index}`,
    customTitle: `持久化会话 ${index}`,
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  let empty = false;
  let holdSessionOne = false;
  let heldRequests = 0;
  let sessionTwoReads = 0;
  let releaseSessionOne!: () => void;
  const delayedSessionOne = new Promise<void>((resolve) => {
    releaseSessionOne = resolve;
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/another-project', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    const workspaceId = new URL(route.request().url()).searchParams.get('workspaceId');
    return json(route, {
      sessions: empty ? [] : sessions.filter((session) => session.workspaceId === workspaceId),
      nextCursor: null
    });
  });
  await page.route(/\/api\/workspaces\/workspace-[12]\/watch$/, (route) => {
    const workspaceId = route
      .request()
      .url()
      .match(/workspaces\/(workspace-\d+)\/watch$/)?.[1];
    return fulfillMockWorkspaceWatch(
      page,
      route,
      empty ? undefined : sessions.find((session) => session.workspaceId === workspaceId),
      'DIRECTORY'
    );
  });
  await page.route(/\/api\/agent-sessions\/[^/?]+\?nodeId=node-1$/, async (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-1);
    if (sessionId === 'session-2') sessionTwoReads++;
    if (holdSessionOne && sessionId === 'session-1') {
      heldRequests += 1;
      await delayedSessionOne;
    }
    const session = empty ? undefined : sessions.find((session) => session.id === sessionId);
    return session === undefined
      ? route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'SESSION_NOT_FOUND' })
        })
      : json(route, { session });
  });
  await page.route(/\/api\/agent-sessions\/session-[12]\/watch(?:\?.*)?$/, (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-2);
    const session = sessions.find((session) => session.id === sessionId)!;
    return fulfillMockSessionWatch(
      page,
      route,
      session,
      sessionWatchSnapshot(session, `恢复内容 ${session.id}`)
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
  await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  await page.locator('.workspace-tree').getByRole('button', { name: 'another-project' }).click();
  await page.locator('.session-link').filter({ hasText: '持久化会话 2' }).click();
  await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]').map(
          (tab: { workspaceId: string; selectedSessionId?: string }) => [
            tab.workspaceId,
            tab.selectedSessionId
          ]
        )
      )
    )
    .toEqual([
      ['workspace-2', 'session-2'],
      ['workspace-1', 'session-1']
    ]);

  sessionTwoReads = 0;
  await test.step('Hold and fail the first Node read without showing the welcome page or losing saved tabs', async () => {
    let releaseNodes!: () => void;
    const delayedNodes = new Promise<void>((resolve) => {
      releaseNodes = resolve;
    });
    await page.route(
      '**/api/nodes',
      async (route) => {
        await delayedNodes;
        await route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } });
      },
      { times: 1 }
    );
    try {
      await page.reload();
      await expect(page.getByRole('progressbar', { name: '正在恢复工作台' })).toBeVisible();
      await expect(page.getByRole('heading', { name: '选择一个工作区' })).toHaveCount(0);
      await expect(page.locator('.workspace-tab')).toHaveCount(0);
      await page.keyboard.press('Alt+Shift+W');
      await page.screenshot({ path: testInfo.outputPath('workspace-restoring.png') });
      await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
      await page.route(/\/api\/conversations\?limit=20$/, (route) =>
        json(route, { items: [], nextCursor: null })
      );
      await page.getByRole('radio', { name: '对话', exact: true }).check();
      await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
      await expect(page).toHaveURL(/view=conversations/);
      await page.locator('[data-tab-id=chat] .tab-close').click();
      await expect(page.getByRole('progressbar', { name: '正在恢复工作台' })).toBeVisible();
    } finally {
      releaseNodes();
    }
    await expect(
      page.getByText('暂时无法加载节点列表，已打开的工作区标签仍会保留。')
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: '选择一个工作区' })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('workspace-retry.png') });
    await page.getByRole('button', { name: '重试', exact: true }).click();
  });
  await expect(page.locator('.workspace-tab')).toHaveCount(2);
  await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
  expect(sessionTwoReads).toBe(1);
  await expect(page.getByRole('tab', { name: /^another-project\b/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.screenshot({ path: testInfo.outputPath('workspace-restored.png') });
  holdSessionOne = true;
  try {
    await page.getByRole('tab', { name: /^project\b/ }).click();
    await expect.poll(() => heldRequests).toBe(1);
    await expect(page.locator('.conversation-panel textarea')).toBeEditable();
    await expect(page.locator('.conversation-panel textarea')).not.toBeFocused();
    await page.getByRole('tab', { name: /^another-project\b/ }).click();
    await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
              .sessionId
        )
      )
      .toBe('session-2');
    await page.getByRole('tab', { name: /^project\b/ }).click();
    await expect.poll(() => heldRequests).toBe(2);
  } finally {
    holdSessionOne = false;
    releaseSessionOne();
  }
  await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();

  const composer = page.locator('.conversation-panel textarea');
  async function useDraftDuringRestore(useDraft: () => Promise<void>) {
    let releaseLookup!: () => void;
    const delayedLookup = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    await page.route(
      '**/api/agent-sessions/session-1?nodeId=node-1',
      async (route) => {
        await delayedLookup;
        await json(route, { session: sessions[0] });
      },
      { times: 1 }
    );
    try {
      const lookup = page.waitForRequest('**/api/agent-sessions/session-1?nodeId=node-1');
      const response = page.waitForResponse('**/api/agent-sessions/session-1?nodeId=node-1');
      await page.reload();
      await lookup;
      await useDraft();
      releaseLookup();
      await response;
    } finally {
      releaseLookup();
    }
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
              .sessionId
        )
      )
      .toBeUndefined();
    await expect(page.locator('.session-link.selected')).toHaveCount(0);
  }

  await test.step('Editing the draft takes priority over a pending restore', async () => {
    await useDraftDuringRestore(() => composer.fill('Start here, not in history'));
    await expect(composer).toHaveValue('Start here, not in history');
    await composer.clear();
    await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
    await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  });

  await test.step('An attachment-only draft survives a pending restore and starts a new session', async () => {
    let attachmentId: string | undefined;
    let finishUpload!: () => void;
    const pendingUpload = new Promise<void>((resolve) => (finishUpload = resolve));
    await mockWorkspaceUploadRelay(page, {
      beforeBody: () => pendingUpload,
      received: (upload, body) => {
        attachmentId = upload.composerAttachment?.id;
        expect(body).toEqual(Buffer.from('draft'));
      }
    });
    const created = {
      ...sessions[0]!,
      id: 'attachment-session',
      externalSessionId: 'attachment-session',
      customTitle: 'Attachment draft'
    };
    await page.route('**/api/agent-sessions/start', (route) =>
      json(route, {
        session: created,
        run: {
          id: 'attachment-run',
          sessionId: created.id,
          workspaceId: created.workspaceId,
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2
        },
        delivery: 'STARTED'
      })
    );
    await page.route('**/api/agent-sessions/attachment-session/watch*', (route) =>
      fulfillMockSessionWatch(
        page,
        route,
        created,
        sessionWatchSnapshot(created, 'Attachment sent')
      )
    );
    const send = page.getByRole('button', { name: '发送', exact: true });
    try {
      await useDraftDuringRestore(async () => {
        await page.locator('.conversation-panel .attachment-file-input').setInputFiles({
          name: 'draft.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('draft')
        });
        await expect(page.locator('.conversation-panel .attachment-list')).toContainText(
          'draft.txt'
        );
        await expect(composer).toHaveValue('');
      });
      await expect(send).toBeDisabled();
    } finally {
      finishUpload();
    }
    await expect(send).toBeEnabled();
    const [submission] = await Promise.all([
      page.waitForRequest((request) =>
        /\/api\/agent-sessions\/(?:start|[^/]+\/messages)$/.test(new URL(request.url()).pathname)
      ),
      send.click()
    ]);
    expect(new URL(submission.url()).pathname).toBe('/api/agent-sessions/start');
    expect(attachmentId).toBeTruthy();
    expect(submission.postDataJSON()).toMatchObject({
      workspaceId: 'workspace-1',
      attachmentIds: [attachmentId]
    });
    await expect(page.getByText('Attachment sent', { exact: true })).toBeVisible();
    await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
    await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  });

  await test.step('Explicit New Session takes priority over a pending restore', async () => {
    await useDraftDuringRestore(async () => {
      await page.getByRole('button', { name: '新建会话', exact: true }).click();
      await expect(composer).toBeFocused();
    });
  });

  await page.evaluate(() =>
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.selection.v1',
      JSON.stringify({
        workspace: { nodeId: 'node-1', workspaceId: 'workspace-1' },
        sessionId: 'missing'
      })
    )
  );
  await page.reload();
  await expect(composer).toBeEditable();
  await expect(page.locator('.session-link').filter({ hasText: '持久化会话 1' })).toBeVisible();
  await expect(page.locator('.session-link.selected')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
            .sessionId
      )
    )
    .toBeUndefined();

  await composer.fill('Unsent workspace draft');
  await page.reload();
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect(page.locator('.session-link').filter({ hasText: '持久化会话 1' })).toBeVisible();
  await expect(page.locator('.session-link.selected')).toHaveCount(0);

  empty = true;
  await page.reload();
  await expect(page.locator('.workspace-tab')).toHaveCount(2);
  await expect(page.locator('.session-link')).toHaveCount(0);
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
            .sessionId
      )
    )
    .toBeUndefined();
});

test('Offline Nodes preserve their offline state and consistently degrade to read-only', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    false
  );

  await page.addInitScript(() => {
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.selection.v1',
      JSON.stringify({ workspace: { nodeId: 'node-1', workspaceId: 'workspace-1' } })
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await expect(page.locator('.workspace-tree .state-dot.offline')).toBeVisible();
  const placeholder = page.locator('.workspace-offline-placeholder');
  await expect(placeholder).toBeVisible();
  await expect(placeholder).toHaveText('节点离线，等待重新连接。');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(page.locator('.workspace-selection-panel')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登记工作区', exact: true })).toHaveCount(0);
  await expect(page.locator('.mar-message')).toHaveCount(0);

  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await expect(placeholder).toHaveText('Node offline. Waiting for reconnection.');
  await expect(page.locator('.mar-message')).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('offline-node-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(placeholder).toBeVisible();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  const bounds = await placeholder.boundingBox();
  const messageBounds = await placeholder.locator('.workspace-offline-message').boundingBox();
  expect(bounds!.width).toBeLessThanOrEqual(390);
  expect(
    Math.abs(messageBounds!.x + messageBounds!.width / 2 - bounds!.x - bounds!.width / 2)
  ).toBeLessThan(2);
  expect(
    Math.abs(messageBounds!.y + messageBounds!.height / 2 - bounds!.y - bounds!.height / 2)
  ).toBeLessThan(2);
  await page.screenshot({
    path: test.info().outputPath('offline-node-mobile.png'),
    animations: 'disabled'
  });
  expect(writes).toHaveLength(0);
});

test('Refreshing online Node capabilities does not briefly show unknown-capability degradation', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let releaseCapability!: () => void;
  const capabilityReady = new Promise<void>((resolve) => {
    releaseCapability = resolve;
  });
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    await capabilityReady;
    await json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        }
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

  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  releaseCapability();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
});

test('Node reconnection and page realtime recovery resynchronize Node facts and Workbench capabilities', async ({
  page
}) => {
  // Leave room for the desktop Aside's wider Terminal mode before testing reconnection.
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let capabilityRequests = 0;
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) => {
    capabilityRequests += 1;
    return json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        }
      }
    });
  });
  let nodeConnected = true;
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: nodeConnected,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect.poll(() => capabilityRequests).toBeGreaterThan(0);
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  const terminalDock = page.locator('.terminal-dock');
  await expect(terminalDock).toHaveCount(0);
  await page.locator('.workspace-aside').getByRole('button', { name: '添加辅助面标签页' }).click();
  await page.getByRole('menuitem', { name: '终端', exact: true }).click();
  await expect(terminalDock).toBeVisible();
  const grid = page.locator('.workspace-grid');
  await grid.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  const mainBounds = await grid.locator('> .conversation-panel').boundingBox();

  const initialCapabilityRequests = capabilityRequests;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', false);
  });
  const placeholder = page.locator('.workspace-offline-placeholder');
  await expect(placeholder).toBeVisible();
  const offlineMainBounds = await placeholder.boundingBox();
  expect(offlineMainBounds?.x).toEqual(mainBounds!.x);
  expect(offlineMainBounds?.width).toEqual(mainBounds!.width);
  await expect(placeholder).toHaveText('节点离线，等待重新连接。');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toHaveCount(1);
  await expect(grid.locator('> .conversation-panel')).toBeHidden();
  await expect(grid.locator('.workspace-aside')).toHaveAttribute('inert', '');
  await expect(terminalDock).toHaveCount(1);
  await expect(terminalDock).toBeVisible();
  await expect(terminalDock).toHaveAttribute('inert', '');

  // A wide Terminal must yield space when the offline desktop is narrowed.
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(() => placeholder.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(360);
  await expect(placeholder).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => placeholder.evaluate((el) => el.clientWidth)).toBe(mainBounds!.width);

  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', true);
  });
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(placeholder).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toBeVisible();
  await expect(terminalDock).toBeVisible();

  expect(capabilityRequests).toBe(initialCapabilityRequests + 1);
  nodeConnected = false;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          resumeAsResumed: boolean;
          closeActive(): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.resumeAsResumed = true;
    mock.closeActive();
  });
  await expect(placeholder).toBeVisible();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(terminalDock).toHaveCount(1);
  await expect(terminalDock).toBeVisible();
  await expect(terminalDock).toHaveAttribute('inert', '');
  await expect(page.locator('.workspace-grid')).toHaveCount(1);
  await expect(grid.locator('> .conversation-panel')).toBeHidden();
  await expect(grid.locator('.workspace-aside')).toHaveAttribute('inert', '');

  // Simulate an offline tab whose Workspace metadata is no longer loaded.
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    nodeConnected ? route.fallback() : json(route, { workspaces: [] })
  );
  await page.reload();
  await page.getByRole('tab', { name: 'project', exact: true }).click();
  await expect(placeholder).toBeVisible();
  await expect(placeholder).toHaveText('节点离线，等待重新连接。');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(terminalDock).toBeHidden();
  await expect(page.locator('.workspace-selection-panel')).toHaveCount(0);

  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await page.getByRole('tab', { name: 'project', exact: true }).click();
  await expect(placeholder).toHaveText('Node offline. Waiting for reconnection.');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('offline-workspace-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(placeholder).toBeVisible();
  const placeholderBounds = await placeholder.boundingBox();
  expect(placeholderBounds!.width).toBeLessThanOrEqual(390);
  const messageBounds = await placeholder.locator('p').boundingBox();
  expect(messageBounds!.width).toBeLessThanOrEqual(placeholderBounds!.width);
  await page.screenshot({
    path: test.info().outputPath('offline-workspace-mobile.png'),
    animations: 'disabled'
  });

  nodeConnected = true;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', true);
  });
  await expect(placeholder).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toBeVisible();
});

test('Switching Git Workspaces immediately uses the target current branch without manual refresh', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-1',
          path: '/master-project',
          kind: 'GIT_WORKSPACE',
          gitSummary: { branch: 'master' }
        },
        {
          id: 'workspace-2',
          path: '/develop-project',
          kind: 'GIT_WORKSPACE',
          gitSummary: { branch: 'master' }
        }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, { branch: 'master', changes: [] })
  );
  await page.route(/\/api\/workspaces\/workspace-2\/changes(?:\?.*)?$/, (route) =>
    json(route, { branch: 'develop', changes: [] })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await expect(tree.locator('.tree-node-row.selected')).toHaveCount(0);
  expect(
    await tree
      .locator('.tree-node-row')
      .evaluate((element) => getComputedStyle(element, '::before').content)
  ).toBe('none');
  await tree.getByRole('button', { name: 'master-project' }).click();
  const selectedWorkspace = tree.locator('.workspace-branches > li.selected');
  await expect(selectedWorkspace).toHaveCSS('box-shadow', 'none');
  expect(
    await selectedWorkspace.evaluate((element) => getComputedStyle(element, '::before').content)
  ).toBe('none');
  await expect(page.locator('.workspace-branch-tag')).toHaveText('master');

  const search = page.locator('.session-search input');
  await search.fill('unsubmitted master query');
  await tree.getByRole('button', { name: 'develop-project' }).click();

  const branch = page.locator('.workspace-branch-tag');
  await expect(branch).toHaveText('develop');
  await expect(search).toHaveValue('');
  await expect(branch.getByRole('img', { name: 'Git' })).toBeVisible();
  const sidebar = page.locator('.conversation-sidebar');
  await sidebar.screenshot({
    path: testInfo.outputPath('git-branch-desktop.png'),
    animations: 'disabled'
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开会话列表' }).click();
  await expect(branch).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: testInfo.outputPath('git-branch-mobile.png'),
    animations: 'disabled'
  });
});

test('Workspace Tabs support Alt switching and Alt+W closure while bulk close preserves pinned tabs', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [1, 2, 3].map((index) => ({
        id: `workspace-${index}`,
        path: `/project-${index}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  for (const index of [3, 2, 1])
    await tree.getByRole('button', { name: `project-${index}` }).click();

  await page.getByRole('tab', { name: /project-1/ }).click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('Alt+ArrowRight');
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('Control+2');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  const composer = page.getByRole('textbox', { name: '输入消息' });
  const dispatchCtrlClose = (shiftKey: boolean) =>
    page.evaluate((shift) => {
      const event = new KeyboardEvent('keydown', {
        key: 'w',
        code: 'KeyW',
        ctrlKey: true,
        shiftKey: shift,
        bubbles: true,
        cancelable: true
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    }, shiftKey);
  for (const [key, index] of [
    ['Control+Tab', 3],
    ['Control+Shift+Tab', 2],
    ['Alt+ArrowRight', 3],
    ['Alt+ArrowLeft', 2],
    ['Control+1', 1],
    ['Control+2', 2]
  ] as const) {
    await composer.focus();
    await page.keyboard.press(key);
    await expect(page.getByRole('tab', { name: new RegExp(`project-${index}`) })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  }
  await composer.focus();
  expect(
    await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', {
        key: '2',
        code: 'Digit2',
        ctrlKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    })
  ).toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(composer).not.toBeFocused();

  await page.getByRole('tab', { name: /project-1/ }).click();
  const existingSession = page.locator('.session-link').first();
  for (const modifier of ['Alt', 'Control']) {
    await existingSession.click();
    await expect(page.locator('.session-link.selected')).toHaveCount(1);
    await composer.focus();
    await page.keyboard.press(`${modifier}+n`);
    await expect(page.locator('.session-link.selected')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(composer).toBeFocused();
  }
  await page.getByRole('tab', { name: /project-2/ }).click();

  await page.getByRole('tab', { name: /project-1/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  await page.getByRole('tab', { name: /project-1/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await page.keyboard.press('Alt+w');
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(3);
  await page.getByRole('tab', { name: /project-2/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveCount(0);
  await tree.getByRole('button', { name: 'project-2' }).click();
  await page.getByRole('tab', { name: /project-2/ }).focus();
  await page.getByRole('tab', { name: /project-3/ }).click();
  await page.getByRole('tab', { name: /project-2/ }).click();
  await composer.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', { name: /project-2/ })).toBeVisible();
  await page.keyboard.press('Alt+w');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByRole('tab', { name: /project-1/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await page.keyboard.press('Alt+w');
  await expect(page.getByRole('tab', { name: /project-1/ })).toBeVisible();
  await page.keyboard.press('Alt+Shift+w');
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  for (const index of [2, 3]) await tree.getByRole('button', { name: `project-${index}` }).click();
  await composer.fill('Unsent workspace draft');
  expect(await dispatchCtrlClose(true)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(2);
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect(composer).toBeFocused();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  await composer.focus();
  const singleTabActivity = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]')[0]
        ?.lastActiveAt
  );
  expect(singleTabActivity).toBeGreaterThan(0);
  for (const key of ['ArrowLeft', 'ArrowRight', 'Tab']) {
    for (const repeat of [false, true]) {
      expect(
        await page.evaluate(
          ({ key, repeat }) => {
            const event = new KeyboardEvent('keydown', {
              key,
              code: key,
              altKey: key !== 'Tab',
              ctrlKey: key === 'Tab',
              repeat,
              bubbles: true,
              cancelable: true
            });
            document.activeElement?.dispatchEvent(event);
            return event.defaultPrevented;
          },
          { key, repeat }
        )
      ).toBe(true);
    }
  }
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]')[0]
          ?.lastActiveAt
    )
  ).toBe(singleTabActivity);
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByRole('button', { name: '取消固定 project-1', exact: true }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(true)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(0);

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByText('快捷键', { exact: true }).last().click();
  expect(await dispatchCtrlClose(false)).toBe(true);
  expect(await dispatchCtrlClose(true)).toBe(false);
  await expect(page.getByText('工作区：切换到前一个或后一个标签（首尾循环）')).toBeVisible();
  await expect(page.getByText('工作区：切换到下一个或前一个标签（首尾循环）')).toBeVisible();
  await expect(page.getByText('工作区：按序号切换标签（0 表示第十个）')).toBeVisible();
  await expect(
    page.locator('.shortcut-list > div').filter({ hasText: '工作区：按序号切换标签' }).locator('dt')
  ).toHaveText('Ctrl+1…9/0');
  await expect(page.getByText('工作区：新建会话')).toBeVisible();
  await expect(
    page.locator('.shortcut-list > div').filter({ hasText: '工作区：新建会话' }).locator('dt')
  ).toHaveText('Alt+N / Ctrl+N');
  await expect(
    page.getByText(
      '标签：优先关闭焦点所在 Aside 的会话/Browser，否则关闭当前非固定工作区（Composer 内也生效；其他输入框、终端或弹窗除外）'
    )
  ).toBeVisible();
  await expect(
    page.getByText(
      '工作区：关闭除当前标签外的所有非固定标签（Aside 内不执行；Main Composer 内也生效；其他输入框、终端或弹窗除外）'
    )
  ).toBeVisible();
  await expect(page.getByText('文本文件或 Diff：切换编辑/只读，或打开文本标签')).toBeVisible();
});

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Workspace Tab pinning, cross-region drag unpinning, and context menus: ${locale}`, async ({
    page
  }) => {
    const labels =
      locale === 'zh-CN'
        ? {
            enter: '进入控制台',
            work: '工作',
            previous: '前移',
            next: '后移',
            close: '关闭',
            pin: '固定',
            unpin: '取消固定'
          }
        : {
            enter: 'Open console',
            work: 'Work',
            previous: 'Move left',
            next: 'Move right',
            close: 'Close',
            pin: 'Pin',
            unpin: 'Unpin'
          };
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      json(route, {
        workspaces: [1, 2, 3].map((index) => ({
          id: `workspace-${index}`,
          path: `/project-${index}`,
          kind: 'DIRECTORY'
        }))
      })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: labels.enter, exact: true }).click();
    await page.getByRole('button', { name: labels.work, exact: true }).click();
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    for (const index of [3, 2, 1])
      await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();

    const tab = (index: number) => page.getByRole('tab', { name: new RegExp(`project-${index}`) });
    const order = () => page.locator('.workspace-tab-content > span').allTextContents();
    const previous = page.getByRole('menuitem', { name: labels.previous, exact: true });
    const next = page.getByRole('menuitem', { name: labels.next, exact: true });
    const close = page.getByRole('menuitem', { name: labels.close, exact: true });
    const activity = () =>
      page.evaluate(() => {
        const tabs = JSON.parse(
          localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
        ) as {
          id: string;
          lastActiveAt: number;
        }[];
        return Object.fromEntries(tabs.map((item) => [item.id, item.lastActiveAt]));
      });
    await tab(2).click();
    await tab(3).click();
    const originalActivity = await activity();
    await tab(1).click({ button: 'right' });
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toBeEnabled();
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await next.click();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    expect(await activity()).toEqual(originalActivity);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await tab(1).click({ button: 'right' });
    await previous.click();
    await expect.poll(order).toEqual(['project-1', 'project-2', 'project-3']);

    await tab(3).click({ button: 'right' });
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await expect(close).toBeHidden();
    await expect(tab(3)).toBeVisible();
    await tab(1).click({ button: 'right' });
    await page.locator('.workspace-tree').click({ position: { x: 5, y: 5 } });
    await expect(close).toBeHidden();

    await tab(1).click({ button: 'right' });
    await tab(2).click({ button: 'right' });
    await previous.click();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    await page.reload();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');

    const dragTab = async (source: number, target: number, after: boolean) => {
      const sourceBox = await tab(source).locator('..').boundingBox();
      const targetBox = await tab(target).locator('..').boundingBox();
      if (sourceBox === null || targetBox === null) throw new Error('Workspace Tab bounds missing');
      await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        targetBox.x + (after ? targetBox.width - 2 : 2),
        targetBox.y + targetBox.height / 2,
        { steps: 5 }
      );
      await page.mouse.up();
    };
    const beforePinActivity = await activity();
    await tab(2).click({ button: 'right' });
    const pinMenuIcon = page
      .getByRole('menuitem', { name: labels.pin, exact: true })
      .locator('svg');
    await expect(pinMenuIcon).toBeVisible();
    const pinIconMarkup = await pinMenuIcon.innerHTML();
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await tab(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await expect.poll(order).toEqual(['project-2', 'project-3', 'project-1']);
    await expect(tab(2).locator('..').locator('.tab-close')).toHaveCount(0);
    await expect(tab(2).locator('..').locator('.tab-pin')).toBeVisible();
    expect(await tab(2).locator('..').locator('.tab-pin svg').innerHTML()).toBe(pinIconMarkup);
    await tab(2).click({ button: 'right' });
    const unpinMenuIcon = page
      .getByRole('menuitem', { name: labels.unpin, exact: true })
      .locator('svg');
    await expect(unpinMenuIcon).toBeVisible();
    await expect(
      page
        .getByRole('menuitem', { name: labels.unpin, exact: true })
        .locator('[data-mar-icon="pin-off"]')
    ).toBeVisible();
    await expect(close).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await dragTab(2, 3, true);
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await expect(tab(2).locator('..')).toHaveClass(/pinned/);
    await dragTab(1, 3, false);
    await expect.poll(order).toEqual(['project-1', 'project-3', 'project-2']);
    await expect(tab(1).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(1).locator('..').locator('.tab-pin').click();
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await tab(1).click({ button: 'right' });
    await expect(previous).not.toHaveAttribute('aria-disabled', 'true');
    await previous.click();
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(1).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(1).locator('..').locator('.tab-pin').click();
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await dragTab(2, 1, true);
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(2).locator('..').locator('.tab-close')).toBeVisible();
    await expect(tab(2).locator('..').locator('.tab-pin')).toHaveCount(0);
    expect(await activity()).toEqual(beforePinActivity);
    await page.reload();
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(3).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.unpin, exact: true }).click();
    await tab(2).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await tab(2).locator('..').locator('.tab-pin').click();
    await expect(tab(2).locator('..').locator('.tab-close')).toBeVisible();
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');

    await tab(1).click({ button: 'right' });
    await close.click();
    await expect(tab(1)).toHaveCount(0);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await tab(3).click({ button: 'right' });
    await close.click();
    await expect(tab(3)).toHaveCount(0);
    await expect(tab(2)).toHaveAttribute('aria-selected', 'true');
    await tab(2).click({ button: 'right' });
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await close.click();
    await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(0);
    await expect(close).toBeHidden();
  });
}

for (const theme of ['daylight', 'dark'] as const) {
  test(`Pinned Workspace Tabs use ordinary colors without dividers: ${theme}`, async ({ page }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY');
    await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      json(route, {
        workspaces: [1, 2, 3].map((index) => ({
          id: `workspace-${index}`,
          path: `/project-${index}`,
          kind: 'DIRECTORY'
        }))
      })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    for (let index = 1; index <= 3; index++)
      await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();
    const tab = (index: number) => page.getByRole('tab', { name: `project-${index}`, exact: true });
    const colors = (index: number) =>
      tab(index)
        .locator('..')
        .evaluate((element) => ({
          background: getComputedStyle(element).backgroundColor,
          image: getComputedStyle(element).backgroundImage,
          text: getComputedStyle(element.querySelector('button')!).color
        }));
    await expect(tab(1).locator('.workspace-tab-node')).toHaveText('node-1');
    await tab(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    const pin = tab(1).locator('..');
    await expect(pin.locator('.tab-pin')).toBeVisible();
    await page.mouse.move(0, 0);
    expect(await colors(1)).toEqual(await colors(2));
    const separatorWidths = await pin.evaluate((element) =>
      [null, '::before', '::after'].map(
        (pseudo) => getComputedStyle(element, pseudo).borderRightWidth
      )
    );
    expect(separatorWidths).toEqual(['0px', '0px', '0px']);
    await tab(1).hover();
    const hoverColors = await colors(1);
    await tab(2).hover();
    expect(await colors(2)).toEqual(hoverColors);
    await tab(1).click();
    await page.mouse.move(0, 0);
    const activeColors = await colors(1);
    await pin.locator('.tab-pin').click();
    await page.mouse.move(0, 0);
    expect(await colors(1)).toEqual(activeColors);
    await expect(tab(1)).toHaveAttribute('aria-selected', 'true');
    await tab(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    await page.mouse.move(0, 0);
    const tabList = page.locator('.workspace-tabs');
    await page.screenshot({
      path: test.info().outputPath(`workspace-shell-${theme}.png`),
      animations: 'disabled'
    });
    await expect(tabList).toHaveCSS('padding-left', '2px');
    await expect(page.locator('.workbench-tree-toggle')).toHaveCSS('width', '30px');
    await tabList.evaluate((element) => {
      element.style.maxWidth = '340px';
      element.scrollLeft = 40;
    });
    await expect.poll(() => tabList.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await tab(2).hover();
    await page.locator('.workspace-tabs').screenshot({
      path: test.info().outputPath(`uniform-pinned-tabs-${theme}.png`),
      animations: 'disabled'
    });
  });
}

test('Pinned Workspace Tabs do not consume the eight-tab LRU quota and survive reload and bulk closure', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(
    page,
    Array.from({ length: 9 }, (_, index) => `workspace-${index + 2}`)
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: Array.from({ length: 10 }, (_, index) => ({
        id: `workspace-${index + 1}`,
        path: `/project-${index + 1}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  const tree = page.locator('.workspace-tree');
  for (let index = 1; index <= 10; index += 1) {
    await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();
    if (index === 1) {
      await page.getByRole('tab', { name: /^project-1(?:\s|$)/ }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    }
  }

  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(9);
  await expect(page.getByRole('tab', { name: /^project-1(?:\s|$)/ }).locator('..')).toHaveClass(
    /pinned/
  );
  await expect(page.getByRole('tab', { name: /^project-2(?:\s|$)/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /^project-10(?:\s|$)/ })).toBeVisible();
  await page.reload();
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(9);
  await expect(
    page
      .getByRole('tab', { name: /^project-1(?:\s|$)/ })
      .locator('..')
      .locator('.tab-pin')
  ).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 900 });
  const first = page.getByRole('tab', { name: 'project-1', exact: true });
  const last = page.getByRole('tab', { name: 'project-10', exact: true });
  const allTabs = page.getByRole('button', { name: '全部已打开工作区', exact: true });
  const oldest = page.getByRole('tab', { name: 'project-3', exact: true });
  await expect(page.locator('.workspace-tab-content > span').nth(1)).toHaveText('project-10');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(oldest).not.toBeInViewport();
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-3(?:\s|$)/ }).click();
  await expect(oldest).toHaveAttribute('aria-selected', 'true');
  await expect(oldest).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-10(?:\s|$)/ }).click();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(oldest).not.toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath('scrolled-workspace-tabs.png'),
    animations: 'disabled'
  });
  await page.evaluate(() => {
    const tabs = JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]');
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.tabs.v1',
      JSON.stringify(
        tabs.map((tab: { label: string }) => ({ ...tab, pinned: tab.label !== 'project-10' }))
      )
    );
  });
  await page.reload();
  await expect(page.locator('.workspace-tab.pinned')).toHaveCount(8);
  await expect(allTabs).toBeVisible();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  const labels = page.locator('.workspace-tab-content > span');
  const restoredOrder = await labels.allTextContents();
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-1(?:\s|$)/ }).click();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(first).toBeInViewport({ ratio: 0.99 });
  await expect(last).not.toBeInViewport();
  await expect(labels).toHaveText(restoredOrder);
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-10(?:\s|$)/ }).click();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(labels).toHaveText(restoredOrder);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(allTabs).toBeHidden();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath('mobile-workspace-tabs.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.evaluate(() => {
    const tabs = JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]');
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.tabs.v1',
      JSON.stringify(
        tabs.map((tab: { label: string }) => ({ ...tab, pinned: tab.label === 'project-1' }))
      )
    );
  });
  await page.reload();
  await expect(page.locator('.workspace-tab.pinned')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(last).toHaveAttribute('aria-selected', 'true');
  const more = page.locator('.workspace-tab-mobile-more');
  const closeAll = page.getByRole('menuitem', { name: '关闭全部', exact: true });
  await more.click();
  await closeAll.click();
  await expect(closeAll).toBeHidden();
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(2);
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(first.locator('..')).toHaveClass(/pinned/);
  await more.click();
  await expect(closeAll).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await last.focus();
  await page.keyboard.press('Alt+Shift+w');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Alt+w');
  await expect(first).toHaveAttribute('aria-selected', 'true');
});

test('Admin Workbench retains at most eight ordinary Workspace Tabs with stable positions and LRU eviction', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(
    page,
    Array.from({ length: 8 }, (_, index) => `workspace-${index + 2}`)
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: Array.from({ length: 9 }, (_, index) => ({
        id: `workspace-${index + 1}`,
        path: `/project-${index + 1}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  const tree = page.locator('.workspace-tree');
  for (let index = 1; index <= 8; index += 1) {
    await tree.getByRole('button', { name: `project-${index}` }).click();
  }

  await expect(page.locator('.workspace-tab')).toHaveCount(8);
  const desktopTabSizing = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const label = element.querySelector<HTMLElement>('.workspace-tab-content > span');
      if (label === null) throw new Error('Workspace tab label is missing');
      const originalLabel = label.textContent ?? '';
      const minimumWidth = element.getBoundingClientRect().width;
      label.textContent = 'adaptive-workspace-label';
      const adaptiveWidth = element.getBoundingClientRect().width;
      label.textContent = 'workspace-'.repeat(40);
      const cappedWidth = element.getBoundingClientRect().width;
      label.textContent = originalLabel;
      return {
        minimumWidth,
        adaptiveWidth,
        cappedWidth,
        maximumWidth: Number.parseFloat(getComputedStyle(element).maxWidth)
      };
    });
  expect(desktopTabSizing.minimumWidth).toBeGreaterThanOrEqual(124);
  expect(desktopTabSizing.adaptiveWidth).toBeGreaterThan(desktopTabSizing.minimumWidth);
  expect(desktopTabSizing.cappedWidth).toBeLessThanOrEqual(desktopTabSizing.maximumWidth + 1);
  const tabLabels = await page.locator('.workspace-tab-content > span').allTextContents();
  const previousLastActiveAt = await page.evaluate(() => {
    const tabs = JSON.parse(
      localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
    ) as {
      readonly label: string;
      readonly lastActiveAt: number;
    }[];
    return tabs.find((tab) => tab.label === 'project-1')?.lastActiveAt;
  });
  await page.getByRole('tab', { name: /project-1/ }).click();
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  expect(await page.locator('.workspace-tab-content > span').allTextContents()).toEqual(tabLabels);
  const draggedTab = page.getByRole('tab', { name: /project-6/ }).locator('..');
  const targetTab = page.getByRole('tab', { name: /project-1/ }).locator('..');
  const draggedBox = await draggedTab.boundingBox();
  const targetBox = await targetTab.boundingBox();
  if (draggedBox === null || targetBox === null) throw new Error('Workspace Tab bounds missing');
  await page.mouse.move(draggedBox.x + draggedBox.width / 2, draggedBox.y + draggedBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + 2, targetBox.y + targetBox.height / 2, { steps: 5 });
  await page.mouse.up();
  const expectedTabLabels = [...tabLabels];
  expectedTabLabels.splice(expectedTabLabels.indexOf('project-6'), 1);
  expectedTabLabels.splice(expectedTabLabels.indexOf('project-1'), 0, 'project-6');
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect
    .poll(() => page.locator('.workspace-tab-content > span').allTextContents())
    .toEqual(expectedTabLabels);
  await page.reload();
  await expect
    .poll(() => page.locator('.workspace-tab-content > span').allTextContents())
    .toEqual(expectedTabLabels);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const tabs = JSON.parse(
          localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
        ) as {
          readonly label: string;
          readonly lastActiveAt: number;
        }[];
        return tabs.find((tab) => tab.label === 'project-1')?.lastActiveAt;
      })
    )
    .toBeGreaterThan(previousLastActiveAt ?? 0);

  const tabTrigger = page.getByRole('tab', { name: /project-6/ });
  const inactiveTab = tabTrigger.locator('..');
  const closeTab = inactiveTab.locator('.tab-close');
  const tabBackground = () =>
    inactiveTab.evaluate((element) => getComputedStyle(element).background);
  await page.mouse.move(0, 0);
  const restingBackground = await tabBackground();
  await tabTrigger.hover();
  const hoverBackground = await tabBackground();
  expect(hoverBackground).not.toBe(restingBackground);
  await closeTab.hover();
  expect(await tabBackground()).toBe(hoverBackground);
  await expect(closeTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  await tree.getByRole('button', { name: 'project-9' }).click();
  await expect(page.locator('.workspace-tab')).toHaveCount(8);
  await expect(page.locator('.workspace-tabs')).toContainText('project-1');
  await expect(page.locator('.workspace-tabs')).not.toContainText('project-2');
  await expect(page.locator('.workspace-tabs')).toContainText('project-9');

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByRole('button', { name: '向右浏览工作区标签' })).toBeVisible();
  await page.getByRole('button', { name: '全部已打开工作区' }).click();
  await expect(page.locator('.workspace-tab-menu-list')).toContainText('project-9');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '向右浏览工作区标签' })).toBeHidden();
  await expect(page.locator('.workspace-tab').first()).toHaveCSS('touch-action', 'pan-x');
  const mobileTabSizing = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const label = element.querySelector<HTMLElement>('.workspace-tab-content > span');
      if (label === null) throw new Error('Workspace tab label is missing');
      const originalLabel = label.textContent ?? '';
      const minimumWidth = element.getBoundingClientRect().width;
      label.textContent = 'adaptive-workspace-label';
      const adaptiveWidth = element.getBoundingClientRect().width;
      label.textContent = 'workspace-'.repeat(40);
      const cappedWidth = element.getBoundingClientRect().width;
      label.textContent = originalLabel;
      return {
        minimumWidth,
        adaptiveWidth,
        cappedWidth,
        maximumWidth: Number.parseFloat(getComputedStyle(element).maxWidth)
      };
    });
  expect(mobileTabSizing.minimumWidth).toBeGreaterThanOrEqual(104);
  expect(mobileTabSizing.adaptiveWidth).toBeGreaterThan(mobileTabSizing.minimumWidth);
  expect(mobileTabSizing.cappedWidth).toBeLessThanOrEqual(mobileTabSizing.maximumWidth + 1);
  const mobileTabBounds = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const tab = element.getBoundingClientRect();
      const trigger = element.querySelector('button[role="tab"]')?.getBoundingClientRect();
      if (trigger === undefined) throw new Error('Workspace tab trigger is missing');
      return {
        tabLeft: tab.left,
        tabWidth: tab.width,
        triggerLeft: trigger.left,
        triggerWidth: trigger.width
      };
    });
  expect(Math.abs(mobileTabBounds.tabLeft - mobileTabBounds.triggerLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobileTabBounds.tabWidth - mobileTabBounds.triggerWidth)).toBeLessThanOrEqual(1);
});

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
  await page
    .getByRole('tablist', { name: '文件预览标签' })
    .getByRole('button', { name: '关闭预览' })
    .click();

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
