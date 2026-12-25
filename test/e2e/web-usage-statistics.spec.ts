import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Locator } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';

test.use({ timezoneId: 'Asia/Shanghai' });

// Mock APIs isolate browser behavior; the ledger integration has its own real database test.
for (const locale of ['en-US', 'zh-CN'] as const) {
  test.describe(locale, () => {
    test.use({ hasTouch: locale === 'zh-CN' });
    usageStatisticsCase(locale);
  });
}

function usageStatisticsCase(locale: 'en-US' | 'zh-CN') {
  test(`Usage statistics filters, pagination and recovery remain accessible in ${locale}`, async ({
    page
  }, testInfo) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route('**/api/auth/me', (route) =>
      json(route, {
        authenticated: true,
        userId: 2,
        mustChangePassword: false,
        username: 'member',
        isAdmin: false
      })
    );
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    const mobile = locale === 'zh-CN';
    await page.setViewportSize(
      mobile ? { width: 390, height: 844 } : { width: 1920, height: 1080 }
    );
    const purposeNames: [string, string, string, string, string, string] = mobile
      ? ['对话请求', '上下文压缩', '输入预测', '标题生成', '其他模型请求', '记忆整理']
      : [
          'Conversation',
          'Compact',
          'Composer Prediction',
          'Title generation',
          'Other model request',
          'Memory processing'
        ];
    const labels =
      locale === 'en-US'
        ? {
            title: 'Usage statistics',
            refresh: 'Refresh',
            next: 'Go to next page',
            previous: 'Go to previous page',
            notes: 'About these statistics',
            custom: 'Custom range',
            update: 'Update records',
            chart: 'View chart data',
            trend: 'Usage over time',
            mode: 'Mode',
            metric: 'Metric',
            cache: 'Cache',
            input: 'Input',
            output: 'Output',
            inputTokens: 'Input tokens',
            outputTokens: 'Output tokens',
            totalTokens: 'Total tokens',
            cacheRead: 'Cache read tokens',
            cacheWrite: 'Cache write tokens',
            unknown: 'Unknown',
            range: 'Time range',
            day: 'Last 24 hours',
            week: 'Last 7 days'
          }
        : {
            title: '用量统计',
            refresh: '刷新',
            next: '下一页',
            previous: '上一页',
            notes: '统计说明',
            custom: '自定义范围',
            update: '更新明细',
            chart: '查看图表数据',
            trend: '用量趋势',
            mode: '模式',
            metric: '统计指标',
            cache: '缓存',
            input: '输入',
            output: '输出',
            inputTokens: '输入 Token',
            outputTokens: '输出 Token',
            totalTokens: '总 Token',
            cacheRead: '缓存读取 Token',
            cacheWrite: '缓存写入 Token',
            unknown: '未知',
            range: '时间范围',
            day: '最近 24 小时',
            week: '最近 7 天'
          };
    const now = Date.UTC(2026, 9, 14, 1, 44, 5);
    await page.clock.install({ time: new Date(now) });
    const numericHeaders = [
      labels.inputTokens,
      labels.cache,
      labels.outputTokens,
      labels.totalTokens
    ];
    const expectMetricOrder = async (target: Locator, expected: string[]) => {
      const text = await target.innerText();
      let previous = -1;
      for (const label of expected) {
        const position = text.indexOf(label);
        expect(position, `${label} follows the preceding metric`).toBeGreaterThan(previous);
        previous = position;
      }
    };
    const totals = {
      inputTokens: '12345678901234567890',
      outputTokens: '1200000000000000000',
      cacheReadTokens: '3086419725308641972',
      cacheWriteTokens: '1000',
      totalTokens: '13545678901234567890',
      requests: '2',
      completeRequests: '1',
      partialRequests: '1',
      unknownRequests: '0'
    };
    const buckets = [
      {
        ...totals,
        from: now - 7_200_000,
        to: now - 3_600_000,
        inputTokens: '10000000000000000000',
        cacheReadTokens: '2500000000000000000',
        cacheWriteTokens: '991',
        outputTokens: '1000000000000000000',
        totalTokens: '11000000000000000000',
        requests: '1',
        partialRequests: '0'
      },
      {
        ...totals,
        from: now - 3_600_000,
        to: now,
        inputTokens: '2345678901234567890',
        cacheReadTokens: '586419725308641972',
        cacheWriteTokens: '9',
        outputTokens: '200000000000000000',
        totalTokens: '2545678901234567890',
        requests: '1',
        completeRequests: '0'
      }
    ];
    const record = (id: string, index = 0) => ({
      schemaVersion: 1,
      recordId: id,
      ledgerId: id,
      requestId: id,
      revision: 2,
      scopeId: '00000000-0000-4000-8000-000000000001',
      sessionId: 'session',
      runId: 'run',
      runner: 'mar-agent',
      purpose: 'conversation',
      agentRole: 'root',
      state: 'succeeded',
      coverage: 'request',
      startedAt: now - 2000 - index * 1000,
      endedAt: now - 1000 - index * 1000,
      inputTokens: '1234567',
      cacheReadTokens: id.endsWith('-2') ? undefined : id.endsWith('-1') ? '0' : '617283',
      cacheWriteTokens: '0',
      reasoningTokens: '10000',
      mode: 'work',
      totalTokens: null
    });
    const pageSize = 20;
    const recordCount = 61;
    const records = Array.from({ length: recordCount }, (_, index) =>
      record(`page-${Math.floor(index / pageSize) + 1}-${index % pageSize}`, index)
    );
    const requests: URL[] = [];
    const purposeGate = Promise.withResolvers<void>();
    let categoryTesting = false;
    let failure = false;
    let failAppend = false;
    const failedRefresh = Promise.withResolvers<void>();
    let rollTrendForward = false;
    let finishInitialRead!: () => void;
    const pendingInitialRead = new Promise<void>((resolve) => {
      finishInitialRead = resolve;
    });
    const nextMobilePage = Promise.withResolvers<void>();
    let filteredMobileAppend: PromiseWithResolvers<void> | undefined;
    let finishPageRead!: () => void;
    const pendingPageRead = new Promise<void>((resolve) => {
      finishPageRead = resolve;
    });
    await page.route('**/api/me/usage/**', async (route) => {
      const url = new URL(route.request().url());
      requests.push(url);
      await pendingInitialRead;
      if (categoryTesting && url.searchParams.get('purpose') === 'compact')
        await purposeGate.promise;
      if (failure) await failedRefresh.promise;
      if (failure)
        return json(
          route,
          {
            error: { code: 'USAGE_TEST_UNAVAILABLE', message: 'Usage is temporarily unavailable.' }
          },
          503
        );
      if (url.pathname.endsWith('/records')) {
        const number = Number(url.searchParams.get('page') ?? 1);
        // Keep purpose-specific reads independent of the mobile pagination exercised above.
        if (categoryTesting)
          return json(route, {
            records: [record('purpose-record')],
            total: '1',
            page: number,
            nextCursor: null
          });
        if (mobile && number === 2) await (filteredMobileAppend ?? nextMobilePage).promise;
        if (failAppend && number === 2)
          return json(
            route,
            { error: { code: 'USAGE_TEST_UNAVAILABLE', message: 'Append failed.' } },
            503
          );
        if (number === 4) await pendingPageRead;
        return json(route, {
          records: records.slice((number - 1) * pageSize, number * pageSize),
          total: String(recordCount),
          page: number,
          nextCursor: number === 4 ? null : 'next'
        });
      }
      const categoryTotals = categoryTesting
        ? { ...totals, totalTokens: url.searchParams.get('purpose') === 'compact' ? '700' : '900' }
        : totals;
      return json(route, {
        asOf: now,
        availableFrom: now - 90 * 86400000,
        firstRecordedAt: records.at(-1)!.startedAt,
        lastReceivedAt: now,
        last24Hours: categoryTotals,
        last7Days: categoryTotals,
        selected: categoryTotals,
        coverage: 'observed-only',
        buckets: rollTrendForward
          ? buckets.map((bucket) => ({
              ...bucket,
              from: bucket.from + 60_000,
              to: bucket.to + 60_000
            }))
          : buckets,
        runners: [{ ...totals, key: 'mar-agent', label: 'mar-agent' }],
        models: [{ ...totals, key: 'fixture-model', label: 'Fixture model' }]
      });
    });
    await page.goto('/console?view=settings&settings=account');
    // An uncached console boot compiles the settings route on the Vite server.
    await expect(page.getByRole('heading', { name: /^(Account Security|账户安全)$/ })).toBeVisible({
      timeout: 15_000
    });
    if (locale === 'zh-CN') await selectMobileMode(page, '设置');
    await page.getByRole('button', { name: labels.title, exact: true }).click();
    const panel = page.getByTestId('usage-statistics');
    await expect(panel.getByRole('heading', { name: labels.title, exact: true })).toBeVisible();
    const filterSelects = panel.locator('.filter-selects .mar-ui-select');
    await expect(filterSelects).toHaveCount(4);
    const filterBounds = () =>
      filterSelects.evaluateAll((elements) =>
        elements.map((element) => {
          const { width, top } = element.getBoundingClientRect();
          return { width, top };
        })
      );
    const recordsTable = panel.locator('.records');
    const tableLoading = recordsTable.getByRole('progressbar');
    const loadingMask = panel.locator('.mar-ui-loading');
    await expect(recordsTable).toHaveAttribute('aria-busy', 'true');
    await expect(tableLoading).toHaveCount(0);
    const initial = panel.locator('.mar-page-loading-state');
    await expect(initial).toBeVisible();
    await expect(loadingMask).toBeHidden();
    const bodyViewport = await initial.boundingBox();
    const scope = await panel
      .locator(mobile ? '.usage-purpose-select' : '.usage-purpose-scroll')
      .boundingBox();
    expect(bodyViewport!.y).toBeGreaterThanOrEqual(scope!.y + scope!.height - 1);
    const firstSize = await initial
      .locator('.mar-busy-indicator')
      .evaluate((el) => [el.clientWidth, el.clientHeight]);
    const spinner = await initial.locator('.mar-busy-indicator').boundingBox();
    expect(bodyViewport).not.toBeNull();
    expect(spinner).not.toBeNull();
    expect(
      Math.abs(spinner!.x + spinner!.width / 2 - (bodyViewport!.x + bodyViewport!.width / 2))
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(spinner!.y + spinner!.height / 2 - (bodyViewport!.y + bodyViewport!.height / 2))
    ).toBeLessThanOrEqual(2);
    await expect(panel.locator('header').getByRole('status')).toBeEmpty();
    await expect(panel.getByText('Loading usage…', { exact: true })).toHaveCount(0);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.runFor(250);
    await page.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath('usage-initial-loading.png')
    });
    finishInitialRead();
    await expect(filterSelects.first()).toBeVisible();
    const filterWidths = (await filterBounds()).map(({ width }) => width);
    expect(Math.max(...filterWidths) - Math.min(...filterWidths)).toBeLessThanOrEqual(1);
    expect(new Set((await filterBounds()).map(({ top }) => top)).size).toBe(mobile ? 2 : 1);

    await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
    await expect(tableLoading).toHaveCount(0);
    await expect(recordsTable.getByRole('columnheader').getByRole('button')).toHaveCount(0);
    await expect(panel.getByRole('heading', { name: labels.title, exact: true })).toBeVisible();
    await expect(panel.locator('header').getByRole('status')).toBeEmpty();
    const refreshButton = panel.getByRole('button', { name: labels.refresh, exact: true });
    await expect(refreshButton).toHaveText('');
    await expect(refreshButton.locator('svg')).toHaveCount(1);
    const summary = panel
      .locator('header')
      .getByText(
        locale === 'en-US' ? 'Agent usage for the current account' : '当前账号的 Agent 用量',
        { exact: true }
      );
    await expect(summary).toBeVisible();
    const purposeName = mobile ? '用途' : 'Purpose';
    const categories = panel.getByRole('radiogroup', { name: purposeName, exact: true });
    const purposeSelect = panel.getByRole('combobox', { name: purposeName, exact: true });
    const purposeSelectBox = panel.locator('.usage-purpose-select');
    const conversation = categories.getByRole('radio', { name: purposeNames[0], exact: true });
    const assertSelectedPurpose = async (label: string) => {
      if (mobile) await expect(purposeSelectBox.getByRole('combobox')).toHaveText(label);
      else await expect(categories.getByRole('radio', { name: label, exact: true })).toBeChecked();
    };
    const clickPurpose = async (label: string) => {
      if (mobile) {
        await purposeSelectBox.click();
        await page.getByRole('option', { name: label, exact: true }).click();
      } else await categories.getByRole('radio', { name: label, exact: true }).click();
    };
    await expect(categories.getByRole('radio')).toHaveCount(mobile ? 0 : purposeNames.length);
    await expect(purposeSelect).toHaveCount(mobile ? 1 : 0);
    await assertSelectedPurpose(purposeNames[0]);
    await expect(refreshButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect
      .poll(async () => {
        const size = await refreshButton.boundingBox();
        return size && Math.abs(size.width - size.height);
      })
      .toBe(0);
    const selectionIndicator = categories.locator('.is-selected .mar-segmented-indicator');
    for (const theme of ['vscode-light-2026', 'dark']) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute('data-theme', value),
        theme
      );
      const selection = await summary.evaluate((element) => {
        const reference = document.createElement('span');
        reference.style.fontSize = 'var(--mar-font-size-body)';
        reference.style.backgroundColor = 'var(--mar-fill-selection)';
        reference.style.color = 'var(--mar-text-secondary)';
        element.parentElement!.append(reference);
        const style = getComputedStyle(reference);
        const result = {
          fontSize: style.fontSize,
          background: style.backgroundColor,
          color: style.color
        };
        reference.remove();
        return result;
      });
      if (!mobile) {
        expect(selection.background).not.toBe('rgba(0, 0, 0, 0)');
        await expect(selectionIndicator).toHaveCSS('background-color', selection.background);
        for (const label of purposeNames) {
          await expect(categories.getByText(label, { exact: true })).toHaveCSS(
            'font-weight',
            '400'
          );
        }
      }
      await expect(summary).toHaveCSS('color', selection.color);
      await expect(summary).toHaveCSS('font-size', selection.fontSize);
      await page.screenshot({
        animations: 'disabled',
        clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 610 },
        path: testInfo.outputPath(`usage-purpose-${theme}.png`)
      });
      if (!mobile && theme === 'dark') {
        await refreshButton.hover();
        await expect(refreshButton).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await refreshButton.screenshot({
          animations: 'disabled',
          path: testInfo.outputPath('usage-refresh-hover.png')
        });
        await summary.hover();
      }
    }
    const panelLayout = await panel.evaluate((element) => {
      const parent = element.parentElement!;
      const style = getComputedStyle(parent);
      return {
        width: element.getBoundingClientRect().width,
        availableWidth:
          parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth
      };
    });
    expect(Math.abs(panelLayout.width - panelLayout.availableWidth)).toBeLessThanOrEqual(1);
    expect(panelLayout.documentWidth).toBeLessThanOrEqual(panelLayout.viewportWidth);
    await expect(panel.locator('.overview-cell')).toHaveCount(2);
    for (const card of await panel.locator('.overview-cell').all())
      await expectMetricOrder(card, [
        labels.totalTokens,
        labels.input,
        labels.cache,
        labels.output
      ]);
    await expectMetricOrder(panel.locator('.legend'), [labels.input, labels.cache, labels.output]);
    await expectMetricOrder(panel.locator('.section-heading .usage-count').first(), [
      labels.input,
      labels.cache,
      labels.output,
      labels.totalTokens
    ]);
    await expectMetricOrder(panel.locator('.distribution-cache').first(), [
      labels.cache,
      labels.totalTokens
    ]);
    expect(
      (await panel.locator('.records').getByRole('columnheader').allTextContents())
        .map((text) => text.trim())
        .filter((text) => numericHeaders.includes(text))
    ).toEqual(numericHeaders);
    await expect(panel.locator('.overview')).not.toContainText(
      locale === 'en-US' ? 'Partial usage' : '部分用量'
    );
    await expect(panel.getByRole('slider')).toHaveCount(0);
    const trend = panel.getByRole('group', { name: labels.trend, exact: true });
    await expect(trend).toBeVisible();
    await expect(trend).toHaveAccessibleDescription(
      new RegExp(`2026-10-14 07:44:05.*2026-10-14 09:44:05.*${labels.totalTokens}`)
    );
    await expect(panel.locator('.axis-labels')).toHaveText(
      '2026-10-14 07:44:052026-10-14 09:44:05'
    );
    await panel
      .locator('.trend')
      .screenshot({ path: testInfo.outputPath('usage-cache-trend.png') });
    const compact = (value: string) =>
      new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(
        BigInt(value)
      );
    const exact = (value: string) => new Intl.NumberFormat(locale).format(BigInt(value));
    const total = panel.locator('.overview-cell strong').first();
    await expect(total).toHaveText(compact(totals.totalTokens));
    const cacheSummary = `${compact(totals.cacheReadTokens)} (25%)`;
    await expect(panel.locator('.overview-cell').first().locator('dd').nth(1)).toHaveText(
      cacheSummary
    );
    await expect(panel.locator('.legend')).toContainText(labels.cache);
    await expect(panel.locator('.legend')).not.toContainText(/[\d%]/u);
    await expect(panel.locator('.distribution-cache')).toHaveCount(2);
    await expect(panel.locator('.distribution-cache').first()).toContainText(cacheSummary);
    const cacheHeight = await panel
      .locator('.trend-bucket')
      .first()
      .evaluate(
        (element) =>
          Number(element.querySelector('.cache-bar')?.getAttribute('height')) /
          Number(element.querySelector('.input-bar')?.getAttribute('height'))
      );
    expect(cacheHeight).toBeCloseTo(0.25, 3);
    await expect(total).toHaveCSS('cursor', 'pointer');
    await expect(total).not.toHaveAttribute('title');
    // The tooltip provider dismisses on scroll. Position each target before hovering and
    // let browser pointer events, scroll events and the tooltip timer run on the same clock.
    await page.clock.resume();
    const tooltip = page.getByRole('tooltip').filter({ visible: true });
    const hoverForTooltip = async (target: Locator) => {
      await page.mouse.move(0, 0);
      await expect(tooltip).toHaveCount(0);
      await target.scrollIntoViewIfNeeded();
      await target.hover();
    };
    if (mobile) await total.tap();
    else await hoverForTooltip(total);
    await expect(tooltip).toHaveText(exact(totals.totalTokens));
    if (mobile) await panel.locator('.overview-cell h3').first().tap();
    const bars = trend.locator('.trend-bucket');
    await expect(bars).toHaveCount(2);
    const bucket = bars.first();
    await expect(bucket).toHaveCSS('cursor', 'pointer');
    await expect(bucket).toHaveAccessibleName(
      new RegExp(`2026-10-14 07:44:05.*${labels.inputTokens}`)
    );
    const ranges = [
      '2026-10-14 07:44:05 – 2026-10-14 08:44:05',
      '2026-10-14 08:44:05 – 2026-10-14 09:44:05'
    ];
    const displayCount = (value: string) => {
      const formatted = exact(value);
      const abbreviated = compact(value);
      return abbreviated === formatted ? formatted : `${abbreviated} (${formatted})`;
    };
    const hoverDetails: string[][] = [];
    for (const [index, values] of buckets.entries()) {
      const bar = bars.nth(index);
      await hoverForTooltip(bar);
      const lines = [
        ranges[index]!,
        `${labels.inputTokens}: ${displayCount(values.inputTokens)}`,
        `${labels.cache}: ${compact(values.cacheReadTokens)} (25%)`,
        `${labels.cacheRead}: ${exact(values.cacheReadTokens)} (25%) · ${labels.cacheWrite}: ${exact(values.cacheWriteTokens)}`,
        `${labels.outputTokens}: ${displayCount(values.outputTokens)}`,
        `${labels.totalTokens}: ${displayCount(values.totalTokens)}`
      ];
      const details = tooltip.locator('.usage-tooltip-detail');
      await expect(details).toHaveText(lines);
      hoverDetails.push((await details.allTextContents()).map((text) => text.trim()));
    }
    await hoverForTooltip(bucket);
    await bucket.click();
    await expect(trend.locator('.trend-bucket:focus-visible')).toHaveCount(0);
    await expect(bucket).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Shift');
    await expect(bucket.locator('.bucket-hit-area')).toHaveCSS('stroke', 'none');
    await expect(tooltip).toContainText(exact(buckets[0]!.inputTokens));
    await expect(bucket).toHaveAccessibleName(
      new RegExp(
        `${labels.inputTokens}.*${labels.cache}.*${labels.outputTokens}.*${labels.totalTokens}`
      )
    );
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);

    // Start at the preceding filter, then navigate the chart without pointer or scripted focus.
    await panel.getByRole('combobox', { name: labels.mode, exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(panel.locator('.section-heading .usage-count').first()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.locator('.legend').getByText(labels.cache, { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    const expectPeriod = async (index: number) => {
      const focused = bars.nth(index);
      await expect(focused).toBeFocused();
      await expect(trend.locator('.trend-bucket:focus-visible')).toHaveCount(1);
      await expect(focused.locator('.bucket-hit-area')).not.toHaveCSS('stroke', 'none');
      await expect(trend.locator('.trend-bucket[tabindex="0"]')).toHaveCount(1);
      await expect(tooltip.locator('.usage-tooltip-detail')).toHaveText(hoverDetails[index]!);
      await expect(focused).toHaveAccessibleName(hoverDetails[index]!.join(' · '));
    };
    await expectPeriod(0);
    await page.keyboard.press('ArrowRight');
    await expectPeriod(1);
    await page.keyboard.press('Escape');
    await expect(bars.nth(1)).toBeFocused();
    await expect(tooltip).toHaveCount(0);
    await page.keyboard.press('ArrowLeft');
    await expectPeriod(0);
    await page.keyboard.press('Tab');
    await expect(
      panel.getByRole('radiogroup', { name: labels.metric, exact: true }).getByRole('radio').first()
    ).toBeFocused();
    await expect(tooltip).toHaveCount(0);
    if (mobile) {
      await bars.nth(1).tap();
      await expect(bars.nth(1)).toHaveCSS('outline-style', 'none');
      await expect(tooltip.locator('.usage-tooltip-detail')).toHaveText(hoverDetails[1]!);
      await trend.getByRole('img').first().tap();
      await expect(tooltip.locator('.usage-tooltip-detail')).toHaveText(hoverDetails[0]!);
      await panel.locator('.axis-labels').tap();
      await expect(tooltip).toHaveCount(0);
    }

    await expect(panel.getByText(labels.chart, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(labels.notes, { exact: true })).toHaveCount(0);
    await expect(panel.locator('.records .mar-ui-table__viewport')).toContainText(labels.unknown);
    const rows = panel.locator('.records .mar-ui-table__row');
    await expect(rows).toHaveCount(20);
    await expect(rows.first()).toContainText('2026-10-14 09:44:04');
    await expect(rows.nth(1)).toContainText('2026-10-14 09:44:03');
    await expect(rows.first()).toContainText(`${compact('617283')} (50%)`);
    await expect(rows.nth(1)).toContainText('0 (0%)');
    await expect(rows.nth(2)).toContainText('0 (0%)');
    await expect(rows.first().getByText('0', { exact: true }).first()).not.toHaveCSS(
      'cursor',
      'pointer'
    );
    const inputCount = rows.first().getByText(compact('1234567'), { exact: true });
    await expect(inputCount).toHaveCSS('cursor', 'pointer');
    await hoverForTooltip(inputCount);
    await expect(tooltip).toHaveText(exact('1234567'));
    const cacheWithoutRead = rows.nth(2).getByText('0 (0%)', { exact: true });
    await expect(cacheWithoutRead).toHaveCSS('cursor', 'pointer');
    await hoverForTooltip(cacheWithoutRead);
    await expect(tooltip).toContainText(`${labels.cacheWrite}: 0`);
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);
    const pager = panel.locator('.management-pagination');
    await panel.locator('.records .mar-ui-table__disclosure').first().click();
    const detail = panel.locator('.record-detail');
    await expect(detail.getByText('0', { exact: true }).first()).toBeVisible();
    await expect(detail).toContainText(`${compact('617283')} (50%)`);
    await expect(detail.getByText(compact('10000'), { exact: true })).toBeVisible();
    await expect(detail).toContainText(labels.unknown);
    if (mobile) {
      await expect(pager.locator('.mar-ui-pagination')).toHaveCount(0);
      for (const expected of [40, 60]) {
        // Each automatic append requires a new intersection with the pagination boundary.
        await panel
          .getByRole('heading', { name: labels.title, exact: true })
          .scrollIntoViewIfNeeded();
        await expect(pager).not.toBeInViewport();
        await pager.scrollIntoViewIfNeeded();
        if (expected === 40) nextMobilePage.resolve();
        await expect(rows).toHaveCount(expected);
      }
      await panel
        .getByRole('heading', { name: labels.title, exact: true })
        .scrollIntoViewIfNeeded();
      await expect(pager).not.toBeInViewport();
      await pager.scrollIntoViewIfNeeded();
      await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
      await expect(tableLoading).toHaveCount(0);
      await expect(loadingMask).toBeHidden();
      await expect(pager.getByRole('status', { name: '正在加载', exact: true })).toBeVisible();
      await expect(pager.getByRole('button')).toHaveCount(0);
      await expect(rows).toHaveCount(60);
      finishPageRead();
      await page.clock.runFor(500);
      await expect(rows).toHaveCount(61);
      await expect(rows.nth(19)).toContainText('2026-10-14 09:43:45');
      await expect(rows.nth(20)).toContainText('2026-10-14 09:43:44');
      await expect(rows.last()).toContainText('2026-10-14 09:43:04');
      await expect(panel.locator('.record-detail')).toHaveCount(1);
      expect(
        requests
          .filter((url) => url.pathname.endsWith('/records'))
          .map((url) => url.searchParams.get('page'))
      ).toEqual(['1', '2', '3', '4']);
      await expect(pager.getByRole('status')).toHaveCount(0);
      await expect(pager.getByRole('button')).toHaveCount(0);
    } else {
      await expect(
        panel.getByRole('button', { name: labels.previous, exact: true })
      ).toBeDisabled();
      await expect(pager.locator('.mar-ui-pagination__total')).toContainText('61');
      await expect(pager.locator('.mar-ui-pagination__page')).toHaveCount(4);
      const refreshedStatus = await panel.locator('header').getByRole('status').innerText();
      await pager.locator('.mar-ui-pagination__page').filter({ hasText: /^4$/u }).click();
      await expect(recordsTable).toHaveAttribute('aria-busy', 'true');
      await expect(tableLoading).toBeVisible();
      const viewport = await recordsTable.locator('.mar-ui-table__viewport').boundingBox();
      const indicator = await tableLoading.boundingBox();
      expect(
        Math.abs(indicator!.x + indicator!.width / 2 - (viewport!.x + viewport!.width / 2))
      ).toBeLessThanOrEqual(2);
      await expect(loadingMask).toBeHidden();
      await expect(panel.locator('header').getByRole('status')).toHaveText(refreshedStatus);
      await expect(panel.getByRole('button', { name: labels.next, exact: true })).toBeDisabled();
      await expect(rows).toHaveCount(20);
      finishPageRead();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('2026-10-14 09:43:04');
      await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
      await expect(tableLoading).toHaveCount(0);
      await page.clock.runFor(500);
      await expect(loadingMask).toBeHidden();
      await expect(pager.locator('[aria-current="page"]')).toContainText('4');
      await expect(pager.locator('.mar-ui-pagination__page')).toHaveCount(4);
      await expect(panel.getByRole('button', { name: labels.next, exact: true })).toBeDisabled();
      await expect(pager.locator('.mar-ui-pagination')).toHaveClass(/is-background/u);
    }
    await pager.scrollIntoViewIfNeeded();
    await pager.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath(`usage-pager-${locale}.png`)
    });
    const recordReads = requests.filter((url) => url.pathname.endsWith('/records')).length;
    const focusedPeriod = bars.nth(1);
    await focusedPeriod.scrollIntoViewIfNeeded();
    await focusedPeriod.focus();
    await expect(tooltip.locator('.usage-tooltip-detail').first()).toHaveText(ranges[1]!);
    rollTrendForward = true;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.fastForward(60_000);
    await expect
      .poll(() => requests.filter((url) => url.pathname.endsWith('/overview')).length)
      .toBe(2);
    await expect(focusedPeriod).toHaveAccessibleName(/^2026-10-14 08:45:05/);
    await expect(focusedPeriod).toBeFocused();
    await expect(tooltip.locator('.usage-tooltip-detail').first()).toHaveText(
      '2026-10-14 08:45:05 – 2026-10-14 09:45:05'
    );
    rollTrendForward = false;
    await expect(rows).toHaveCount(mobile ? 61 : 1);
    expect(requests.filter((url) => url.pathname.endsWith('/records')).length).toBe(recordReads);
    await expect(panel.getByRole('button', { name: labels.update, exact: true })).toBeVisible();
    await page.clock.resume();
    if (!mobile) {
      await pager.getByRole('button', { name: 'Page 1', exact: true }).click();
      await expect(rows).toHaveCount(20);
      await panel.getByRole('button', { name: labels.next, exact: true }).click();
    }
    // Change the initial 24-hour filter before selecting it again.
    if (mobile) filteredMobileAppend = Promise.withResolvers<void>();
    for (const [label, duration, overviewReads] of [
      [labels.week, 7 * 86400000, 3],
      [labels.day, 86400000, 4]
    ] as const) {
      const before = requests.length;
      await panel.getByRole('combobox', { name: labels.range, exact: true }).press('Enter');
      await page.getByRole('option', { name: label, exact: true }).click();
      await expect
        .poll(() => requests.filter((url) => url.pathname.endsWith('/overview')).length)
        .toBe(overviewReads);
      await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
      const query = requests.filter((url) => url.pathname.endsWith('/overview')).at(-1)!;
      expect(
        requests
          .slice(before)
          .some(
            (url) =>
              url.pathname.endsWith('/records') &&
              url.searchParams.get('from') === query.searchParams.get('from') &&
              url.searchParams.get('to') === query.searchParams.get('to') &&
              url.searchParams.get('page') === '1'
          )
      ).toBe(true);
      expect(Number(query.searchParams.get('to')) - Number(query.searchParams.get('from'))).toBe(
        duration
      );
    }
    await expect(panel.locator('.overview-cell').first()).toContainText('20');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    if (!mobile) await expect(pager.locator('[aria-current="page"]')).toContainText('1');
    else await expect(rows).toHaveCount(20);
    const retryAppend = pager.getByRole('button');
    if (mobile) {
      failAppend = true;
      filteredMobileAppend?.resolve();
      await pager.scrollIntoViewIfNeeded();
      await expect(retryAppend).toBeVisible();
      await expect(rows).toHaveCount(20);
    }
    failure = true;
    await refreshButton.focus();
    await page.keyboard.press('Enter');
    await expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    await expect(recordsTable.locator('.mar-ui-table__loading')).toHaveCount(0);
    await expect(rows).toHaveCount(20);
    await page.screenshot({ path: testInfo.outputPath('usage-refresh.png') });
    failedRefresh.resolve();
    const failureNotice = page
      .getByRole('alert')
      .filter({ hasText: 'Usage is temporarily unavailable.' });
    await expect(failureNotice).toBeVisible();
    await expect(rows).toHaveCount(20);
    await expect(rows.first()).toContainText('2026-10-14 09:44:04');
    await expect(recordsTable.locator('.mar-ui-table__empty')).toHaveCount(0);
    await expect(pager).toHaveCount(1);
    await expect(refreshButton).toBeEnabled();
    await failureNotice
      .getByRole('button', { name: locale === 'en-US' ? 'Close' : '关闭', exact: true })
      .click();
    await expect(failureNotice).toBeHidden();
    failure = false;
    if (mobile) {
      failAppend = false;
      await expect(retryAppend).toBeVisible();
      await retryAppend.click();
      await expect(rows).toHaveCount(40);
      await expect(retryAppend).toHaveCount(0);
    }
    await refreshButton.click();
    await expect(panel.locator('.overview-cell')).toHaveCount(2);
    await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
    await panel.getByRole('combobox', { name: labels.range, exact: true }).press('Enter');
    await page.getByRole('option', { name: labels.custom, exact: true }).click();
    await expect(panel.locator('.custom-range')).toBeVisible();
    await expect(panel.locator('.custom-range').getByRole('alert')).toHaveCount(0);
    const layout = await panel.locator('.filters').evaluate((element) => {
      const items = Array.from(element.querySelectorAll('.mar-ui-form-item'));
      const range = element.querySelector('.custom-range')!.getBoundingClientRect();
      const time = items[0]!.getBoundingClientRect();
      const runner = items[1]!.getBoundingClientRect();
      return {
        timeWidth: time.width,
        runnerWidth: runner.width,
        rangeTop: range.top,
        runnerBottom: runner.bottom,
        width: range.width,
        formWidth: element.getBoundingClientRect().width,
        maximumWidth: 38 * parseFloat(getComputedStyle(document.documentElement).fontSize)
      };
    });
    expect(Math.abs(layout.timeWidth - layout.runnerWidth)).toBeLessThan(2);
    expect(layout.rangeTop).toBeGreaterThan(layout.runnerBottom);
    expect(layout.width).toBeLessThanOrEqual(Math.min(layout.maximumWidth, layout.formWidth) + 1);
    await expect(page.locator('.mar-message')).toHaveCount(0);
    await panel.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath(`usage-custom-${locale}.png`)
    });
    await panel.locator('.custom-range .mar-ui-date-picker__input').first().click();
    const picker = page.locator('.mar-ui-date-picker__popup:visible');
    await expect(picker).toBeVisible();
    await page.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath(`usage-picker-${locale}.png`)
    });
    const pickerBox = await picker.boundingBox();
    expect(pickerBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await panel.getByRole('heading', { name: labels.title, exact: true }).click();

    const beforeInvalidCategory = requests.length;
    await clickPurpose(purposeNames[1]);
    await expect(panel.locator('.custom-range').getByRole('alert')).toBeVisible();
    await assertSelectedPurpose(purposeNames[0]);
    expect(requests).toHaveLength(beforeInvalidCategory);
    const range = await page.evaluate((now) => {
      const format = (value: number) => {
        const date = new Date(value);
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:00`;
      };
      return { from: format(now - 2 * 86400000), to: format(now - 86400000) };
    }, now);
    const inputs = panel.locator('.custom-range .mar-ui-date-picker__input');
    await inputs.first().fill(range.from);
    await inputs.last().fill(range.to);
    await inputs.last().press('Enter');
    await expect(panel.locator('.custom-range').getByRole('alert')).toHaveCount(0);
    await expect
      .poll(() => {
        const selected = requests.filter((url) => url.pathname.endsWith('/overview')).at(-1)!;
        return Number(selected.searchParams.get('to')) < now;
      })
      .toBe(true);

    await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
    const customQuery = requests.filter((url) => url.pathname.endsWith('/overview')).at(-1)!;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const reads = (kind: string) =>
      requests.filter((url) => url.pathname.endsWith(`/${kind}`)).length;
    await panel.locator('.records .mar-ui-table__disclosure').first().click();
    await expect(panel.locator('.record-detail')).toHaveCount(1);
    const beforeExpanded = { overview: reads('overview'), records: reads('records') };
    await page.clock.fastForward(60_000);
    await expect.poll(() => reads('overview')).toBe(beforeExpanded.overview + 1);
    await expect(panel.getByRole('button', { name: labels.update, exact: true })).toBeVisible();
    await expect(panel.locator('.record-detail')).toHaveCount(1);
    expect(reads('records')).toBe(beforeExpanded.records);
    expect(requests.filter((url) => url.pathname.endsWith('/overview')).at(-1)!.search).toBe(
      customQuery.search
    );

    await panel.getByRole('button', { name: labels.update, exact: true }).click();
    await expect(recordsTable).toHaveAttribute('aria-busy', 'false');
    await page.clock.runFor(500);
    await expect(panel.locator('.record-detail')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: labels.update, exact: true })).toHaveCount(0);
    const beforeBrowsing = { overview: reads('overview'), records: reads('records') };
    await page.clock.fastForward(60_000);
    await expect.poll(() => reads('overview')).toBe(beforeBrowsing.overview + 1);
    await expect.poll(() => reads('records')).toBe(beforeBrowsing.records + 1);
    await expect(panel.getByRole('button', { name: labels.update, exact: true })).toHaveCount(0);
    await expect(panel.locator('header').getByRole('status')).toBeEmpty();
    await page.clock.resume();

    const overviewHeight = await panel
      .locator('.overview')
      .evaluate((el: HTMLElement) => el.offsetHeight);
    categoryTesting = true;
    for (const [purpose, index, tokens] of [
      ['compact', 1, '700'],
      ['prompt_completion', 2, '900'],
      ['memory', 5, '900'],
      ['other', 4, '900']
    ] as const) {
      const label = purposeNames[index]!;
      const before = { overview: reads('overview'), records: reads('records') };
      if (!mobile && purpose === 'compact') await conversation.press('ArrowRight');
      else await clickPurpose(label);
      await assertSelectedPurpose(label);
      if (purpose === 'compact') {
        await expect(panel.locator('.results-pending [role=progressbar]')).toBeVisible();
        await expect(loadingMask).toBeHidden();
        await expect(panel.locator('.overview-total strong')).toHaveText(['—', '—']);
        await expect(filterSelects.first()).toBeVisible();
        await expect(rows).toHaveCount(0);
        expect(
          await panel.locator('.overview').evaluate((el: HTMLElement) => el.offsetHeight)
        ).toBe(overviewHeight);
        const activeRing = panel.locator('.results-pending [role=progressbar] .mar-busy-indicator');
        expect(await activeRing.evaluate((el) => [el.clientWidth, el.clientHeight])).toEqual(
          firstSize
        );
        await expect(activeRing).toBeInViewport({ ratio: 1 });
        const bounds = await activeRing.boundingBox();
        expect(bounds!.y + bounds!.height + 12).toBeLessThan(page.viewportSize()!.height);
        await page.screenshot({ path: testInfo.outputPath('usage-switch.png') });
        purposeGate.resolve();
      }
      if (purpose === 'memory')
        await page.screenshot({ path: testInfo.outputPath('memory-usage.png') });
      await expect.poll(() => reads('overview')).toBe(before.overview + 1);
      await expect.poll(() => reads('records')).toBe(before.records + 1);
      for (const endpoint of ['overview', 'records'])
        expect(
          requests
            .filter((url) => url.pathname.endsWith('/' + endpoint))
            .at(-1)!
            .searchParams.get('purpose')
        ).toBe(purpose);
      await expect(panel.locator('.overview-cell').first()).toContainText(tokens);
      await expect(panel.locator('.overview-cell').last()).toContainText(tokens);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );

    // Exercise both locales on mobile, including the longer English labels at 320px.
    if (!mobile) await page.setViewportSize({ width: 320, height: 844 });
    await expect(categories).toHaveCount(0);
    await expect(purposeSelectBox.getByRole('combobox')).toHaveText(purposeNames[4]);
    await panel.locator('header').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await purposeSelectBox.click();
    const options = page.getByRole('listbox').getByRole('option');
    await expect(options).toHaveText(purposeNames);
    for (const option of await options.all()) {
      await expect(option).toBeInViewport();
      await expect(option).toHaveCSS('font-weight', '400');
      expect(await option.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await page.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath('usage-purpose-mobile-open.png')
    });
  });
}

test('Deployment usage opens on the second system tab and filters by account', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      role: 'ADMIN',
      edition: 'COMMUNITY',
      managementWritable: true
    })
  );
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'COMMUNITY',
      state: 'COMMUNITY',
      reason: null,
      licenseId: null,
      enterpriseName: null,
      expiresAt: null,
      managementWritable: true
    })
  );
  await page.route('**/api/admin/system-status?*', (route) =>
    json(route, {
      enabled: false,
      historyAvailable: false,
      rows: [],
      incidents: [],
      days: 30,
      startDay: '',
      timeZone: 'Asia/Shanghai',
      asOf: Date.now(),
      nodes: 0,
      online: 0,
      reporting: 0
    })
  );
  const calls: URL[] = [];
  const now = Date.UTC(2026, 11, 25, 22);
  const totals = (n: number) => ({
    inputTokens: String(n * 800),
    outputTokens: String(n * 200),
    totalTokens: String(n * 1000),
    requests: String(n),
    completeRequests: String(n),
    partialRequests: '0',
    unknownRequests: '0',
    cacheReadTokens: String(n * 480),
    cacheWriteTokens: '0'
  });
  const accounts = ['alex', 'lin', 'morgan'];
  let denied = false;
  await page.route('**/api/admin/usage/**', (route) => {
    if (denied) return route.fulfill({ status: 403, json: { error: 'ADMIN_REQUIRED' } });
    const url = new URL(route.request().url());
    calls.push(url);
    const id = url.searchParams.get('userId');
    const users = accounts
      .map((label, i) => ({ ...totals([640, 384, 256][i]!), key: String(i + 1), label }))
      .filter((u) => !id || u.key === id);
    if (url.pathname.endsWith('/records'))
      return json(route, {
        records: users.map((u) => ({
          ...totals(1),
          userId: Number(u.key),
          username: u.label,
          recordId: u.key,
          ledgerId: u.key,
          runner: 'mar-agent',
          purpose: 'conversation',
          actualModel: 'Atlas',
          endedAt: now - Number(u.key) * 60000,
          state: 'succeeded',
          agentRole: 'root',
          coverage: 'request',
          mode: 'work'
        })),
        total: String(users.length),
        page: 1,
        nextCursor: null
      });
    const n = users.reduce((sum, u) => sum + Number(u.requests), 0);
    const weights = [3, 4, 8, 6, 10, 9, 6, 4, 3, 7, 8, 9, 6, 3, 4, 2, 1, 1, 1, 0, 1, 1, 2, 1];
    const buckets = weights.map((v, i) => ({
      ...totals(Math.round((v * n) / 100)),
      from: now - (24 - i) * 3600000,
      to: now - (23 - i) * 3600000
    }));
    return json(route, {
      asOf: now,
      availableFrom: now - 90 * 86400000,
      firstRecordedAt: now - 86400000,
      lastReceivedAt: now,
      last24Hours: totals(1280),
      last7Days: totals(8420),
      selected: totals(n),
      coverage: 'observed-only',
      users,
      buckets,
      runners: [{ ...totals(n), key: 'mar-agent', label: 'MAR Agent' }],
      models: [
        { ...totals(n * 0.75), key: 'atlas', label: 'Atlas' },
        { ...totals(n * 0.25), key: 'nova', label: 'Nova' }
      ]
    });
  });
  await page.setViewportSize({ width: 1440, height: 1080 });
  await page.goto('/console?view=management&management=system');
  const tabs = page.locator('.system-information').getByRole('tab');
  await expect(tabs).toHaveText(['运行状态', '用量统计', '版本与授权']);
  expect(calls).toHaveLength(0);
  await tabs.nth(1).click();
  const panel = page.getByTestId('usage-statistics');
  await expect(panel.locator('.records')).toContainText('morgan');
  await expect(panel.locator('.distributions')).toContainText('按用户');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1080 : 844 });
    await expect(panel.locator('.usage-purpose-select')).toHaveCount(width === 1440 ? 0 : 1);
    await expect(panel.locator('.records')).toContainText('morgan');
    await expect(panel.locator('.trend')).toBeVisible();
    expect(
      await page.locator('.system-information').evaluate((el) => el.scrollWidth - el.clientWidth)
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath(`deployment-${width}.png`)
    });
    if (width === 1440) {
      for (const selector of ['.filter-selects', '.distributions']) {
        expect(
          await panel
            .locator(selector)
            .evaluate(
              (el) =>
                new Set([...el.children].map((child) => child.getBoundingClientRect().top)).size
            )
        ).toBe(1);
      }
      await panel.locator('.records').scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('ranking.png') });
      await page.locator('.system-information').evaluate((el) => (el.scrollTop = 0));
    }
  }
  await page.setViewportSize({ width: 1440, height: 1080 });
  await expect(panel.locator('.usage-purpose-scroll')).toBeVisible();
  await expect(panel.locator('.records')).toContainText('morgan');
  await panel.getByRole('combobox', { name: '用户', exact: true }).click();
  await page.getByRole('option', { name: 'lin', exact: true }).click();
  await expect(panel.locator('.records')).toContainText('lin');
  await expect(panel.locator('.records')).not.toContainText('morgan');
  await expect(panel.locator('.distributions')).not.toContainText('alex');
  for (const kind of ['records', 'overview'])
    expect(
      calls.some((u) => u.pathname.endsWith('/' + kind) && u.searchParams.get('userId') === '2')
    ).toBe(true);
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });
  denied = true;
  await refresh.click();
  await expect(panel.locator('.distributions')).toHaveCount(0);
  await expect(panel).not.toContainText('lin');
  await expect(panel).not.toContainText('842万');
  denied = false;
  await refresh.click();
  await expect(panel.locator('.records')).toContainText('lin');
  await tabs.last().click();
  await expect(panel).toHaveCount(0);
});
