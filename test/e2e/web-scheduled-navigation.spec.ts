import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';

// @test-covers packages/web-core/src/view/automation/AutomationsPanel.vue
// @test-covers packages/web-core/src/view/automation/AutomationCard.vue
// @test-covers packages/web-core/src/view/automation/AutomationRunHistory.vue
// @test-covers packages/web-core/src/view/automation/AutomationWebhookSettings.vue

test.use({ timezoneId: 'Asia/Shanghai' });

const onlineNode = { id: 'node-1', name: 'linux', connected: true, supported: true };
const offlineNode = { id: 'node-2', name: 'linux-offline', connected: false, supported: true };
const cardFixtures = (
  [
    ['Commit review', 'MyAgentRoam', 'Review the latest changes and record findings.', '09:30'],
    ['UAT session analysis', 'MyAgentRoam', 'Summarize findings from the UAT session.', '14:00'],
    ['Forge queue check', 'MyAgentRoam', 'Check the queue for items that need attention.', ''],
    ['Research briefing', 'lab', 'Prepare notes and follow up on open research questions.', ''],
    ['Lab coordination', 'lab', 'Coordinate active work and capture the next steps.', '10:00'],
    ['AI news watch', 'personal', 'Track new releases and product changes.', ''],
    ['Codex reset watch', 'personal', 'Watch for Codex reset signals.', '']
  ] as const
).map(([name, workspaceName, objectivePreview, time], index) => {
  const offline = index === 3;
  const node = offline ? offlineNode : onlineNode;
  return {
    nodeId: node.id,
    nodeName: node.name,
    workspaceId: `workspace-${workspaceName}`,
    workspaceName,
    id: `task-${index}`,
    name,
    targetKind: 'existing',
    sessionId: `session-${index}`,
    mine: true,
    ownerName: 'Alex',
    ...(offline
      ? {
          offline: true,
          enabled: true,
          nextRunAt: Date.parse('2026-11-26T10:15:42+08:00')
        }
      : {
          objectivePreview,
          sessionTitle: name,
          enabled: Boolean(time) || index === 6,
          nextRunAt: time ? Date.parse(`2026-11-26T${time}:00+08:00`) : null
        })
  };
});

for (const theme of ['daylight', 'dark']) {
  test(`Scheduled cards fit the panel and reveal the ready create action in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1400, height: 1020 });
    let release!: () => void;
    const initialRead = new Promise<void>((done) => (release = done));
    try {
      await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
      await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
      await page.route('**/api/oauth/providers', (route) => json(route, { providers: [] }));
      await page.route(/\/api\/automations(?:\?.*)?$/, async (route) => {
        await initialRead;
        await json(route, {
          items: cardFixtures,
          nodes: [onlineNode, offlineNode],
          workspaces: [cardFixtures[0]!, cardFixtures[4]!, cardFixtures[5]!, cardFixtures[3]!].map(
            ({ nodeId, nodeName, workspaceId, workspaceName }) => ({
              nodeId,
              nodeName,
              workspaceId,
              workspaceName
            })
          ),
          unavailableNodeIds: [offlineNode.id],
          page: 1,
          pageSize: 20,
          total: cardFixtures.length,
          hasMore: false
        });
      });
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      await page.getByRole('button', { name: '自动化', exact: true }).click();
      await expect(page.locator('html')).toHaveCSS(
        'color-scheme',
        theme === 'daylight' ? 'light' : 'dark'
      );
      const panel = page.getByRole('region', { name: '我的自动化', exact: true });
      await expect(panel.getByRole('progressbar')).toBeVisible();
      const create = panel.getByRole('button', { name: '新建自动化', includeHidden: true });
      await expect(create).toBeAttached();
      await expect(create).toBeHidden();
      const createSlot = await create.evaluate((button) => button.getBoundingClientRect().toJSON());
      release();
      await expect(create).toBeVisible();
      await expect(create).toBeEnabled();
      expect(await create.evaluate((button) => button.getBoundingClientRect().toJSON())).toEqual(
        createSlot
      );

      const grid = panel.getByRole('list', { name: '任务', exact: true });
      const cards = grid.getByRole('listitem');
      await expect(cards).toHaveCount(cardFixtures.length);
      await expect(cards.first().locator('time')).toHaveAttribute(
        'datetime',
        '2026-11-26T01:30:00.000Z'
      );
      await expect(cards.first().locator('time')).toHaveText('2026-11-26 09:30');
      const title = cards.first().getByRole('button', { name: cardFixtures[0]!.name, exact: true });
      const fontSize = (element: Element) => parseFloat(getComputedStyle(element).fontSize);
      const titleSize = await title.evaluate(fontSize);
      const clockSize = await cards.first().locator('time').evaluate(fontSize);
      expect(clockSize).toBeLessThanOrEqual(titleSize);
      await expect(cards.first().getByText('已启用')).toHaveAttribute('data-type', 'success');
      await expect(cards.nth(2).getByText('已暂停')).toHaveAttribute('data-type', 'info');
      await expect(cards.nth(2).locator('time')).toHaveCount(0);
      const offlineCard = cards.filter({
        has: page.getByRole('heading', { name: 'Research briefing', exact: true })
      });
      await expect(offlineCard.getByText('离线', { exact: true })).toHaveAttribute(
        'data-type',
        'warning'
      );
      await expect(offlineCard.locator('time')).toHaveText('2026-11-26 10:15');
      await expect(offlineCard.locator('time')).toHaveAttribute(
        'datetime',
        '2026-11-26T02:15:42.000Z'
      );
      await expect(grid.getByRole('button', { name: '执行记录' })).toHaveCount(0);
      await expect(offlineCard.getByRole('button', { name: 'Research briefing' })).toBeEnabled();

      async function expectColumns(columns: number): Promise<void> {
        // Read one layout snapshot at the list root; Firefox crashes on evaluateAll here.
        const measure = () =>
          grid.evaluate((list) => {
            const boxes = Array.from(list.children, (item) => item.getBoundingClientRect());
            return {
              columns: boxes.filter((box) => box.top === boxes[0]!.top).length,
              widths: boxes.map((box) => box.width)
            };
          });
        await expect.poll(async () => (await measure()).columns).toBe(columns);
        const { widths } = await measure();
        expect(widths).toHaveLength(cardFixtures.length);
        expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
        expect(await grid.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
          Math.ceil((await grid.boundingBox())!.width)
        );
      }

      await expectColumns(2);
      await page.screenshot({
        path: testInfo.outputPath('cards-desktop.png'),
        animations: 'disabled'
      });
      if (theme === 'dark') {
        await page.setViewportSize({ width: 2060, height: 960 });
        await expectColumns(3);
        expect((await grid.boundingBox())!.width).toBe(1560);
        await page.screenshot({
          path: testInfo.outputPath('cards-wide.png'),
          animations: 'disabled'
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await expectColumns(1);
        const first = cards.first();
        const heading = (await first.getByRole('heading').boundingBox())!;
        const time = (await first.locator('time').boundingBox())!;
        expect(time.y).toBeGreaterThan(heading.y + heading.height);
        await expect(first.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
        await expect(
          first.getByRole('button', { name: cardFixtures[0]!.name, exact: true })
        ).toHaveAttribute('aria-haspopup', 'dialog');
        await page.screenshot({
          path: testInfo.outputPath('cards-mobile.png'),
          animations: 'disabled'
        });
      }
    } finally {
      release();
    }
  });
}

for (const [width, theme, locale] of [
  [1400, 'daylight', 'zh-CN'],
  [390, 'dark', 'zh-CN'],
  [390, 'dark', 'en-US'],
  [320, 'dark', 'en-US']
] as const) {
  test(`Automation Webhook Secret controls fit ${width}px in ${theme} (${locale})`, async ({
    page,
    context,
    browserName
  }, testInfo) => {
    const card = { ...cardFixtures[0]!, nextRunAt: null, webhookEnabled: true };
    await page.setViewportSize({ width, height: 850 });
    if (browserName === 'chromium')
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(
      ([theme, locale]) => {
        localStorage.setItem('mar.theme', theme);
        localStorage.setItem('mar.locale.v2', locale);
      },
      [theme, locale] as const
    );
    await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
    await page.route(/\/api\/automations\?.*$/, (route) =>
      json(route, {
        items: [card],
        nodes: [{ ...onlineNode, webhookSupported: true, webhookContextSupported: true }],
        workspaces: [],
        unavailableNodeIds: [],
        page: 1,
        pageSize: 20,
        total: 1,
        hasMore: false
      })
    );
    const proposalName = 'a'.repeat(160);
    await page.route(`**/api/automations/${card.id}?**`, (route) =>
      json(route, {
        mine: true,
        proposals: [
          { id: 'proposal-1', baseRevision: 1, name: proposalName, objective: null, triggers: null }
        ],
        task: {
          ...card,
          objective: 'Saved objective',
          triggers: [],
          timezone: 'Asia/Shanghai',
          newSession: null,
          enabled: true,
          revision: 1,
          notifyOnTerminal: false,
          graceMinutes: 0
        }
      })
    );
    const item = {
      id: 'secret-1',
      name: 'Repository integration',
      createdAt: Date.parse('2026-12-11T00:00:00Z')
    };
    await page.route(`**/api/automations/${card.id}/webhook/secrets?**`, (route) =>
      json(route, route.request().method() === 'POST' ? item : { secrets: [] })
    );
    await page.route(
      `**/api/automations/${card.id}/webhook/secrets/${item.id}/reveal?**`,
      (route) => json(route, { secret: 'synthetic-webhook-secret-for-browser' })
    );
    await page.goto('/console');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await page.getByRole('button', { name: /^(进入控制台|Open console)$/u }).click();
    if (width < 768) await page.locator('.brand-menu-trigger').click();
    const automationEntry = page.getByRole(width < 768 ? 'menuitemradio' : 'button', {
      name: /^(自动化|Automations)$/u
    });
    if (width < 768) {
      await expect(automationEntry).toHaveAttribute('aria-checked', 'false');
      const check = automationEntry.locator('svg[data-mar-icon="check"]');
      await expect(check).toHaveCSS('visibility', 'hidden');
    }
    const actionIcon = automationEntry.locator('svg:not([data-mar-icon="check"])');
    await expect(actionIcon).toBeVisible();
    await expect(actionIcon).toHaveAttribute('data-mar-icon', 'automation');
    await automationEntry.click();
    await expect(page.getByText(/^(等待 Webhook|Waiting for Webhook)$/u)).toBeVisible();
    await page.getByRole('button', { name: card.name, exact: true }).click();
    const dialog = page.getByRole('dialog');
    const proposal = dialog.getByText(proposalName, { exact: true });
    await proposal.scrollIntoViewIfNeeded();
    await expect(proposal).toBeInViewport({ ratio: 1 });
    const body = dialog.locator('.mar-ui-dialog__body');
    expect(await body.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await dialog.getByRole('tab', { name: 'Webhook', exact: true }).click();
    await expect(
      dialog.getByText(
        /持有任[一意]有效|运行中的工具请求|Anyone with a valid Secret|Tool requests are approved automatically/u
      )
    ).toHaveCount(0);
    const attach = dialog.getByRole('switch', { name: /附加事件上下文|Attach event context/u });
    await expect(attach).not.toBeChecked();
    await attach.click();
    await expect(attach).toBeChecked();
    const info = dialog.getByRole('button', { name: /事件上下文示例|Event context example/u });
    await attach.press('Tab');
    await expect(info).toBeFocused();
    const tip = page.getByRole('tooltip').filter({ hasText: 'pull_request.synchronize' });
    await expect(tip).toBeVisible();
    await expect(tip).toContainText('myagentroam/mar');
    await page.screenshot({
      path: testInfo.outputPath('context-' + width + '-' + locale + '.png'),
      animations: 'disabled'
    });
    await page.keyboard.press('Escape');
    await expect(tip).toBeHidden();
    await expect(attach).toBeChecked();
    const createSecret = dialog.getByRole('button', { name: /^(新建 Secret|New Secret)$/u });
    const padding = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      return [style.paddingInlineStart, style.paddingInlineEnd];
    };
    const standardPadding = await createSecret.evaluate(padding);
    const copyButtons = [];
    for (const [label, channel] of [
      ['GitHub', 'github'],
      ['GitLab', 'gitlab']
    ] as const) {
      const button = dialog.getByRole('button', {
        name: new RegExp(`^(复制|Copy) ${label} URL$`, 'u')
      });
      const icon = button.locator('svg');
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute('data-mar-icon', channel);
      await expect(icon).toHaveAttribute('aria-hidden', 'true');
      expect(await button.evaluate(padding)).toEqual(standardPadding);
      expect((await button.boundingBox())!.height).toBeCloseTo(
        (await createSecret.boundingBox())!.height
      );
      copyButtons.push(button);
      if (browserName === 'chromium') {
        await button.click();
        await expect
          .poll(() => page.evaluate(() => navigator.clipboard.readText()))
          .toContain(`/webhooks/${card.id}/channel/${channel}`);
      }
    }
    if (width === 320) {
      const [github, gitlab] = await Promise.all(copyButtons.map((button) => button.boundingBox()));
      expect(gitlab!.y).toBeGreaterThanOrEqual(github!.y + github!.height);
      expect(gitlab!.x).toBeCloseTo(github!.x);
    }
    const secretName = dialog.getByRole('textbox', { name: /^(名称（可选）|Name \(optional\))$/u });
    await secretName.fill(item.name);
    const field = (await secretName.boundingBox())!;
    const action = (await createSecret.boundingBox())!;
    if (width >= 768) {
      expect(action.x).toBeGreaterThanOrEqual(field.x + field.width);
      expect(action.y).toBeLessThan(field.y + field.height);
    } else if (width === 320) {
      expect(action.y).toBeGreaterThanOrEqual(field.y + field.height);
    }
    await createSecret.click();
    const tableName = /^(Secret 列表|Secrets)$/u;
    const table = dialog.getByRole('table', { name: tableName });
    await expect(table.getByRole('columnheader')).toHaveText(
      locale === 'zh-CN'
        ? ['名称', 'Secret', '创建时间', '操作']
        : ['Name', 'Secret', 'Created', 'Actions']
    );
    await expect(table.getByText('••••••••')).toBeVisible();
    await table.getByRole('button', { name: /^(查看 Secret|Show Secret)$/u }).click();
    await expect(table.getByText('synthetic-webhook-secret-for-browser')).toBeVisible();
    await table.getByRole('button', { name: /^(隐藏 Secret|Hide Secret)$/u }).click();
    await expect(table.getByText('••••••••')).toBeVisible();
    if (width < 768) {
      const viewport = dialog.getByRole('region', { name: tableName });
      const revoke = table.getByRole('button', { name: /^(撤销|Revoke)$/u });
      const save = dialog.getByRole('button', { name: /^(保存|Save)$/u, exact: true });
      await viewport.focus();
      await viewport.press('ArrowRight');
      await expect
        .poll(() => viewport.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
      await viewport.evaluate((element) => (element.scrollLeft = element.scrollWidth));
      await expect(revoke).toBeInViewport();
      await expect(save).toBeInViewport();
      await viewport.evaluate((element) => (element.scrollLeft = 0));
    }
    expect(await dialog.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
      Math.ceil((await dialog.boundingBox())!.width)
    );
    await page.screenshot({
      path: testInfo.outputPath(`webhook-${theme}-${locale}.png`),
      animations: 'disabled'
    });
  });
}

test('Scheduled execution records open the matching details by row click or keyboard', async ({
  page
}) => {
  const { nodeId, nodeName, workspaceId, workspaceName, id: taskId, name } = cardFixtures[0]!;
  const items = ['latest', 'previous'].map((occurrenceId, index) => ({
    nodeId,
    nodeName,
    workspaceId,
    workspaceName,
    taskId,
    name,
    occurrenceId,
    dueAt: Date.parse('2026-11-26T09:30:00+08:00') - index * 3_600_000,
    state: 'SUCCEEDED',
    reason: null,
    startedAt: null,
    endedAt: null,
    run: null
  }));
  await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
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
  await page.route(/\/api\/automation-runs\?/, (route) =>
    json(route, {
      items,
      unavailableNodeIds: [],
      page: 1,
      pageSize: 20,
      total: items.length,
      hasMore: false
    })
  );
  for (const record of items) {
    await page.route(`**/api/automation-runs/${record.occurrenceId}?**`, (route) =>
      json(route, { ...record, snapshot: { objective: `Prompt for ${record.occurrenceId}` } })
    );
  }
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'schedule-occurrence-notification',
          kind: 'run',
          title: '定时结果已就绪',
          message: '查看定时执行记录。',
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 300_000,
          read: false,
          target: {
            nodeId,
            workspaceId,
            targetType: 'SCHEDULED_TASK',
            taskId,
            taskName: name,
            reference: { kind: 'occurrence', id: 'latest' }
          }
        }
      ]
    })
  );
  await page.route('**/api/notifications/*/read', (route) => json(route, {}));

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '自动化', exact: true }).click();
  await page
    .getByRole('navigation', { name: '自动化', exact: true })
    .getByRole('button', { name: '执行记录', exact: true })
    .click();

  const table = page.getByRole('table', { name: '执行记录列表' });
  const dialog = page.getByRole('dialog', { name: '执行记录详情' });
  const recordButtons = table.getByRole('button', { name, exact: true });
  await expect(table.getByRole('cell', { name: '2026-11-26 09:30:00', exact: true })).toBeVisible();
  await table.getByRole('cell', { name: '成功', exact: true }).first().click();
  await expect(dialog.getByText('Prompt for latest')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(recordButtons.first()).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(recordButtons.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('Prompt for previous')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width < 768) await selectMobileMode(page, '工作');
    else await page.getByRole('button', { name: '工作', exact: true }).click();
    await expect(page).not.toHaveURL(/\bview=automations\b/);
    await page.getByRole('button', { name: '会话与通知', exact: true }).click();
    const activity = page.locator('.workbench-activity-panel:visible');
    await activity.getByRole('tab', { name: '通知', exact: true }).click();
    await activity.getByRole('button', { name: /^定时结果已就绪/ }).click();
    await expect(page).toHaveURL(/\bview=automations\b/);
    await expect(dialog.getByText('Prompt for latest')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  }
});

test('Mobile scheduled task navigation switches pages before opening their menus', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, { items: [], nextCursor: null })
  );
  await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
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
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const brand = page.getByTestId('workbench-brand').getByRole('button');
  const work = '工作';
  const chat = '对话';
  const schedules = '自动化';
  const toggle = page.getByRole('button', { name: /^(展开|收起)侧栏$/u });
  const scheduleMenu = page.getByRole('navigation', { name: '自动化', exact: true });
  const schedulePage = page.getByRole('region', { name: '我的自动化', exact: true });
  const currentView = () => new URL(page.url()).searchParams.get('view');

  const history = page.locator('#conversation-pane-history');
  async function switchTo(destination: typeof work | typeof schedules): Promise<void> {
    await selectMobileMode(page, destination);
    await expect(brand).toHaveText(destination);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(history).toBeHidden();
    await expect(page.locator('.workspace-tree')).toBeHidden();
    await expect(scheduleMenu).toBeHidden();
    if (destination === schedules) await expect(schedulePage).toBeInViewport();
    else await expect(schedulePage).toBeHidden();
    await expect.poll(currentView).toBe(destination === schedules ? 'automations' : null);
  }

  await expect(brand).toHaveText(work);
  await switchTo(schedules);
  await switchTo(work);

  await switchTo(schedules);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(scheduleMenu.getByRole('button')).toHaveText(['我的自动化', '执行记录']);
  await page.goBack();
  await expect(scheduleMenu).toBeHidden();
  await expect(schedulePage).toBeInViewport();
  await expect.poll(currentView).toBe('automations');
  await schedulePage.getByRole('radio', { name: '全部可见', exact: true }).check();
  await expect(schedulePage.getByRole('radio', { name: '全部可见' })).toBeChecked();
  await page.reload();
  await expect(brand).toHaveText(schedules);
  await expect(schedulePage).toBeInViewport();
  await expect(schedulePage.getByRole('radio', { name: '仅我的' })).toBeChecked();
  await expect(scheduleMenu).toBeHidden();
  await selectMobileMode(page, schedules);
  await expect(scheduleMenu.getByRole('button')).toHaveText(['我的自动化', '执行记录']);
  await switchTo(work);
  await toggle.click();
  await page.locator('.work-directory-switch').getByRole('radio', { name: chat }).check();
  await expect(history).toBeVisible();
  await expect.poll(currentView).toBeNull();
  await history.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect.poll(currentView).toBe('conversations');
  await expect(history).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({
    path: test.info().outputPath('mobile-chat-header.png'),
    animations: 'disabled',
    clip: { x: 0, y: 0, width: 390, height: 215 }
  });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(history).toBeVisible();

  await switchTo(schedules); // Leaving Chat also dismisses its open history.
  await switchTo(work);
  const draft = page.getByRole('tab', { name: '新建对话', exact: true });
  await draft.click();
  await expect(draft).toHaveAttribute('aria-selected', 'true');
  await expect.poll(currentView).toBe('conversations');
  await expect(history).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await switchTo(schedules);
  await switchTo(work);
  await expect(draft).toBeVisible();
});
