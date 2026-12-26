import { selectMobileMode } from './mobile-mode.js';
import { expect, type Page } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  json
} from './web-console-api.js';

export function sessionWatchSnapshot(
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

export async function prepareNetwork(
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

export function networkDialog(page: Page) {
  return page.getByRole('dialog', { name: '协作网络', exact: true });
}

export async function chooseNetworkSession(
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
