import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { json, mockConsoleApi } from './support/web-console-api.js';
import { startViteFixture } from './support/vite-fixture.js';

const consoleRoot = resolve(import.meta.dirname, '../../mar-web-console');
const webRequire = createRequire(resolve(consoleRoot, 'package.json'));
// All reads belong to the route fixtures, not the Console's offline worker.
test.use({ serviceWorkers: 'block' });
let consoleUrl: string;
let closeConsole: () => Promise<void>;

test.beforeAll(async () => {
  const { createServer } = await import(webRequire.resolve('vite'));
  const fixture = await startViteFixture((cacheDir) =>
    createServer({
      root: consoleRoot,
      cacheDir,
      plugins: [
        {
          name: 'isolated-console-fixture',
          configResolved(config: import('vite').ResolvedConfig) {
            config.server.proxy = {};
          }
        }
      ],
      server: { host: '127.0.0.1', port: 0, watch: null },
      logLevel: 'error'
    })
  );
  closeConsole = fixture.close;
  consoleUrl = fixture.url;
});

test.afterAll(async () => closeConsole?.());

async function setup(
  page: Page,
  width: number,
  enterprise = false,
  preferences?: { locale: string; theme: string }
): Promise<void> {
  await page.setViewportSize({ width, height: 860 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem('mar.locale.v2', locale);
      localStorage.setItem('mar.theme', theme);
    },
    preferences ?? { locale: 'en-US', theme: width < 768 ? 'daylight' : 'dark' }
  );
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      username: 'admin',
      mustChangePassword: false,
      isAdmin: true,
      ...(enterprise
        ? {
            edition: 'ENTERPRISE',
            licenseState: 'ENTERPRISE_VALID',
            role: 'ADMIN',
            managementWritable: true
          }
        : {})
    })
  );
}

async function capture(page: Page, info: TestInfo, state: string): Promise<void> {
  await page.mouse.move(0, 0);
  if ((page.viewportSize()?.width ?? 768) < 768)
    await expect(page.locator('.workspace-tree .settings-nav')).toBeHidden();
  await page.screenshot({ path: info.outputPath(`${state}.png`), animations: 'disabled' });
}

test('Leaving account settings ignores a late OAuth read failure', async ({ page }) => {
  await setup(page, 1280, true);
  const pending = Promise.withResolvers<void>();
  let reads = 0;
  await page.route('**/api/oauth-bindings', async (route) => {
    if (++reads > 1)
      return json(route, {
        bindings: [{ providerKey: 'fresh', name: 'Current provider', bound: false }]
      });
    await pending.promise;
    return json(
      route,
      { error: { code: 'TEMPORARY_FAILURE', message: 'OAuth unavailable.' } },
      503
    );
  });
  await page.route('**/api/quick-prompts', (route) => json(route, { prompts: [] }));
  const firstRead = page.waitForRequest('**/api/oauth-bindings');
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await firstRead;
  await expect(page.locator('.oauth-bindings').getByRole('progressbar')).toBeVisible();
  await page.getByRole('button', { name: 'Quick Prompts', exact: true }).click();
  await expect(page.locator('.quick-prompts')).toBeVisible();
  const response = page.waitForResponse('**/api/oauth-bindings');
  pending.resolve();
  await (await response).finished();
  await expect(page.locator('.quick-prompts')).toContainText('No quick prompts yet.');
  await page.getByRole('button', { name: 'Account Security', exact: true }).click();
  await expect(page.locator('.oauth-bindings').getByText('Current provider')).toBeVisible();
  await expect(page.locator('.mar-message--error')).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`Sign-in sessions isolate read, refresh and sign-out feedback at ${width}px`, async ({
    page
  }, info) => {
    await setup(page, width);
    let held = Promise.withResolvers<void>();
    let failed = true;
    let devices = [
      {
        id: 'other',
        userAgent: 'Fixture browser',
        ipAddress: '127.0.0.1',
        createdAt: 1,
        expiresAt: 2,
        current: false
      }
    ];
    await page.route('**/api/auth/sessions', async (route) => {
      await held.promise;
      return failed
        ? json(
            route,
            { error: { code: 'TEMPORARY_FAILURE', message: 'Devices unavailable.' } },
            503
          )
        : json(route, { sessions: devices });
    });
    const removal = Promise.withResolvers<void>();
    const afterRemoval = Promise.withResolvers<void>();
    await page.route('**/api/auth/sessions/other', async (route) => {
      await removal.promise;
      devices = [];
      held = afterRemoval;
      return json(route, {});
    });
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    await page.locator('.admin-sessions').waitFor({ state: 'visible' });
    const area = page.locator('.admin-sessions');
    const refresh = area.getByRole('button', { name: 'Refresh sign-in sessions' });
    await expect(area.getByRole('progressbar')).toBeVisible();
    await expect(area.getByText('No active sign-in sessions.')).toHaveCount(0);
    await capture(page, info, 'account-loading');
    held.resolve();
    const retry = area.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
    await capture(page, info, 'account-failed');
    failed = false;
    held = Promise.withResolvers<void>();
    await retry.click();
    await expect(area.locator('.management-read-failure button')).toHaveAttribute(
      'aria-busy',
      'true'
    );
    await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
    await expect(area.getByRole('progressbar')).toHaveCount(0);
    await capture(page, info, 'account-refreshing');
    held.resolve();
    const signOut = area.getByRole('button', { name: 'Sign out', exact: true });
    await signOut.click();
    const confirm = page.getByRole('dialog');
    await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(signOut).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('.account-actions button[aria-busy="true"]')).toHaveCount(0);
    await capture(page, info, 'account-signing-out');
    removal.resolve();
    await expect(signOut).toHaveCount(0);
    await expect(page.locator('.mar-message--success')).toHaveText(['Session signed out']);
    await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
    await capture(page, info, 'account-rereading');
    afterRemoval.resolve();
    await expect(area.getByText('No active sign-in sessions.')).toBeVisible();
    await expect(page.locator('.mar-message--error')).toBeHidden({ timeout: 10_000 });
    await capture(page, info, 'account-empty');
  });

  test(`Activity Center shows empty only after a successful snapshot at ${width}px`, async ({
    page
  }, info) => {
    await setup(page, width);
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    let failed = true;
    await page.route('**/api/notifications', async (route) => {
      if (failed) {
        await first.promise;
        return json(
          route,
          { error: { code: 'TEMPORARY_FAILURE', message: 'Snapshot unavailable.' } },
          503
        );
      }
      await retry.promise;
      return json(route, { notifications: [], recentRuns: [] });
    });
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    await page.locator('.activity-center-trigger').filter({ visible: true }).click();
    const panel = page.locator('.workbench-activity-panel');
    await expect(panel.getByRole('progressbar')).toBeVisible();
    await capture(page, info, 'activity-loading');
    first.resolve();
    const button = panel.getByRole('button', { name: 'Failed to load. Retry' });
    await expect(button).toBeVisible();
    await expect(panel.getByText('No recent runs')).toHaveCount(0);
    await capture(page, info, 'activity-failed');
    failed = false;
    await button.focus();
    await button.click();
    const busyRetry = panel.getByRole('button', { name: /^Loading…?$/ });
    await expect(busyRetry).toBeFocused();
    await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
    await expect(busyRetry.locator('.mar-read-loading-indicator')).toBeVisible();
    await capture(page, info, 'activity-retrying');
    retry.resolve();
    await expect(panel.getByText('No recent runs')).toBeVisible();
    await capture(page, info, 'activity-empty');
    await panel.getByRole('tab', { name: 'Notifications' }).click();
    await expect(panel.getByText('No notifications')).toBeVisible();
    await capture(page, info, 'notifications-empty');
  });

  test(`Notification snapshot feedback stays visible with pending uploads at ${width}px`, async ({
    page
  }) => {
    await setup(page, width);
    await page.addInitScript(() => {
      sessionStorage.setItem(
        'mar.account.v1.1.mar.workspace-upload-tasks',
        JSON.stringify([
          {
            id: 'pending-upload',
            nodeId: 'node',
            workspaceId: 'workspace',
            directory: '.',
            name: 'pending-upload.txt',
            size: 10,
            receivedBytes: 2,
            overwrite: false
          }
        ])
      );
    });
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    let failRead = true;
    await page.route('**/api/notifications', async (route) => {
      if (failRead) {
        await first.promise;
        return json(
          route,
          { error: { code: 'TEMPORARY_FAILURE', message: 'Snapshot unavailable.' } },
          503
        );
      }
      await retry.promise;
      return json(route, { notifications: [], recentRuns: [] });
    });
    try {
      await page.goto(`${consoleUrl}console?view=settings&settings=account`);
      await page.locator('.activity-center-trigger').filter({ visible: true }).click();
      const panel = page.locator('.workbench-activity-panel');
      await panel.getByRole('tab', { name: 'Notifications' }).click();
      const upload = panel.getByText('pending-upload.txt', { exact: true });
      const spinner = panel.getByRole('progressbar', { name: /^Loading…?$/ });
      const empty = panel.getByText('No notifications');
      await expect(upload).toBeVisible();
      await expect(spinner).toBeVisible();
      await expect(empty).toHaveCount(0);
      first.resolve();
      const button = panel.getByRole('button', { name: 'Failed to load. Retry' });
      await expect(button).toBeVisible();
      await expect(upload).toBeVisible();
      failRead = false;
      await button.focus();
      await button.click();
      const busyRetry = panel.getByRole('button', { name: /^Loading…?$/ });
      await expect(busyRetry).toBeFocused();
      await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
      await expect(busyRetry.locator('.mar-read-loading-indicator')).toBeVisible();
      await expect(spinner).toHaveCount(0);
      await expect(upload).toBeVisible();
      retry.resolve();
      await expect(busyRetry).toHaveCount(0);
      await expect(upload).toBeVisible();
      await expect(empty).toHaveCount(0);
    } finally {
      first.resolve();
      retry.resolve();
    }
  });

  test(`OAuth table owns read feedback with and without rows at ${width}px`, async ({
    page
  }, info) => {
    await setup(page, width, true);
    const first = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const populatedRefresh = Promise.withResolvers<void>();
    const provider = { providerKey: 'fixture', name: 'Fixture OAuth', bound: true };
    let reads = 0;
    await page.route('**/api/oauth-bindings', async (route) => {
      if (++reads === 1) {
        await first.promise;
        return json(
          route,
          { error: { code: 'TEMPORARY_FAILURE', message: 'OAuth bindings unavailable.' } },
          503
        );
      }
      if (reads === 2) {
        await refresh.promise;
        return json(route, { bindings: [] });
      }
      if (reads === 4) await populatedRefresh.promise;
      return json(route, { bindings: [provider] });
    });
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    const table = page.locator('.oauth-bindings');
    const button = table.getByRole('button', { name: 'Refresh', exact: true });
    const noData = table.getByText('No data', { exact: true });
    await expect(table.getByRole('progressbar')).toBeVisible();
    await expect(noData).toHaveCount(0);
    await expect(table.locator('.mar-ui-loading')).toHaveCount(0);
    await capture(page, info, 'oauth-loading');
    first.resolve();
    const notice = page.locator('.mar-message--error');
    await expect(notice).toHaveCount(0);
    await expect(noData).toHaveCount(0);
    const retry = table.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await capture(page, info, 'oauth-failed');
    await retry.click();
    await expect(button).toBeDisabled();
    await expect(button.locator('[data-mar-icon="refresh"]')).toBeVisible();
    await expect(table.locator('.mar-ui-table').getByRole('progressbar')).toBeVisible();
    await expect(noData).toHaveCount(0);
    await capture(page, info, 'oauth-refreshing');
    refresh.resolve();
    await expect(button).toBeEnabled();
    await expect(noData).toBeVisible();
    await expect(notice).toHaveCount(0);
    await capture(page, info, 'oauth-empty');

    await button.click();
    const row = table.getByRole('row').filter({ hasText: provider.name });
    await expect(row).toBeVisible();
    await button.click();
    await expect(table.locator('.mar-ui-table').getByRole('progressbar')).toBeVisible();
    await expect(row).toBeVisible();
    await expect(button.locator('[data-mar-icon="refresh"]')).toBeVisible();
    await capture(page, info, 'oauth-refreshing-with-rows');
    populatedRefresh.resolve();
    await expect(button).toBeEnabled();
    await expect(table.getByRole('progressbar')).toHaveCount(0);
  });

  test(`Usage opens with page progress and retries on the refresh button at ${width}px`, async ({
    page
  }, info) => {
    await setup(page, width);
    const first = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    let overviews = 0;
    const totals = {
      requests: '0',
      inputTokens: '0',
      cacheReadTokens: '0',
      cacheWriteTokens: '0',
      outputTokens: '0',
      reasoningTokens: '0',
      totalTokens: '0',
      unreportedRequests: '0'
    };
    await page.route('**/api/me/usage/**', async (route) => {
      if (!new URL(route.request().url()).pathname.endsWith('/overview'))
        return json(route, { records: [], total: '0', page: 1, nextCursor: null });
      if (++overviews === 1) {
        await first.promise;
        return json(
          route,
          { error: { code: 'TEMPORARY_FAILURE', message: 'Usage temporarily unavailable.' } },
          503
        );
      }
      await refresh.promise;
      return json(route, {
        asOf: Date.now(),
        availableFrom: null,
        firstRecordedAt: null,
        lastReceivedAt: null,
        last24Hours: totals,
        last7Days: totals,
        selected: totals,
        coverage: 'observed-only',
        buckets: [],
        runners: [],
        models: []
      });
    });
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    if (width < 768) await selectMobileMode(page, 'Settings');
    await page.getByRole('button', { name: 'Usage statistics', exact: true }).click();
    const panel = page.getByTestId('usage-statistics');
    const button = panel.getByRole('button', { name: 'Refresh', exact: true });
    const records = panel.locator('.records');
    const loading = records.getByRole('progressbar');
    await expect(panel.locator('.mar-page-loading-state')).toBeVisible();
    await expect(loading).toHaveCount(0);
    await capture(page, info, 'usage-loading');
    first.resolve();
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
    await expect(records.getByText('No data', { exact: true })).not.toBeVisible();
    await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible();
    await capture(page, info, 'usage-failed');
    await button.click();
    await expect(button).toBeDisabled();
    await expect(button.locator('[data-mar-icon="loading-action"]')).toBeVisible();
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await expect(loading).toHaveCount(0);
    await expect(records.getByText('No data', { exact: true })).toHaveCount(0);
    await expect(panel.locator('.mar-ui-loading')).toHaveCount(0);
    await capture(page, info, 'usage-refreshing');
    refresh.resolve();
    await expect(panel.getByText('No recorded requests in this range.').first()).toBeVisible();
    await panel.locator('.records').scrollIntoViewIfNeeded();
    await expect(panel.locator('.records').getByText('No data', { exact: true })).toBeVisible();
    const alignment = await panel
      .locator('.records .mar-ui-table__viewport')
      .evaluate((viewport) => {
        const empty = viewport.querySelector('.mar-ui-table__empty-content')!;
        const offset = () => {
          const outer = viewport.getBoundingClientRect();
          const inner = empty.getBoundingClientRect();
          return Math.abs(outer.left + viewport.clientWidth / 2 - (inner.left + inner.width / 2));
        };
        const initial = offset();
        viewport.scrollLeft = viewport.scrollWidth;
        const scrolled = offset();
        viewport.scrollLeft = 0;
        return [initial, scrolled];
      });
    for (const offset of alignment) expect(offset).toBeLessThan(2);
    await capture(page, info, 'usage-empty');
  });

  for (const target of [
    {
      section: 'quick-prompts',
      label: 'Quick Prompts',
      api: 'quick-prompts',
      selector: '.quick-prompts',
      result: { prompts: [] },
      success: 'No quick prompts yet.'
    },
    {
      section: 'personal-instructions',
      label: 'Personal Instructions',
      api: 'personal-instructions',
      selector: '.personal-instructions',
      result: {
        instructions: {
          common: 'Keep responses concise.',
          codex: '',
          claudeCode: '',
          openCode: '',
          marAgent: ''
        }
      },
      success: 'Keep responses concise.'
    },
    {
      section: 'git',
      label: 'Git configuration',
      api: 'personal-git',
      selector: '.personal-git-settings',
      result: { configuration: { credentials: [] } },
      success: 'Add credential'
    }
  ]) {
    test(`${target.section} shows one in-place retry instead of a second page load at ${width}px`, async ({
      page
    }, info) => {
      await setup(page, width);
      const first = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<void>();
      let reads = 0;
      await page.route(`**/api/${target.api}`, async (route) => {
        if (++reads === 1) {
          await first.promise;
          return json(
            route,
            { error: { code: 'TEMPORARY_FAILURE', message: 'Fixture read failed.' } },
            503
          );
        }
        await retry.promise;
        return json(route, target.result);
      });
      await page.goto(`${consoleUrl}console?view=settings&settings=account`);
      if (width < 768) await selectMobileMode(page, 'Settings');
      await page.getByRole('button', { name: target.label, exact: true }).click();
      const panel = page.locator(target.selector);
      await expect(panel.locator('.mar-ui-loading')).toBeVisible();
      if (target.section === 'personal-instructions') {
        const mask = (await panel.locator('.mar-ui-loading').boundingBox())!;
        const surface = (await panel.boundingBox())!;
        expect(mask.x).toBeCloseTo(surface.x, 0);
        expect(mask.width).toBeCloseTo(surface.width, 0);
      }
      await capture(page, info, `${target.section}-initial-loading`);
      first.resolve();
      const button = panel.getByRole('button', { name: 'Retry', exact: true });
      await expect(button).toBeVisible();
      if (target.section !== 'personal-instructions') {
        const statusText = panel.getByRole('status').filter({ visible: true });
        await expect(button).toHaveCSS(
          'font-size',
          await statusText.evaluate((element) => getComputedStyle(element).fontSize)
        );
        await expect(button).toHaveCSS('border-top-width', '0px');
      }
      await expect(page.locator('.mar-message--error')).toHaveCount(0);
      await capture(page, info, `${target.section}-failed`);
      await button.focus();
      await button.click();
      const pending = panel.getByRole('button', { name: /^Loading…?$/u });
      await expect(pending).toBeFocused();
      await expect(pending).toHaveAttribute('aria-busy', 'true');
      await expect(pending.locator('.mar-read-loading-indicator')).toBeVisible();
      await pending.press('Enter');
      expect(reads).toBe(2);
      await expect(panel.locator('.mar-ui-loading')).toHaveCount(0);
      await capture(page, info, `${target.section}-retrying`);
      retry.resolve();
      await expect(pending).toHaveCount(0);
      if (target.section === 'personal-instructions') {
        await expect(panel.locator('textarea')).toHaveValue(target.success);
        await capture(page, info, `${target.section}-ready`);
      } else {
        await expect(panel.getByText(target.success, { exact: true })).toBeVisible();
        await capture(page, info, `${target.section}-empty`);
      }
    });
  }
}

async function usageReads(page: Page) {
  const day = {
    inputTokens: '1020000000',
    cacheReadTokens: '996540000',
    cacheWriteTokens: '0',
    outputTokens: '2088000',
    totalTokens: '1022088000',
    requests: '7366'
  };
  const week = {
    ...day,
    inputTokens: '7070000000',
    cacheReadTokens: '6836890000',
    outputTokens: '18783000',
    totalTokens: '7088783000',
    requests: '49511'
  };
  const gates = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>()
  ];
  let reads = 0;
  await page.route('**/api/me/usage/**', async (route) => {
    if (!new URL(route.request().url()).pathname.endsWith('/overview'))
      return json(route, { records: [], total: '0', page: 1, nextCursor: null });
    await gates[reads++]?.promise;
    const now = Date.now();
    const selected = reads === 3 ? week : day;
    return json(route, {
      asOf: now,
      availableFrom: null,
      firstRecordedAt: null,
      lastReceivedAt: now,
      last24Hours: day,
      last7Days: week,
      selected,
      buckets:
        selected === week
          ? [{ ...week, from: now - 7 * 86400000, to: now }]
          : [2, 1, 1, 0, 0, 0, 1, 2, 4, 5, 7, 6, 3, 4, 8, 6, 5, 4, 2, 5, 8, 12, 9, 5].map(
              (percent, index) => {
                const to = now - (23 - index) * 3600000;
                const part = (count: string) => String((Number(count) * percent) / 100);
                return {
                  from: to - 3600000,
                  to,
                  inputTokens: part(day.inputTokens),
                  cacheReadTokens: part(day.cacheReadTokens),
                  cacheWriteTokens: '0',
                  outputTokens: part(day.outputTokens),
                  totalTokens: part(day.totalTokens),
                  requests: String(Math.round((Number(day.requests) * percent) / 100))
                };
              }
            ),
      runners: [{ ...selected, key: 'mar-agent', label: 'MAR Agent' }],
      models: [{ ...selected, key: 'demo', label: 'Demo Model' }]
    });
  });
  return gates;
}

test('Usage comparison aligns desktop totals and breakdowns across themes', async ({
  page
}, info) => {
  await setup(page, 1440, false, { locale: 'zh-CN', theme: 'dark' });
  const gates = await usageReads(page);
  gates[0]!.resolve();
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await page.getByRole('button', { name: '用量统计', exact: true }).click();
  const panel = page.getByTestId('usage-statistics');
  const cards = panel.locator('.overview-cell');
  await expect(cards).toHaveCount(2);
  for (const theme of ['dark', 'daylight']) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute('data-theme', value),
      theme
    );
    const boxes = await cards.evaluateAll((nodes) =>
      nodes.map((node) => {
        const total = node.querySelector('strong')!.getBoundingClientRect();
        const metrics = node.querySelector('dl')!.getBoundingClientRect();
        return {
          top: total.top,
          separate: total.right < metrics.left,
          fits: node.scrollWidth <= node.clientWidth
        };
      })
    );
    expect(boxes[0]!.top).toBe(boxes[1]!.top);
    expect(boxes.every((box) => box.separate && box.fits)).toBe(true);
    await capture(page, info, `usage-desktop-${theme}`);
  }
});

test.describe('Mobile usage', () => {
  test.use({ deviceScaleFactor: 2, hasTouch: true, timezoneId: 'Asia/Shanghai' });
  test('Usage windows remain aligned and visible during mobile filtering and refresh', async ({
    page
  }, info) => {
    await setup(page, 390, false, { locale: 'zh-CN', theme: 'dark' });
    const gates = await usageReads(page);
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    await selectMobileMode(page, '设置');
    await page.getByRole('button', { name: '用量统计', exact: true }).click();
    const panel = page.getByTestId('usage-statistics');
    const mask = panel.locator('.mar-page-loading-state, .usage-wait[role=progressbar]');
    await expect(panel.locator('.mar-page-loading-state')).toBeVisible();
    await capture(page, info, 'overview-first');
    await page.setViewportSize({ width: 390, height: 211 });
    const scrollArea = panel;
    await expect
      .poll(() =>
        scrollArea.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
          return node.scrollTop;
        })
      )
      .toBeGreaterThan(0);
    await expect(mask.locator('.mar-busy-indicator')).toBeInViewport();
    // End the short-viewport scroll check before measuring the refresh layout.
    await scrollArea.evaluate((node) => node.scrollTo({ top: 0, behavior: 'instant' }));
    await expect.poll(() => scrollArea.evaluate((node) => node.scrollTop)).toBe(0);
    await page.setViewportSize({ width: 390, height: 860 });
    gates[0]!.resolve();
    const windows = panel.locator('.overview-cell');
    await expect(windows.first()).toContainText('7,366');
    await expect(windows.last()).toContainText('49,511');
    const positions = () =>
      windows.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
    await expect(windows.first()).toBeInViewport();
    const initial = await positions();
    expect(initial[0]).toEqual(initial[1]);
    await expect(mask).toBeHidden();
    await capture(page, info, 'overview-ready');
    const button = panel.getByRole('button', { name: '刷新', exact: true });
    await button.click();
    await expect(button.locator('[data-mar-icon="loading-action"]')).toBeVisible();
    await expect(mask).toBeHidden();
    await expect(windows.first()).toBeVisible();
    await expect.poll(positions).toEqual(initial);
    await capture(page, info, 'overview-refresh');
    gates[1]!.resolve();
    await expect(button).toBeEnabled();
    await panel.getByRole('combobox', { name: '时间范围', exact: true }).click();
    await page.getByRole('option', { name: '最近 7 天', exact: true }).click();
    await expect(panel.locator('.usage-wait[role=progressbar]')).toBeVisible();
    await expect(windows.first()).toBeVisible();
    await expect.poll(positions).toEqual(initial);
    await expect(panel.locator('.trend')).toHaveCount(0);
    await capture(page, info, 'overview-filter');
    gates[2]!.resolve();
    await expect(panel.locator('.section-heading').first()).toContainText('49,511');
    await expect(mask).toBeHidden();
    await page.setViewportSize({ width: 320, height: 740 });
    await expect
      .poll(async () => {
        const [first, last] = await positions();
        return last! > first!;
      })
      .toBe(true);
    expect(await scrollArea.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
});

test('Git closes a credential opened during a denied refresh', async ({ page }) => {
  await setup(page, 1280);
  const credential = {
    id: 'fixture-git',
    name: 'Example Git',
    protocol: 'SSH',
    host: 'git.example.test',
    port: 22,
    pathPrefix: '',
    username: 'git',
    commitName: 'Example Author',
    commitEmail: 'author@example.test',
    hasSecret: true,
    hasPassphrase: false
  };
  await page.route('**/api/personal-git', (route) =>
    json(route, { configuration: { credentials: [credential] } })
  );
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await page.getByRole('button', { name: 'Git configuration', exact: true }).click();
  const panel = page.locator('.personal-git-settings');
  const name = panel.getByRole('button', { name: 'Example Git' });
  await expect(name).toBeVisible();
  const pending = Promise.withResolvers<void>();
  await page.route(
    '**/api/personal-git',
    async (route) => {
      await pending.promise;
      await json(route, { error: { message: 'Denied' } }, 403);
    },
    { times: 1 }
  );
  const started = page.waitForRequest('**/api/personal-git');
  await panel.getByRole('button', { name: 'Refresh' }).click();
  await started;
  const dialog = page.getByRole('dialog');
  try {
    await name.click();
    await expect(dialog).toContainText('git.example.test');
  } finally {
    pending.resolve();
  }
  await expect(name).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(name).toBeVisible();
});

test('Quick Prompts distinguishes denied access from an empty snapshot during refresh', async ({
  page
}) => {
  await setup(page, 1280);
  await page.route('**/api/quick-prompts', (route) => json(route, { prompts: [] }));
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await page.getByRole('button', { name: 'Quick Prompts', exact: true }).click();
  const panel = page.locator('.quick-prompts');
  const empty = panel.getByText('No quick prompts yet.');
  await expect(empty).toBeVisible();
  const refresh = panel.getByRole('button', { name: 'Refresh' });
  await page.route(
    '**/api/quick-prompts',
    (route) => json(route, { error: { message: 'Offline' } }, 503),
    { times: 1 }
  );
  await refresh.click();
  await expect(page.locator('.mar-message--error')).toHaveText(['Refresh failed']);
  await expect(empty).toBeVisible();
  const pending = Promise.withResolvers<void>();
  await page.route(
    '**/api/quick-prompts',
    async (route) => {
      await pending.promise;
      return json(route, { error: { message: 'Denied' } }, 403);
    },
    { times: 1 }
  );
  const started = page.waitForRequest('**/api/quick-prompts');
  await refresh.click();
  await started;
  const dialog = page.getByRole('dialog');
  try {
    await panel.getByRole('button', { name: 'Add prompt' }).click();
    await expect(dialog).toBeVisible();
  } finally {
    pending.resolve();
  }
  await expect(dialog).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(empty).toBeVisible();
});

// @test-covers packages/web-core/src/view/mini-apps/MiniAppShares.vue
test('Personal app sharing keeps confirmed results through directory failures', async ({
  page
}, info) => {
  await setup(page, 1280);
  const manifest = { name: 'Weekly report', app: { entry: 'index.html' } };
  const app = {
    appId: crypto.randomUUID(),
    draft: manifest,
    published: manifest,
    enabled: true,
    organizationId: null,
    canShare: true,
    canManage: true,
    draftSnapshotId: 'version',
    publishedSnapshotId: 'version',
    activeShares: 0,
    releaseGeneration: 1
  };
  let offline = false,
    reads = 0;
  await page.route('**/api/experimental/apps', (r) =>
    offline ? json(r, { error: 'OFFLINE' }, 503) : json(r, { items: [app] })
  );
  await page.route('**/api/experimental/apps/*/shares', (route) => {
    if (route.request().method() === 'POST') {
      offline = true;
      return json(route, {
        id: 'fixture-link',
        password: '482931',
        expiresAt: Date.now() + 86400000,
        publicAccess: false
      });
    }
    return ++reads === 1 ? json(route, { error: 'OFFLINE' }, 503) : json(route, { items: [] });
  });
  await page.route('**/api/experimental/apps/*/shares/fixture-link', (route) =>
    route.fulfill({ status: 204 })
  );
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await page.getByRole('button', { name: 'My apps', exact: true }).click({ timeout: 6000 });
  const panel = page.getByTestId('personal-apps');
  await panel.getByRole('button', { name: 'Share', exact: true }).click({ timeout: 6000 });
  const dialog = page.getByRole('dialog', { name: 'Share', exact: true });
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await dialog.getByRole('button', { name: 'Create link' }).click();
  await expect(dialog).toContainText('482931');
  await expect(dialog.locator('.mar-message--success')).toHaveText(['Link created']);
  await expect(dialog.locator('.mar-message--success')).toHaveCSS('opacity', '1');
  await capture(page, info, 'link-created');
  await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Revoke', exact: true })
    .getByRole('button', { name: 'Revoke', exact: true })
    .click({ timeout: 4000 });
  await expect(dialog).not.toContainText('482931');
  await expect(
    dialog.locator('.mar-message--success').filter({ hasText: 'Link revoked' })
  ).toBeVisible();
  expect(reads).toBe(2);
  await expect(panel.locator('.management-read-failure')).toHaveCount(0);
  await dialog
    .locator('.mar-ui-dialog__footer')
    .getByRole('button', { name: 'Close', exact: true })
    .click({ timeout: 3500 });
  await expect(dialog).toHaveCount(0);
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.locator('.mar-message--error')).toHaveText(['Refresh failed']);
  await expect(panel).toContainText('Weekly report');
  await expect(panel.locator('.management-read-failure')).toHaveCount(0);
});

// @test-covers packages/web-core/src/view/mini-apps/MiniAppSettings.vue
test('App settings lock field and override actions until a failed save can be retried', async ({
  page
}) => {
  await setup(page, 1280);
  const manifest = { name: 'Weekly report', app: { entry: 'index.html' } };
  const app = {
    appId: crypto.randomUUID(),
    draft: manifest,
    published: manifest,
    enabled: true,
    organizationId: null,
    canShare: true,
    canManage: true,
    draftSnapshotId: 'version',
    publishedSnapshotId: 'version',
    activeShares: 0,
    releaseGeneration: 1
  };
  await page.route('**/api/experimental/apps', (r) => json(r, { items: [app] }));
  const gate = Promise.withResolvers<void>();
  const writes: unknown[] = [];
  await page.route('**/api/experimental/apps/*/settings', async (r) => {
    if (r.request().method() === 'GET')
      return json(r, {
        revision: 1,
        snapshotId: 'version',
        items: [
          {
            key: 'title',
            field: { type: 'string', label: 'Title' },
            value: 'Before',
            configured: true,
            overridden: true
          }
        ],
        retained: []
      });
    writes.push(r.request().postDataJSON().changes);
    if (writes.length === 1) {
      await gate.promise;
      return json(r, { error: { message: 'Rejected' } }, 400);
    }
    return json(r, {});
  });
  await page.goto(`${consoleUrl}console?view=settings&settings=account`);
  await page.getByRole('button', { name: 'My apps', exact: true }).click();
  await page
    .getByTestId('personal-apps')
    .getByRole('button', { name: 'Settings', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  const title = dialog.getByRole('textbox');
  const clear = dialog.getByRole('button', { name: 'Clear override' });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await title.fill('Edited');
  await save.click();
  try {
    await expect.poll(() => writes.length).toBe(1);
    await expect(title).toBeDisabled();
    await expect(clear).toBeDisabled();
  } finally {
    gate.resolve();
  }
  await expect(title).toBeEnabled();
  await expect(clear).toBeEnabled();
  await expect(title).toHaveValue('Edited');
  await expect(dialog.locator('.mar-message--error')).toHaveCount(1);
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.mar-message--success')).toHaveText(['App settings saved']);
  expect(writes).toEqual([{ title: 'Edited' }, { title: 'Edited' }]);
});

// @test-covers packages/web-core/src/view/mini-apps/MiniAppShares.vue
// @test-covers packages/web-core/src/view/mini-apps/MiniAppSettings.vue
for (const [action, status] of [
  ['Revoke', 403],
  ['Revoke', 404],
  ['Create link', 404],
  ['Save', 404]
] as const)
  test(`Denied app ${action} closes affected dialogs and refreshes access once (HTTP ${status})`, async ({
    page
  }) => {
    await setup(page, 1280);
    const manifest = { name: 'Weekly report', app: { entry: 'index.html' } };
    const version = crypto.randomUUID();
    const app = {
      appId: crypto.randomUUID(),
      draft: manifest,
      published: manifest,
      enabled: true,
      organizationId: null,
      canShare: true,
      canManage: false,
      draftSnapshotId: version,
      publishedSnapshotId: version,
      activeShares: 1,
      releaseGeneration: 1
    };
    const settings = action === 'Save';
    let denied = false,
      readsAfterDenial = 0;
    await page.route('**/api/experimental/apps', (r) => {
      if (denied) readsAfterDenial++;
      return json(r, { items: denied && settings ? [] : [{ ...app, canShare: !denied }] });
    });
    const grant = {
      id: crypto.randomUUID(),
      password: '482931',
      expiresAt: Date.now() + 86400000,
      publicAccess: false
    };
    const root = `**/api/experimental/apps/${app.appId}`;
    await page.route(`${root}/shares`, (r) => json(r, { items: [grant] }));
    await page.route(`${root}/settings`, (r) =>
      json(r, {
        revision: 1,
        snapshotId: version,
        items: [
          {
            key: 'title',
            field: { type: 'string', label: 'Title' },
            value: 'Before',
            configured: true,
            overridden: true
          }
        ],
        retained: []
      })
    );
    await page.goto(`${consoleUrl}console?view=settings&settings=account`);
    await page.getByRole('button', { name: 'My apps', exact: true }).click();
    const panel = page.getByTestId('personal-apps');
    const label = settings ? 'Settings' : 'Share';
    const entry = panel.getByRole('button', { name: label, exact: true });
    await entry.click();
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    if (settings) await dialog.getByRole('textbox').fill('Edited');
    else await expect(dialog).toContainText(grant.password);
    const path = settings ? 'settings' : action === 'Revoke' ? `shares/${grant.id}` : 'shares';
    await page.route(`${root}/${path}`, (r) => {
      denied = true;
      return json(
        r,
        {
          error:
            status === 404
              ? { code: 'APP_NOT_FOUND', message: 'App not found.' }
              : { message: 'Denied' }
        },
        status
      );
    });
    await dialog.getByRole('button', { name: action, exact: true }).click();
    if (action === 'Revoke')
      await page
        .getByRole('dialog', { name: 'Revoke', exact: true })
        .getByRole('button', { name: 'Revoke', exact: true })
        .click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/482931/)).toHaveCount(0);
    await expect(entry).toHaveCount(0);
    if (settings) await expect(panel).not.toContainText('Weekly report');
    else await expect(panel).toContainText('Weekly report');
    expect(readsAfterDenial).toBe(1);
    await expect(page.locator('.mar-message--error')).toHaveCount(1);
    await expect(page.locator('.mar-message--success')).toHaveCount(0);
  });
