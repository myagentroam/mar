import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Page } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import { fulfillMockConversationWatch, json, mockConsoleApi } from './support/web-console-api.js';
import {
  makeConversation,
  makeConversationDirectoryPage,
  makeConversationProject,
  makeConversationProjectPage
} from './support/conversation-directory-fixture.js';

const template = {
  id: 'template-projects',
  nodeId: 'node-1',
  name: 'Planning template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'version-projects',
  available: true,
  createdAt: 1,
  updatedAt: 1
} as const;

const model = {
  id: 'model-projects',
  name: 'Planning model',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  modelId: 'planning-model',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true,
  sortOrder: 0
} as const;

const projectConversationSnapshot = conversationSnapshotSchema.parse({
  conversation: {
    id: 'project-conversation',
    nodeId: 'node-1',
    sessionId: 'project-session',
    templateId: template.id,
    templateName: template.name,
    activeVersionId: template.currentVersionId,
    title: 'New conversation',
    titleSource: 'DEFAULT',
    pinnedAt: null,
    status: 'ACTIVE',
    modelId: model.id,
    activity: { status: 'IDLE', version: 0, updatedAt: 0 },
    createdAt: 10,
    updatedAt: 10,
    lastActivityAt: 10,
    projectId: 'project-alpha',
    directoryVersion: 1
  },
  template,
  run: null,
  turns: [],
  historyNextCursor: null,
  files: [],
  models: [model],
  error: null,
  snapshotSequence: 1
});

function conversationSummary(
  id: string,
  title: string,
  projectId: string | null = null,
  createdAt = 1
) {
  return {
    id,
    nodeId: 'node-1',
    templateId: template.id,
    templateName: template.name,
    title,
    titleSource: 'CUSTOM' as const,
    pinnedAt: null,
    createdAt,
    updatedAt: createdAt,
    lastActivityAt: createdAt,
    projectId,
    directoryVersion: 1
  };
}

function makeConversationSnapshot(
  conversation: ReturnType<typeof conversationSummary>,
  sessionId: string
) {
  return conversationSnapshotSchema.parse({
    ...projectConversationSnapshot,
    conversation: {
      ...projectConversationSnapshot.conversation,
      ...conversation,
      sessionId
    }
  });
}

async function openConversationHistory(page: Page, expectedConversationId: string): Promise<void> {
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/*/model-options*', (route) =>
    json(route, { models: [model], defaultModelId: model.id })
  );
  page.on('pageerror', (error) => {
    console.error(`[conversation-projects pageerror] ${error.stack ?? error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error')
      console.error(`[conversation-projects console.error] ${message.text()}`);
  });
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.getByRole('region', { name: '对话历史列表' })).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get('conversation'))
    .toBe(expectedConversationId);
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test.describe('Conversation project directory', () => {
  test.use({ serviceWorkers: 'block' });

  test('Global Quick Open lists recent conversations with no registered work nodes', async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route('**/api/nodes', (route) => json(route, { nodes: [] }));
    const recent = conversationSummary('hosted', 'Meeting notes', null, 10);
    await page.route('**/api/conversations?*', (route) =>
      json(
        route,
        makeConversationDirectoryPage(
          new URL(route.request().url()).searchParams.get('scope') === 'recent' ? [recent] : []
        )
      )
    );
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await expect(page.getByRole('button', { name: '工作', exact: true })).toBeVisible();
    await page.keyboard.press('Control+Shift+O');
    const dialog = page.getByRole('dialog', { name: '快速打开' });
    await expect(dialog.getByRole('option')).toContainText(recent.title);
    await expect(dialog.getByRole('option')).toContainText('未归类');
  });

  test('Global Quick Open selects a visible conversation without changing the history filter', async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const first = conversationSummary('one', 'First notes', null, 10);
    const second = conversationSummary('two', 'Second notes: Café', null, 9);
    await page.route('**/api/conversation-projects?*', (route) =>
      json(route, makeConversationProjectPage([]))
    );
    await page.route('**/api/conversations?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('scope') === 'quick-open' && params.get('query') === 'cafe') {
        return json(route, {
          ...makeConversationDirectoryPage([]),
          items: [{ ...second, score: 500 }]
        });
      }
      return json(
        route,
        makeConversationDirectoryPage(
          params.get('scope') === 'latest'
            ? [first]
            : [first, second].filter((item) => item.title.includes(params.get('query') ?? ''))
        )
      );
    });
    for (const item of [first, second]) {
      await page.route(`**/api/conversations/node-1/${item.id}*`, (route) =>
        json(route, { conversation: item, project: null })
      );
      await page.route(`**/api/nodes/node-1/conversations/${item.id}/watch*`, (route) =>
        fulfillMockConversationWatch(
          page,
          route,
          item.id,
          makeConversationSnapshot(item, `session-${item.id}`)
        )
      );
    }
    await openConversationHistory(page, first.id);
    const composer = page.getByRole('textbox', { name: '输入消息', exact: true });
    await composer.fill('Keep this draft');
    const filter = page.getByRole('textbox', { name: '搜索对话标题' });
    await filter.fill('notes');
    const row = page
      .getByRole('region', { name: '对话历史列表' })
      .getByRole('button', { name: second.title, exact: true });
    await expect(row).toBeVisible();
    await page.keyboard.press('Control+Shift+O');
    const dialog = page.getByRole('dialog', { name: '快速打开' });
    await dialog.getByRole('button', { name: '对话', exact: true }).click();
    await dialog.getByRole('textbox').fill('cafe');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await expect(dialog.getByRole('option')).toContainText(second.title);
    await dialog.getByRole('textbox').press('Enter');
    await expect(dialog).toBeHidden();
    await expect(row).toHaveAttribute('aria-current', 'page');
    await expect(row).toBeInViewport();
    await expect(filter).toHaveValue('notes');
    await expect.poll(() => new URL(page.url()).searchParams.get('conversation')).toBe(second.id);
    await page.keyboard.press('Control+Shift+O');
    await dialog.getByRole('button', { name: '工作区', exact: true }).click();
    await dialog.getByRole('option').filter({ hasText: 'project' }).first().click();
    await expect(page.locator('.workspace-tree')).toBeVisible();
    await page.keyboard.press('Control+Shift+O');
    await dialog.getByRole('textbox').fill('First');
    await dialog.getByRole('option').filter({ hasText: 'First notes' }).click();
    await expect(filter).toHaveValue('notes');
    await expect(
      page
        .getByRole('region', { name: '对话历史列表' })
        .getByRole('button', { name: first.title, exact: true })
    ).toHaveAttribute('aria-current', 'page');
    await expect(composer).toHaveValue('Keep this draft');
    await filter.fill('First');
    await expect(row).toHaveCount(0);
    await page.keyboard.press('Control+Shift+O');
    await dialog.getByRole('textbox').fill('Second');
    await dialog.getByRole('option').filter({ hasText: second.title }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('conversation')).toBe(second.id);
    await expect(filter).toHaveValue('First');
    await expect(row).toHaveCount(0);
  });

  test('Conversation project creation keeps the group empty and binds a new chat only after its first message', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const writes: {
      readonly url: string;
      readonly csrf: string | undefined;
      readonly body: string;
    }[] = [];
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);

    const project = makeConversationProject({
      id: 'project-alpha',
      name: 'Release planning',
      pinnedAt: null,
      createdAt: 5
    });
    const ungrouped = conversationSummary('ungrouped-conversation', 'Unassigned notes', null, 2);
    const ungroupedSnapshot = makeConversationSnapshot(ungrouped, 'ungrouped-session');
    let projects: (typeof project)[] = [];
    let ungroupedMoved = false;
    let chatCreated = false;
    const projectCreates: Record<string, unknown>[] = [];
    const conversationCreates: Record<string, unknown>[] = [];
    const conversationMoves: Record<string, unknown>[] = [];
    const projectPageIds: string[][] = [];
    const ungroupedPageIds: string[][] = [];

    await page.route(/\/api\/conversation-projects(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'GET')
        return json(route, makeConversationProjectPage(projects));
      if (route.request().method() === 'POST') {
        projectCreates.push(route.request().postDataJSON() as Record<string, unknown>);
        projects = [project];
        return json(route, project);
      }
      return route.fallback();
    });
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) => {
      const url = new URL(route.request().url());
      const scope = url.searchParams.get('scope');
      if (scope === 'latest') return json(route, makeConversationDirectoryPage([ungrouped]));
      if (scope === 'project' && url.searchParams.get('projectId') === project.id) {
        const items = [
          ...(ungroupedMoved
            ? [
                makeConversation(ungrouped, {
                  projectId: project.id,
                  directoryVersion: 2
                })
              ]
            : []),
          ...(chatCreated ? [makeConversation(projectConversationSnapshot.conversation)] : [])
        ];
        projectPageIds.push(items.map((item) => item.id));
        return json(route, makeConversationDirectoryPage(items));
      }
      if (scope === 'ungrouped') {
        const items = ungroupedMoved ? [] : [ungrouped];
        ungroupedPageIds.push(items.map((item) => item.id));
        return json(route, makeConversationDirectoryPage(items));
      }
      return json(route, makeConversationDirectoryPage(ungroupedMoved ? [] : [ungrouped]));
    });
    await page.route('**/api/conversation-templates', (route) =>
      json(route, { templates: [template] })
    );
    await page.route('**/api/conversations/node-1/ungrouped-conversation*', (route) =>
      json(route, { conversation: ungrouped, project: null })
    );
    await page.route('**/api/nodes/node-1/conversations/ungrouped-conversation/watch*', (route) =>
      fulfillMockConversationWatch(page, route, ungrouped.id, ungroupedSnapshot)
    );
    await page.route('**/api/nodes/node-1/conversations', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      conversationCreates.push(route.request().postDataJSON() as Record<string, unknown>);
      chatCreated = true;
      return json(route, projectConversationSnapshot);
    });
    await page.route('**/api/nodes/node-1/conversations/ungrouped-conversation', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      conversationMoves.push(body);
      ungroupedMoved = body['projectId'] === project.id;
      return json(
        route,
        makeConversation(ungrouped, {
          projectId: project.id,
          directoryVersion: 2
        })
      );
    });
    await page.route('**/api/nodes/node-1/conversations/project-conversation/watch', (route) =>
      fulfillMockConversationWatch(page, route, 'project-conversation', projectConversationSnapshot)
    );
    await page.route('**/api/nodes/node-1/conversations/project-conversation/messages', (route) =>
      json(route, {
        conversation: {
          ...projectConversationSnapshot.conversation,
          title: 'Deploy the release',
          directoryVersion: 2,
          titleSource: 'AUTO',
          updatedAt: 11,
          lastActivityAt: 11
        },
        run: { id: 'project-run', status: 'RUNNING', startedAt: 11, completedAt: null }
      })
    );

    await openConversationHistory(page, ungrouped.id);
    await page.locator('html').evaluate((element) => {
      element.dataset.theme = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const history = page.getByRole('region', { name: '对话历史列表' });
    await expect(page.getByRole('radio', { name: '对话', exact: true })).toBeChecked();
    await expect(history.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
    const createProjectButton = page.getByRole('button', { name: '新建项目', exact: true });
    await expect(createProjectButton).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('conversation-history-desktop-dark-initial.png')
    });
    await createProjectButton.click();
    const dialog = page.getByRole('dialog', { name: '新建项目' });
    await expect(dialog.getByRole('textbox', { name: '项目名称', exact: true })).toBeVisible();
    await dialog.getByRole('textbox', { name: '项目名称', exact: true }).fill(project.name);
    await page.screenshot({ path: testInfo.outputPath('conversation-project-create-dialog.png') });
    await dialog.getByRole('button', { name: '创建', exact: true }).click();

    const projectRow = history.getByRole('button', { name: `项目：${project.name}`, exact: true });
    await expect(projectRow).toHaveAttribute('aria-expanded', 'false');
    await projectRow.click();
    await expect(projectRow).toHaveAttribute('aria-expanded', 'true');
    await expect(projectCreates).toEqual([{ name: project.name }]);
    await expect(conversationCreates).toHaveLength(0);
    await expect(history.getByRole('button', { name: '对话', exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('conversation-history-desktop-dark.png') });

    const ungroupedRow = history.getByRole('button', { name: ungrouped.title, exact: true });
    await expect(ungroupedRow).toBeVisible();
    await ungroupedRow.hover();
    await history
      .getByRole('button', { name: `“${ungrouped.title}”的更多操作`, exact: true })
      .click();
    const move = page.getByRole('menuitem', { name: '移动到项目', exact: true });
    const moveGroup = page.getByRole('menu', { name: '移动到项目', exact: true });
    const destination = moveGroup.getByRole('menuitem', { name: project.name, exact: true });
    await expect(move).toHaveAttribute('aria-haspopup', 'menu');
    await expect(moveGroup).toBeHidden();
    await expect(page.getByRole('menuitem', { name: project.name, exact: true })).toHaveCount(0);
    await move.press('ArrowRight');
    await expect(destination).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(moveGroup).toBeHidden();
    await expect(move).toBeFocused();
    await move.click();
    await expect(destination).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(moveGroup).toBeHidden();
    await expect(move).toBeFocused();
    await page.mouse.move(700, 20);
    await move.hover();
    await expect(destination).toBeVisible();
    await expect(moveGroup.getByRole('menuitem', { name: '新建项目', exact: true })).toBeVisible();
    await expect(move.locator('[data-mar-icon="chevron-right"]')).toBeVisible();
    expect(await moveGroup.evaluate((menu) => getComputedStyle(menu, '::before').content)).toBe(
      'none'
    );
    const row = (await move.boundingBox())!;
    const panel = (await moveGroup.boundingBox())!;
    const parentRight = await move.evaluate(
      (item) => item.closest('[role=menu]')!.getBoundingClientRect().right
    );
    expect(panel.x - parentRight).toBeCloseTo(4, 0);
    const chevron = (await move.locator('[data-mar-icon="chevron-right"]').boundingBox())!;
    expect(chevron.width).toBe(12);
    expect(chevron.y + chevron.height / 2).toBeCloseTo(row.y + row.height / 2, 0);
    const gap = panel.x - row.x - row.width;
    // A slow pointer must remain inside the menu while crossing the visual gap.
    await page.mouse.move(panel.x - gap / 2, row.y + row.height / 2);
    expect(await moveGroup.evaluate((menu) => menu.matches(':hover'))).toBe(true);
    await destination.hover();
    await page.getByRole('menuitem', { name: '编辑标题', exact: true }).hover();
    await expect(moveGroup).toBeHidden();
    await move.hover();
    await expect(destination).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(moveGroup).toBeHidden();
    await expect(move).toBeFocused();
    await move.press('Enter');
    await expect(destination).toBeFocused();
    await destination.hover();
    await page.screenshot({
      path: testInfo.outputPath('conversation-move-menu.png'),
      animations: 'disabled',
      clip: { x: 0, y: 0, width: 670, height: 640 }
    });
    await destination.click();
    await expect(move).toBeHidden();
    await expect(moveGroup).toBeHidden();
    await expect(conversationMoves).toEqual([{ projectId: project.id }]);
    await expect.poll(() => ungroupedPageIds.at(-1)?.length).toBe(0);
    await expect.poll(() => projectPageIds.at(-1)?.includes(ungrouped.id)).toBe(true);
    await expect(history.getByRole('button', { name: ungrouped.title, exact: true })).toHaveCount(
      1
    );

    const startProjectChat = history.getByRole('button', {
      name: `在“${project.name}”中新建对话`,
      exact: true
    });
    for (const [toggle, action] of [
      [history.getByRole('button', { name: '项目', exact: true }), createProjectButton],
      [
        history.getByRole('button', { name: '对话', exact: true }),
        history.getByRole('button', { name: '新建对话', exact: true })
      ],
      [projectRow, startProjectChat]
    ] as const) {
      const heading = toggle.locator('..');
      await toggle.hover();
      const fill = await heading.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(fill).not.toBe('rgba(0, 0, 0, 0)');
      await expect(toggle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await action.hover();
      await expect(heading).toHaveCSS('background-color', fill);
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await startProjectChat.click();
    const composer = page.getByRole('textbox', { name: '输入消息', exact: true });
    await expect(composer).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(composer).toHaveAttribute('placeholder', `在“${project.name}”中新建对话`);
      const draft = page.locator('.conversation-draft');
      await expect(draft.getByRole('button', { name: '选择项目' })).toHaveCount(0);
      await expect(draft.getByText(`项目：${project.name}`, { exact: true })).toHaveCount(0);
      await expect(draft.locator('> .conversation-entry-page:first-child')).toBeVisible();
    }
    // Wait for the mobile layout to mount before switching back to desktop.
    await expect(page.locator('.brand-menu-trigger')).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 960 });
    const expandSidebar = page.getByRole('button', { name: '展开侧栏', exact: true });
    await expect(expandSidebar).toBeVisible();
    await expandSidebar.click();
    await expect(history).toBeVisible();
    expect(conversationCreates).toHaveLength(0);
    const initialTabs = await page.locator('.workspace-tab').count();
    await composer.fill('Deploy the release');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => conversationCreates.length).toBe(1);
    expect(conversationCreates[0]).toMatchObject({ projectId: project.id });
    await expect(page.locator('[data-tab-id=chat]')).toHaveCount(0);
    await expect(page.locator('.workspace-tab')).toHaveCount(initialTabs);
    await expect(
      page.locator('[data-type=chat].active').getByText('Deploy the release', { exact: true })
    ).toBeVisible();
    await expect(
      history.getByRole('button', { name: 'Deploy the release', exact: true })
    ).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    if (!(await history.isVisible())) await selectMobileMode(page, '工作');
    await expect(history).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('conversation-history-mobile.png') });
  });

  test('Conversation history paginates projects before ungrouped chats in one scroll region and expands multiple groups', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 760 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

    const projects = Array.from({ length: 22 }, (_, index) =>
      makeConversationProject({
        id: `project-${String(index + 1).padStart(2, '0')}`,
        name: `Project ${String(index + 1).padStart(2, '0')}`,
        createdAt: index + 1,
        pinnedAt: null
      })
    );
    const latestConversation = conversationSummary(
      'project-01-chat-1',
      'project-01 conversation 1',
      'project-01',
      100
    );
    const latestSnapshot = makeConversationSnapshot(latestConversation, 'project-01-session');
    const latestProject = projects[0]!;
    const firstProjects = projects.slice(0, 20);
    const remainingProjects = projects.slice(20);
    const projectPageGate = gate();
    let projectContinuationStarted = false;
    let running = true;
    let ungroupedReads = 0;
    let latestReads = 0;
    const requestOrder: string[] = [];

    await page.route(/\/api\/conversation-projects(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      requestOrder.push(cursor === null ? 'projects:first' : 'projects:next');
      if (cursor === null)
        return json(route, makeConversationProjectPage(firstProjects, 'projects-next'));
      projectContinuationStarted = true;
      await projectPageGate.promise;
      return json(route, makeConversationProjectPage(remainingProjects));
    });
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) => {
      const query = new URL(route.request().url()).searchParams;
      const keyword = query.get('query');
      if (keyword) {
        const result = [
          latestConversation,
          {
            ...conversationSummary(
              'project-02-chat-1',
              'project-02 conversation 1',
              'project-02',
              100
            ),
            activity: {
              status: running ? ('RUNNING' as const) : ('IDLE' as const),
              version: running ? 1 : 2,
              updatedAt: 101
            }
          }
        ];
        return json(
          route,
          makeConversationDirectoryPage(result.filter((item) => item.title.includes(keyword)))
        );
      }
      const scope = query.get('scope');
      if (scope === 'latest') {
        latestReads += 1;
        return json(route, makeConversationDirectoryPage([latestConversation]));
      }
      if (scope === 'project') {
        const projectId = query.get('projectId');
        const index = Number(projectId?.slice('project-'.length)) || 0;
        requestOrder.push(`project:${projectId}`);
        if (index > 0 && index <= 2) {
          const firstConversation =
            index === 1
              ? latestConversation
              : conversationSummary(
                  `${projectId}-chat-1`,
                  `${projectId} conversation 1`,
                  projectId,
                  100
                );
          return json(
            route,
            makeConversationDirectoryPage([
              {
                ...firstConversation,
                activity: {
                  status: running && index === 2 ? 'RUNNING' : 'IDLE',
                  version: running ? 1 : 2,
                  updatedAt: 101
                }
              },
              conversationSummary(
                `${projectId}-chat-2`,
                `${projectId} conversation 2`,
                projectId,
                99
              )
            ])
          );
        }
        return json(route, makeConversationDirectoryPage([]));
      }
      if (scope === 'ungrouped') {
        ungroupedReads += 1;
        requestOrder.push('ungrouped');
        return json(
          route,
          makeConversationDirectoryPage([
            conversationSummary('ungrouped-1', 'Unassigned conversation 1', null, 50),
            conversationSummary('ungrouped-2', 'Unassigned conversation 2', null, 49)
          ])
        );
      }
      return json(route, makeConversationDirectoryPage([]));
    });
    await page.route('**/api/conversations/node-1/project-01-chat-1*', (route) =>
      json(route, { conversation: latestConversation, project: latestProject })
    );
    await page.route('**/api/nodes/node-1/conversations/project-01-chat-1/watch*', (route) =>
      fulfillMockConversationWatch(page, route, latestConversation.id, latestSnapshot)
    );

    await openConversationHistory(page, latestConversation.id);
    await page.locator('html').evaluate((element) => {
      element.dataset.theme = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const history = page.getByRole('region', { name: '对话历史列表' });
    const projectOne = history.getByRole('button', { name: '项目：Project 01', exact: true });
    await expect(projectOne).toHaveAttribute('aria-expanded', 'true');
    await expect(
      history.getByRole('button', { name: latestConversation.title, exact: true })
    ).toHaveAttribute('aria-current', 'page');
    await projectOne.click();
    await expect(projectOne).toHaveAttribute('aria-expanded', 'false');
    expect(latestReads).toBeGreaterThan(0);
    const finalFirstPageProject = history.getByRole('button', {
      name: '项目：Project 20',
      exact: true
    });
    await expect(finalFirstPageProject).toBeVisible();
    await history.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect.poll(() => projectContinuationStarted).toBe(true);
    expect(ungroupedReads).toBe(0);
    projectPageGate.release();
    await expect(
      history.getByRole('button', { name: '项目：Project 22', exact: true })
    ).toBeVisible();
    await expect.poll(() => ungroupedReads).toBe(1);
    expect(requestOrder.indexOf('projects:next')).toBeLessThan(requestOrder.indexOf('ungrouped'));

    const projectTwo = history.getByRole('button', { name: '项目：Project 02', exact: true });
    await expect(projectOne).toHaveAttribute('aria-expanded', 'false');
    await expect(projectTwo).toHaveAttribute('aria-expanded', 'false');
    await projectOne.click();
    await expect(
      history.getByRole('button', { name: 'project-01 conversation 1', exact: true })
    ).toBeVisible();
    await projectTwo.click();
    await expect(
      history.getByRole('button', { name: 'project-02 conversation 1', exact: true })
    ).toBeVisible();
    await expect(projectOne).toHaveAttribute('aria-expanded', 'true');
    await expect(projectTwo).toHaveAttribute('aria-expanded', 'true');

    await expect(history.getByRole('button', { name: '对话', exact: true })).toBeVisible();
    await expect(
      history.getByRole('button', { name: 'Unassigned conversation 1', exact: true })
    ).toBeVisible();
    const background = history.getByRole('button', {
      name: 'project-02 conversation 1',
      exact: true
    });
    await expect(background.locator('.history-run-indicator')).toBeVisible();
    const filter = page.getByRole('textbox', { name: '搜索对话标题' });
    await filter.fill('project-02');
    running = false;
    await page.getByRole('button', { name: '刷新对话历史' }).click();
    await expect(background.locator('.history-run-indicator')).toHaveCount(0);
    await expect(background).toBeVisible();
    await filter.fill('project-01');
    await expect(
      history.getByRole('button', { name: latestConversation.title, exact: true })
    ).toBeVisible();
    await filter.clear();
    await expect(
      history.getByRole('button', { name: latestConversation.title, exact: true })
    ).toHaveAttribute('aria-current', 'page');
    const nestedScrollAreas = await history.evaluate(
      (region) =>
        [...region.querySelectorAll<HTMLElement>('*')].filter((element) => {
          const style = getComputedStyle(element);
          return (
            (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            element.scrollHeight > element.clientHeight + 1
          );
        }).length
    );
    await expect
      .poll(() => history.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true);
    expect(nestedScrollAreas).toBe(0);

    await history.evaluate((element) => element.scrollTo(0, 0));
    await page.screenshot({
      path: testInfo.outputPath('conversation-history-desktop-waterfall.png')
    });
    await projectOne.click();
    await expect(projectOne).toHaveAttribute('aria-expanded', 'false');
    await expect(
      history.getByRole('button', { name: 'project-01 conversation 1', exact: true })
    ).toBeHidden();
    await expect(
      history.getByRole('button', { name: 'project-02 conversation 1', exact: true })
    ).toBeVisible();
    const projectsToggle = history.getByRole('button', { name: '项目', exact: true });
    await projectsToggle.click();
    await expect(projectsToggle).toHaveAttribute('aria-expanded', 'false');
    const search = page.getByRole('textbox', { name: '搜索对话标题' });
    await search.fill(latestConversation.title);
    await history.getByRole('button', { name: latestConversation.title, exact: true }).click();
    await search.clear();
    await expect(projectsToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(projectOne).toHaveAttribute('aria-expanded', 'true');
    await projectOne.click();
    await expect(projectOne).toHaveAttribute('aria-expanded', 'false');
    await projectsToggle.click();
    await expect(projectsToggle).toHaveAttribute('aria-expanded', 'false');
    await page.reload();
    await expect(projectsToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(projectOne).toHaveAttribute('aria-expanded', 'true');
    await expect(projectTwo).toHaveAttribute('aria-expanded', 'false');
    await expect(
      history.getByRole('button', { name: latestConversation.title, exact: true })
    ).toHaveAttribute('aria-current', 'page');
    await page.setViewportSize({ width: 390, height: 844 });
    if (!(await history.isVisible())) await selectMobileMode(page, '工作');
    await expect(history).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('conversation-history-mobile-waterfall.png')
    });
  });

  test('Collapsing unavailable projects loads ungrouped chats and preserves project retry', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const chat = conversationSummary('unassigned', 'Independent chat', null, 1);
    const snapshot = makeConversationSnapshot(chat, 'independent-session');
    let projects = 0;
    let ungrouped = 0;
    await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
      ++projects === 1
        ? json(
            route,
            {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Projects unavailable',
                requestId: 'projects'
              }
            },
            503
          )
        : json(route, makeConversationProjectPage([]))
    );
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) => {
      if (new URL(route.request().url()).searchParams.get('scope') === 'ungrouped') ungrouped++;
      return json(route, makeConversationDirectoryPage([chat]));
    });
    await page.route('**/api/conversations/node-1/unassigned*', (route) =>
      json(route, { conversation: chat, project: null })
    );
    await page.route('**/api/nodes/node-1/conversations/unassigned/watch*', (route) =>
      fulfillMockConversationWatch(page, route, chat.id, snapshot)
    );
    await openConversationHistory(page, chat.id);
    const history = page.getByRole('region', { name: '对话历史列表' });
    const toggle = history.getByRole('button', { name: '项目', exact: true });
    const retry = history.getByRole('button', { name: '加载失败，点击重试', exact: true });
    await expect(retry).toBeVisible();
    const row = history.getByRole('button', { name: chat.title, exact: true });
    await expect(row).toHaveAttribute('aria-current', 'page');
    expect(ungrouped).toBe(0);
    await toggle.click();
    await expect.poll(() => ungrouped).toBe(1);
    await expect(row).toHaveAttribute('aria-current', 'page');
    await toggle.click();
    await expect(retry).toBeVisible();
    expect(projects).toBe(1);
    await retry.click();
    await expect(history.getByText('暂无项目', { exact: true })).toBeVisible();
    await expect(row).toHaveAttribute('aria-current', 'page');
    expect(ungrouped).toBe(1);
  });

  test('Conversation directory stays visible and retryable while its Node is offline', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start'],
      [],
      'GIT_WORKSPACE',
      false
    );
    const project = makeConversationProject({
      id: 'offline-project',
      name: 'Offline project',
      pinnedAt: null,
      createdAt: 1
    });
    const offlineConversation = conversationSummary(
      'offline-conversation',
      'Conversation while offline',
      project.id,
      1
    );
    let watchReads = 0;
    const nodeCollectionReads: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (/^\/api\/nodes\/node-1\/conversations(?:\?.*)?$/u.test(url.pathname + url.search))
        nodeCollectionReads.push(`${request.method()} ${url.pathname}${url.search}`);
    });
    await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
      json(route, makeConversationProjectPage([project]))
    );
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get('scope') === 'latest')
        return json(route, makeConversationDirectoryPage([offlineConversation]));
      return query.get('scope') === 'project'
        ? json(route, makeConversationDirectoryPage([offlineConversation]))
        : json(route, makeConversationDirectoryPage([]));
    });
    await page.route('**/api/conversations/node-1/offline-conversation*', (route) =>
      json(route, { conversation: offlineConversation, project })
    );
    await page.route('**/api/nodes/node-1/conversations/offline-conversation', (route) =>
      json(
        route,
        {
          error: {
            code: 'NODE_OFFLINE',
            message: 'Node is offline.',
            details: 'Reconnect the Node.',
            requestId: 'conversation-offline-snapshot'
          }
        },
        503
      )
    );
    await page.route('**/api/nodes/node-1/conversations/offline-conversation/watch', (route) => {
      if (route.request().method() === 'DELETE') return json(route, {});
      watchReads += 1;
      return json(
        route,
        {
          error: {
            code: 'NODE_OFFLINE',
            message: 'Node is offline.',
            details: 'Reconnect the Node.',
            requestId: 'conversation-offline-request'
          }
        },
        503
      );
    });

    await openConversationHistory(page, offlineConversation.id);
    await expect.poll(() => watchReads).toBe(1);
    const history = page.getByRole('region', { name: '对话历史列表' });
    const projectRow = history.getByRole('button', { name: `项目：${project.name}`, exact: true });
    await expect(projectRow).toBeVisible();
    await expect(projectRow).toHaveAttribute('aria-expanded', 'true');
    await projectRow.click();
    await expect(projectRow).toHaveAttribute('aria-expanded', 'false');
    await projectRow.click();
    await expect(projectRow).toHaveAttribute('aria-expanded', 'true');
    const conversationRow = history.getByRole('button', {
      name: offlineConversation.title,
      exact: true
    });
    await expect(conversationRow).toBeVisible();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('对话加载失败：承载 Node 当前离线。');
    const insets = await alert.evaluate((element) => {
      const pane = element.closest('main')!.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return [box.left - pane.left, pane.right - box.right];
    });
    expect(insets).toEqual([14, 14]);
    const retryButton = page.getByRole('button', { name: '加载失败，点击重试', exact: true });
    await expect(retryButton).toBeVisible();
    await expect(conversationRow).toBeVisible();
    await expect(projectRow).toBeVisible();
    expect(nodeCollectionReads).toEqual([]);
    await retryButton.click();
    await expect.poll(() => watchReads).toBe(2);
    await expect(conversationRow).toBeVisible();
  });
});
