import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture(['test/e2e/support/automation-controls.html']);
});
test.afterAll(async () => {
  await fixture?.close();
});

// @test-covers packages/web-core/src/view/automation/AutomationCard.vue
test('scheduled and paused cards align schedule details and owner text', async ({ page }, info) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.goto(`${fixture.url}automation-controls.html?theme=daylight`);
  const cards = page.locator('.cards');
  await expect(cards.getByText('Alex')).toHaveCount(2);
  await page.evaluate(() => document.fonts.ready);
  await cards.screenshot({ path: info.outputPath('cards.png') });
  const metrics = await cards.locator('.card-schedule').evaluateAll((rows) =>
    rows.map((row) => {
      const top = (selector: string) => row.querySelector(selector)!.getBoundingClientRect().top;
      const baselines = Array.from(row.querySelectorAll('.card-meta > *'), (cell) => {
        // An empty inline block's bottom edge sits on its line's text baseline.
        const marker = document.createElement('span');
        marker.style.display = 'inline-block';
        cell.append(marker);
        const baseline = marker.getBoundingClientRect().bottom;
        marker.remove();
        return baseline;
      });
      return { state: top('.state-tag'), owner: top('.card-meta'), baselines };
    })
  );
  expect(metrics[1]!.owner).toBe(metrics[0]!.owner);
  expect(metrics[1]!.state).toBe(metrics[0]!.state);
  for (const { baselines } of metrics) expect(baselines[0]).toBe(baselines[1]);
});

// @test-covers packages/web-core/src/view/automation/AutomationEditor.vue
test('a new automation can retry the first session page and cancel an empty search', async ({
  page
}) => {
  let reads = 0;
  await page.route('**/api/agent-sessions?**', (route) => {
    if (++reads === 1) return route.fulfill({ status: 503 });
    const query = new URL(route.request().url()).searchParams.get('query');
    return route.fulfill({
      json: {
        sessions: query ? [] : [{ id: 'qa', runnerTitle: 'Release checks' }],
        nextCursor: null
      }
    });
  });
  await page.goto(`${fixture.url}automation-controls.html?locale=en-US&theme=daylight`);
  await page.getByRole('button', { name: 'New automation' }).click();
  const dialog = page.getByRole('dialog');
  for (const [field, option] of [
    ['Execution node', 'linux'],
    ['Workspace', 'MyAgentRoam'],
    ['Run target', 'Existing session']
  ] as const) {
    await dialog.getByRole('combobox', { name: field }).click();
    await page.getByRole('option', { name: option }).click();
  }
  const session = dialog.getByRole('combobox', { name: 'Session', exact: true });
  await session.click();
  await expect(page.getByRole('option', { name: 'Failed to load. Retry' })).toBeInViewport();
  await session.press('ArrowDown');
  await session.press('Enter');
  await page.getByRole('option', { name: 'Release checks' }).click();
  await session.fill('no match');
  await expect(page.getByRole('listbox')).toHaveText('No data');
  await session.press('Escape');
  await expect(session).toHaveAttribute('placeholder', 'Release checks');
  await expect(session).toBeFocused();
  await expect(page.getByRole('listbox')).toBeHidden();
});

for (const width of [1280, 390]) {
  test.describe(`Automation session selector at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width === 390 });
    test('searches beyond the current page and loads more inside the menu', async ({
      page
    }, info) => {
      const requests: URLSearchParams[] = [];
      let failAppend = true;
      const initial = Array.from({ length: 50 }, (_, i) => ({
        id: `id-${i}`,
        runnerTitle: `检查 ${i}`
      }));
      await page.route('**/api/agent-sessions?**', (route) => {
        const params = new URL(route.request().url()).searchParams;
        requests.push(params);
        const query = params.get('query');
        const more = params.has('cursor');
        if (more && failAppend) {
          failAppend = false;
          return route.fulfill({ status: 503, body: 'Unavailable' });
        }
        return route.fulfill({
          json: {
            sessions: query
              ? [{ id: 'release', externalSessionId: 'native', customTitle: '发布核对' }]
              : more
                ? [{ id: 'other', runnerTitle: '其他任务' }]
                : initial,
            nextCursor: query || more ? null : 'second'
          }
        });
      });
      await page.goto(`${fixture.url}automation-controls.html`);
      await page.getByRole('button', { name: '每日检查', exact: true }).click();
      const field = page.getByRole('combobox', { name: '运行会话' });
      await expect(field).toHaveAttribute('placeholder', '每日检查');
      await expect(page.getByRole('button', { name: '加载更多会话' })).toHaveCount(0);
      if (width === 1280) {
        const target = page.getByRole('combobox', { name: '运行目标' });
        await expect
          .poll(async () => (await field.boundingBox())?.y)
          .toBe((await target.boundingBox())?.y);
      }
      const open = () => (width === 390 ? field.tap() : field.click());
      await open();
      const menu = page.getByRole('listbox');
      await expect(menu.getByRole('option')).toHaveCount(51);
      await field.press('Escape');
      await expect(menu).toBeHidden();
      await page.locator('.mar-ui-dialog').screenshot({ path: info.outputPath('editor.png') });
      await open();
      await menu.locator('.mar-ui-popup__content').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const retry = menu.getByRole('option', { name: '加载失败，点击重试' });
      await expect(retry).toBeVisible();
      await expect(menu.getByRole('option', { name: '检查 49' })).toBeVisible();
      if (width === 390) await retry.tap();
      else {
        await field.press('ArrowUp');
        await expect(field).toHaveAttribute(
          'aria-activedescendant',
          (await retry.getAttribute('id'))!
        );
        await field.press('Enter');
      }
      const appended = menu.getByRole('option', { name: '其他任务' });
      await expect(appended).toBeInViewport();
      await expect(field).toBeFocused();
      if (width === 1280) {
        await field.press('ArrowDown');
        await expect(field).toHaveAttribute(
          'aria-activedescendant',
          (await appended.getAttribute('id'))!
        );
      }
      expect(requests.map((p) => p.get('cursor'))).toEqual([null, 'second', 'second']);
      await expect(field).toHaveAttribute('placeholder', '每日检查');
      await field.fill('发布');
      await expect(menu.getByRole('option')).toHaveText(['发布核对']);
      await page.screenshot({ path: info.outputPath('search.png') });
      expect(requests.at(-1)?.get('query')).toBe('发布');
      expect(requests.at(-1)?.has('cursor')).toBe(false);
      await field.press('ArrowDown');
      await field.press('Enter');
      await expect(field).toHaveAttribute('placeholder', '发布核对');
      await open();
      await expect(menu.getByRole('option', { selected: true })).toHaveText('发布核对');
    });
  });
}

test('shows both bound titles from one workspace request without delaying the cards', async ({
  page
}) => {
  const reads: string[] = [];
  await page.route('**/api/agent-sessions/**', async (route) => {
    reads.push(route.request().url());
    expect(route.request().postDataJSON()).toEqual({
      nodeId: 'node',
      workspaceId: 'work',
      sessionIds: ['bound', 'other']
    });
    await expect(page.getByRole('button', { name: 'Second review', exact: true })).toBeVisible();
    await route.fulfill({
      json: {
        titles: [
          { id: 'other', title: 'Two' },
          { id: 'bound', title: 'One' }
        ]
      }
    });
  });
  await page.goto(`${fixture.url}automation-controls.html?mixed&batch`);
  await expect(page.getByRole('button', { name: 'One：打开会话' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Two：打开会话' })).toBeVisible();
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatch(/agent-sessions\/titles$/u);
});

for (const theme of ['dark', 'daylight']) {
  test(`mixed automation cards show session titles and neutral sources in ${theme}`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width: 1230, height: 710 });
    await page.route('**/api/agent-sessions/bound?**', (route) =>
      route.fulfill({
        json: {
          session: {
            workspaceId: 'work',
            externalSessionId: 'bound',
            runnerTitle: 'Release checks'
          }
        }
      })
    );
    await page.goto(`${fixture.url}automation-controls.html?mixed&theme=${theme}`);
    const cards = page.locator('.cards');
    await expect(cards.getByRole('button', { name: 'Release checks：打开会话' })).toBeVisible();
    await expect(cards.getByRole('button', { name: '执行记录' })).toHaveCount(0);
    const colors = await cards
      .locator('.card-source svg')
      .evaluateAll((icons) => icons.map((icon) => getComputedStyle(icon).color));
    expect(colors).toHaveLength(4);
    expect(new Set(colors).size).toBe(1);
    await page.evaluate(() => document.fonts.ready);
    await page
      .locator('.schedule-panel')
      .screenshot({ path: info.outputPath(`automation-${theme}.png`) });
  });
}

test('automation search leads one wrapping row with consistent filter labels', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${fixture.url}automation-controls.html?mixed&mine`);
  const filters = page.getByRole('search');
  const labels = ['任务名称：', '来源：', '任务范围：'].map((text) =>
    filters.getByText(text, { exact: true })
  );
  await expect(labels[2]!).toBeVisible();
  const size = await labels[0]!.evaluate((el) => getComputedStyle(el).fontSize);
  const input = filters.getByRole('textbox');
  const box = (await input.boundingBox())!;
  let right = box.x + box.width;
  for (const label of labels.slice(1)) {
    await expect(label).toHaveCSS('font-size', size);
    const rect = (await label.boundingBox())!;
    expect(rect.x).toBeGreaterThan(right);
    expect(rect.y + rect.height / 2).toBeCloseTo(box.y + box.height / 2, 0);
    right = rect.x + rect.width;
  }
  await filters.getByRole('radio', { name: '工作', exact: true }).check();
  const controls = filters.locator('.mar-ui-input, [role=radiogroup], .mar-ui-select__field');
  await expect(controls).toHaveCount(4);
  for (const width of [1280, 360, 320]) {
    await page.setViewportSize({ width, height: 720 });
    const heights = await controls.evaluateAll((items) =>
      items.map((el) => el.getBoundingClientRect().height)
    );
    expect(new Set(heights).size).toBe(1);
    await expect(filters.getByText('工作区：', { exact: true })).toHaveCSS('font-size', size);
    expect(await filters.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await filters.screenshot({ path: info.outputPath(`filters-${width}.png`) });
  }
});

for (const section of ['mine', 'history']) {
  test(`filters ${section} by source and clears the previous workspace`, async ({ page }) => {
    await page.goto(`${fixture.url}automation-controls.html?mixed&locale=en-US&${section}`);
    const source = page.getByRole('radiogroup', { name: 'Source' });
    const scope = page.getByText('Task scope:', { exact: true });
    if (section === 'mine') await expect(scope).toBeVisible();
    const chat = page.getByText('Morning briefing', { exact: true });
    const work = page.getByText('Daily review', { exact: true });
    await expect(chat).toBeVisible();
    await expect(work).toBeVisible();
    const filters = await page.getByText('Source:', { exact: true }).first().boundingBox();
    const refresh = await page.getByRole('button', { name: 'Refresh', exact: true }).boundingBox();
    expect(refresh!.y).toBeGreaterThanOrEqual(filters!.y + filters!.height);
    const first =
      section === 'mine'
        ? await page.getByText('Task name:', { exact: true }).boundingBox()
        : filters;
    expect(refresh!.x).toBeCloseTo(first!.x, 0);
    if (section === 'mine') {
      const create = await page.getByRole('button', { name: 'New automation' }).boundingBox();
      expect(create!.y).toBeCloseTo(refresh!.y, 0);
      expect(create!.x).toBeGreaterThan(refresh!.x + refresh!.width);
    }
    await source.getByRole('radio', { name: 'Work', exact: true }).check();
    await expect(chat).toHaveCount(0);
    await page.getByRole('combobox', { name: 'Workspace' }).click();
    await page.getByRole('option', { name: 'MyAgentRoam · linux' }).click();
    await expect(page.getByText('Docs audit', { exact: true })).toHaveCount(0);
    await source.getByRole('radio', { name: 'Chat', exact: true }).check();
    await expect(chat).toBeVisible();
    await expect(work).toHaveCount(0);
    await expect(scope).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Workspace' })).toHaveCount(0);
    await source.getByRole('radio', { name: 'All', exact: true }).check();
    await expect(work).toBeVisible();
    await expect(chat).toBeVisible();
  });
}

test('new chat automations only send task notifications when opted in', async ({ page }) => {
  await page.goto(`${fixture.url}automation-controls.html?chat&locale=en-US`);
  await page.getByRole('button', { name: 'New automation' }).click();
  const notifications = page
    .getByRole('dialog')
    .getByRole('switch', { name: 'Task notifications' });
  await expect(notifications).not.toBeChecked();
  await notifications.click();
  await expect(notifications).toBeChecked();
});

test('hosted automations keep the conversation fixed while configuring Webhook without Workspace access', async ({
  page
}) => {
  await page.goto(`${fixture.url}automation-controls.html?chat&locale=en-US`);
  await expect(page.getByText('Current chat: Daily chat')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New automation' })).toBeEnabled();
  await page.getByRole('button', { name: '每日检查', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/Uses the current chat model/)).toBeVisible();
  await expect(dialog.getByRole('switch', { name: 'Task notifications' })).toBeChecked();
  await expect(dialog.getByRole('combobox', { name: 'Workspace' })).toHaveCount(0);
  await dialog.getByRole('tab', { name: 'Webhook' }).click();
  await expect(dialog.getByText('Copy GitHub URL')).toBeVisible();
  await dialog.getByRole('switch', { name: 'Enable Webhook' }).click();
  const example = dialog.getByRole('button', { name: 'Event context example' });
  const hint = page.getByRole('tooltip').filter({ hasText: 'pull_request.synchronize' });
  await example.hover();
  await expect(hint).toBeVisible();
  await example.click();
  await expect(hint).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(hint).toBeHidden();
  await expect(dialog.getByRole('switch', { name: 'Attach event context' })).not.toBeChecked();
  await dialog.getByRole('switch', { name: 'Attach event context' }).click();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, 'saved')))
    .toMatchObject({
      workspaceId: '@conversation:7',
      patch: {
        target: { kind: 'existing', sessionId: 'bound' },
        notifyOnTerminal: true,
        webhookEnabled: true,
        webhookContextEnabled: true
      }
    });
});

// @test-covers packages/web-core/src/view/automation/AutomationsPanel.vue
for (const width of [1024, 390])
  test(`automation feedback retains cards at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 710 : 490 });
    let fail = true;
    await page.route('**/api/automations?*', (route) =>
      route.fulfill({ status: fail ? 503 : 200, json: {} })
    );
    await page.goto(
      `${fixture.url}automation-controls.html?feedback&theme=${width === 390 ? 'dark' : 'daylight'}`
    );
    await expect(page.locator('.schedule-panel')).toContainText('加载失败');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath('first.png') });
    fail = false;
    await page.getByRole('button', { name: '重试' }).click();
    await expect(page.locator('.cards')).toContainText('每日检查');
    fail = true;
    await page.getByRole('button', { name: '刷新' }).click();
    await expect(page.locator('.mar-message--error')).toHaveText(['刷新失败']);
    await expect(page.locator('.cards')).toContainText('每日检查');
    await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0);
    await expect(page.locator('.mar-message--error')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('refresh.png') });
  });
test('automation feedback confirms save before reconciliation', async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 490 });
  const pending = Promise.withResolvers<void>();
  let reads = 0;
  await page.route('**/api/automations?*', async (route) => {
    if (++reads === 1) return route.fulfill({ json: {} });
    await pending.promise;
    await route.fulfill({ status: 503, json: {} });
  });
  await page.goto(`${fixture.url}automation-controls.html?feedback&chat&theme=daylight`);
  await page.getByRole('button', { name: '每日检查', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  try {
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => reads).toBe(2);
    await expect(page.locator('.mar-message--success')).toHaveText(['已保存自动化任务']);
    await expect(page.locator('.cards')).toBeVisible();
    await expect(page.locator('.mar-message--success')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('saved.png') });
  } finally {
    pending.resolve();
  }
  await expect(page.locator('.cards')).toHaveAttribute('aria-busy', 'false');
  await expect(
    page.locator('.mar-message--error,.mar-message--warning,.management-read-failure')
  ).toHaveCount(0);
});
