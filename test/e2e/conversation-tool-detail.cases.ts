import {
  fixture,
  expectUnclippedDetail,
  openWebCall
} from './support/conversation-tool-detail-fixture.js';
import { readCopiedText, grantClipboardPermissions } from './support/clipboard.js';
import { expect, test, type Locator } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

test('sent notices stay outside folded work without unread state or raw tool rows', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&sent-notices&locale=zh-CN&theme=dark`
  );
  const notices = page.locator('.sent-notification');
  await expect(notices).toHaveCount(3);
  const heading = page.locator('.process-heading');
  if ((await heading.getAttribute('aria-expanded')) === 'true') await heading.click();
  await expect(notices.first()).toBeVisible();
  await expect(notices.first()).toContainText('请留意');
  await expect(notices.first()).toContainText('Review scope');
  await expect(notices.nth(1)).toContainText('紧急');
  await expect(notices.last()).toContainText('通知');
  const checkTagColors = async () => {
    const tags = notices.locator('.mar-ui-tag');
    await expect(tags.first()).toHaveAttribute('data-type', 'warning');
    await expect(tags.nth(1)).toHaveAttribute('data-type', 'danger');
    const neutral = tags.last();
    await expect(neutral).toHaveCSS('border-top-width', '0px');
    const expected = await neutral.evaluate((element) => {
      const swatch = document.createElement('span');
      swatch.style.color = 'var(--mar-text-secondary)';
      swatch.style.backgroundColor = 'color-mix(in srgb, currentColor 11%, transparent)';
      element.after(swatch);
      const { color, backgroundColor } = getComputedStyle(swatch);
      swatch.remove();
      return { color, backgroundColor };
    });
    await expect(neutral).toHaveCSS('color', expected.color);
    await expect(neutral).toHaveCSS('background-color', expected.backgroundColor);
  };
  await checkTagColors();
  await expect(notices.last()).toContainText('Branch 2 <b>review</b>');
  expect(
    await notices.evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth))
  ).toBe(true);
  await heading.click();
  await expect(page.locator('.tool-group')).toHaveCount(0);
  await page.reload();
  await expect(notices).toHaveCount(3);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${fixture.url}conversation-tool-detail.html?timeline&sent-notices&locale=en-US`);
  await expect(notices.first()).toContainText('Attention');
  await expect(notices.nth(1)).toContainText('Urgent');
  await expect(notices.last()).toContainText('Notification');
  await checkTagColors();
  expect(
    await notices.evaluateAll((nodes) => {
      const limit = 36 * parseFloat(getComputedStyle(document.documentElement).fontSize);
      return nodes.every((node) => node.getBoundingClientRect().width <= limit);
    })
  ).toBe(true);
});
test('standalone tool detail loads its own shared presentation', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto(`${fixture.url}isolated-tool-detail.html`);
  const detail = page.locator('.tool-detail.mar-conversation-detail-body');
  await expect(detail).toContainText('Inspection output');
  const meta = detail.locator('.tool-detail-meta').first();
  await expect(meta).toHaveCSS('white-space', 'pre-wrap');
  await expect(meta).toHaveCSS('overflow-wrap', 'anywhere');
  const [padding, rootSize] = await detail.evaluate((element) => [
    parseFloat(getComputedStyle(element).paddingTop),
    parseFloat(getComputedStyle(document.documentElement).fontSize)
  ]);
  expect(padding).toBeCloseTo(rootSize! * 0.625, 1);
  expect(requests.some((url) => url.includes('ConversationTimeline.vue'))).toBe(false);
});
test('splits live and reopened work at compaction without creating an empty manual process', async ({
  page
}) => {
  const url = `${fixture.url}conversation-tool-detail.html?timeline&compact-probe=`;
  await page.goto(`${url}live`);
  const process = page.locator('[data-process-id="compact-work"]');
  const tail = page.locator('[data-process-id="compact-tail"]');
  const automatic = page.locator('[data-entry-key="compact-session:automatic-compact"]');
  const manual = page.locator('[data-entry-key="compact-session:manual-compact"]');
  const expectInstalled = async () => {
    await expect(page.locator('[data-process-id]')).toHaveCount(2);
    await expect(automatic).toBeVisible();
    await expect(manual).toBeVisible();
    for (const [block, text] of [
      [process, 'Work started'],
      [tail, 'Work continued']
    ] as const) {
      const heading = block.locator('.process-heading');
      if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
      await expect(block.locator(automatic)).toHaveCount(0);
      await expect(block.locator(manual)).toHaveCount(0);
      await expect(block.locator('.reasoning-group summary')).toContainText(text);
      await heading.click();
      await expect(automatic).toBeVisible();
    }
    await expect(automatic).toHaveText(await manual.innerText());
    return await automatic.innerText();
  };
  await expect(automatic).toBeVisible();
  await expect(automatic).toContainText('Compacting');
  await expect(page.locator('[data-process-id]')).toHaveCount(1);
  await page.getByTestId('finish-compact').click();
  const live = await expectInstalled();
  await page.goto(`${url}history`);
  expect(await expectInstalled()).toBe(live);
  await page.reload();
  expect(await expectInstalled()).toBe(live);
});
for (const [width, theme, locale] of [
  [1280, 'daylight', 'en-US'],
  [390, 'dark', 'en-US'],
  [1280, 'dark', 'zh-CN'],
  [390, 'daylight', 'zh-CN']
] as const) {
  test(`file and Agent lists share compact rows at ${width}px in ${locale}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await grantClipboardPermissions(page.context());
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&list-layout&theme=${theme}&locale=${locale}`
    );
    const process = page.locator('[data-process-id="process"]');
    await process.locator('.process-heading').click();
    await process.locator('.conversation-file-change-details > summary').click();
    const agentGroup = process.locator('.subagent-group');
    await expect(agentGroup.locator('.conversation-group-preview')).toHaveText('list tree');
    await agentGroup.locator('.conversation-record-group > summary').click();
    await expect(agentGroup.locator('.conversation-tool-detail > summary')).toContainText(
      'list tree'
    );
    await agentGroup.locator('.conversation-tool-detail > summary').click();
    const files = process.locator('.conversation-file-change-list');
    const agents = process.locator('.agent-detail .mar-conversation-detail-list');
    await expect(agents.locator('li')).toHaveCount(3);
    await expect(agents).toContainText('Review native tool details');
    await expect(agents.locator('a, button')).toHaveCount(0);
    {
      const list = agents;
      const title = locale === 'en-US' ? 'Agents' : 'Agent 列表';
      const layout = await list.evaluate((listElement) => {
        const element = listElement.closest('.mar-conversation-detail-body')!;
        const label = element.querySelector('.conversation-list-heading')!;
        const frame = element.getBoundingClientRect();
        const heading = label.getBoundingClientRect();
        const copy = element.querySelector('.tool-detail-copy')!.getBoundingClientRect();
        const rows = listElement.getBoundingClientRect();
        return {
          title: label.textContent?.trim(),
          centerOffset: Math.abs(heading.y + heading.height / 2 - copy.y - copy.height / 2),
          belowHeader: rows.top >= Math.max(copy.bottom, heading.bottom),
          insetDifference: Math.abs(rows.left - frame.left - (frame.right - rows.right))
        };
      });
      expect(layout.title).toBe(title);
      expect(layout.centerOffset).toBeLessThan(1);
      expect(layout.belowHeader).toBe(true);
      expect(layout.insetDifference).toBeLessThan(1);
      await expect(list.getByRole('checkbox')).toHaveCount(0);
      const muted = await list.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-text-secondary)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      for (const row of await list.locator('li').all()) {
        const bullet = row.locator('.mar-conversation-list-bullet');
        await expect(bullet).toHaveCount(1);
        await expect(bullet).toHaveAttribute('aria-hidden', 'true');
        await expect(bullet).toHaveJSProperty('tabIndex', -1);
        await expect(bullet).toHaveCSS('width', '3px');
        await expect(bullet).toHaveCSS('height', '3px');
        await expect(bullet).toHaveCSS('background-color', muted);
        await expect(bullet).toHaveCSS('pointer-events', 'none');
        await expect(row.locator('.mar-conversation-list-leading > svg')).toHaveCount(0);
        await expect(row).toHaveCSS('border-bottom-width', '0px');
        const alignment = await row.evaluate((element) => {
          const bullet = element
            .querySelector('.mar-conversation-list-bullet')!
            .getBoundingClientRect();
          const label = element.querySelector('.agent-markdown, .agent-list-title')!;
          const text = label.getBoundingClientRect();
          const firstLineCenter = text.top + parseFloat(getComputedStyle(label).lineHeight) / 2;
          const status = element
            .querySelector('.mar-conversation-list-marker')!
            .getBoundingClientRect();
          return {
            precedesText: bullet.right <= text.left,
            offset: Math.abs(bullet.y + bullet.height / 2 - firstLineCenter),
            statusOffset: Math.abs(bullet.y + bullet.height / 2 - status.y - status.height / 2)
          };
        });
        expect(alignment.precedesText).toBe(true);
        expect(alignment.offset).toBeLessThan(1);
        expect(alignment.statusOffset).toBeLessThan(1);
      }
    }
    const fileDetail = process.locator(
      '.conversation-file-change-details .conversation-content-detail'
    );
    const agentDetail = agentGroup.locator('.conversation-list-detail');
    const copy = agentDetail.getByRole('button', {
      name: locale === 'en-US' ? 'Copy public record' : '复制公开记录',
      exact: true
    });
    await expect(copy).toHaveCount(1);
    await expect(copy).toBeVisible();
    // Measure both edges in one frame while ancestor disclosures may still be settling.
    const insets = await agentDetail.evaluate((detail) => {
      const frame = detail.getBoundingClientRect();
      const action = detail.querySelector('.tool-detail-copy')!.getBoundingClientRect();
      return { right: frame.right - action.right, top: action.top - frame.top };
    });
    expect(insets.right).toBeGreaterThanOrEqual(0);
    const copyInset = await page.evaluate(
      () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.5
    );
    expect(insets.right).toBeCloseTo(copyInset, 0);
    expect(insets.top).toBeCloseTo(copyInset, 0);
    await expect(files.locator('li')).toHaveCount(6);
    const runningStatus = agents.locator('li').first().locator('.mar-conversation-list-marker');
    const idleStatus = agents.locator('li').nth(1).locator('.mar-conversation-list-marker');
    const completedStatus = agents.locator('li').nth(2).locator('.mar-conversation-list-marker');
    const [agentGreen, neutral] = await agents.evaluate((element) => {
      const style = getComputedStyle(element);
      return ['--mar-control-color-success', '--mar-text-secondary'].map((token) =>
        style.getPropertyValue(token).trim()
      );
    });
    const markerColor = (marker: Locator) =>
      marker.evaluate((element) => getComputedStyle(element).color).then(resolvedColorToHex);
    expect(await markerColor(runningStatus)).toBe(agentGreen);
    expect(await markerColor(idleStatus)).toBe(neutral);
    await expect(completedStatus).toHaveCSS(
      'color',
      await idleStatus.evaluate((element) => getComputedStyle(element).color)
    );
    await expect(files.locator('.conversation-file-change-status')).toHaveText(
      locale === 'en-US'
        ? ['Added', 'Modified', 'Deleted', 'Renamed', 'Copied', 'Type changed']
        : ['新增', '修改', '删除', '重命名', '复制', '类型变更']
    );
    await expect(agents).toHaveCSS(
      'row-gap',
      await files.evaluate((element) => getComputedStyle(element).rowGap)
    );
    await expect(agents).toHaveCSS('border-top-width', '0px');
    for (const row of await agents.locator('li').all())
      await expect(row).toHaveCSS('border-bottom-width', '0px');
    for (const list of [files, agents]) {
      await expect(list).toHaveCSS('font-size', '12px');
      await expect(list).toHaveCSS('font-weight', '400');
      const markers = list.locator('.mar-conversation-list-marker');
      const sizes = await markers.evaluateAll((elements) =>
        elements.map((element) => ({
          width: element.getBoundingClientRect().width,
          clipped: element.scrollWidth > element.clientWidth + 1,
          weight: getComputedStyle(element).fontWeight
        }))
      );
      expect(sizes.every((size) => size.weight === '400')).toBe(true);
      expect(sizes.some((size) => size.clipped)).toBe(false);
      if (list !== files) {
        const rows = await list.locator('li').evaluateAll((elements) =>
          elements.map((element) => {
            const marker = element
              .querySelector('.mar-conversation-list-marker')!
              .getBoundingClientRect();
            const body = element.querySelector('.mar-conversation-list-content')!;
            const content = body.getBoundingClientRect();
            const firstLineCenter = content.top + parseFloat(getComputedStyle(body).lineHeight) / 2;
            return {
              right: marker.right,
              followsContent: marker.left >= content.right,
              center: Math.abs(marker.y + marker.height / 2 - firstLineCenter)
            };
          })
        );
        expect(rows.every((row) => row.followsContent && row.center < 1)).toBe(true);
        expect(rows.every((row) => Math.abs(row.right - rows[0]!.right) < 0.5)).toBe(true);
      }
      const bounds = await list.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await expect
        .poll(() => list.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
        .toBe(true);
    }
    await expect(fileDetail.locator('button')).toHaveCount(6);
    await expect(fileDetail.locator('.tool-detail-copy')).toHaveCount(0);
    await expect(process.locator('.tool-detail-copy')).toHaveCount(1);
    const agentTitle = agents.locator('.agent-list-title').nth(1);
    const fullTitle =
      'Check regression coverage: ' + 'Desktop, mobile, clipboard and keyboard checks. '.repeat(4);
    await expect(agentTitle).toHaveText(fullTitle);
    await expect(agentTitle).toHaveCSS('text-overflow', 'ellipsis');
    expect(await agentTitle.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true
    );
    await agentTitle.scrollIntoViewIfNeeded();
    await expect(agentTitle).toBeInViewport();
    await page.mouse.move(0, 0);
    await agentTitle.hover();
    await expect(page.getByRole('tooltip')).toHaveText(fullTitle);
    await copy.click();
    await expect(page.getByTestId('copied')).toContainText(fullTitle);
    await page.mouse.move(0, 0);
    await process.screenshot({
      path: testInfo.outputPath(`agent-file-lists-${width}-${locale}.png`)
    });
  });
}
for (const [width, theme] of [
  [1280, 'daylight'],
  [390, 'dark']
] as const) {
  test(`file-change cards retain paths, distinct changes and navigation without copy at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&list-layout&file-cards&theme=${theme}`
    );
    const process = page.locator('[data-process-id="process"]');
    await process.locator('.process-heading').click();
    const files = process.locator('.conversation-file-change-details');
    const heading = files.locator(':scope > summary');
    await expect(files.locator('.conversation-file-change-list')).toHaveCount(0);
    await heading.click();
    const rows = files.locator('li');
    await expect(rows).toHaveCount(5);
    const longFileName = `conversation-tool-detail-fixture-${'long-name-'.repeat(12)}preview.vue`;
    const longFilePath = `C:\\workspace\\packages\\web-core\\test\\e2e\\${longFileName}`;
    const centers = await rows.evaluateAll((elements) =>
      elements.flatMap((row) => {
        const file = row.querySelector('.conversation-file-change-button')!.getBoundingClientRect();
        return [
          ...row.querySelectorAll(
            '.conversation-file-change-status, .conversation-file-change-stats'
          )
        ]
          .filter((element) => element.textContent!.trim().length > 0)
          .map((element) => {
            const bounds = element.getBoundingClientRect();
            return Math.abs(bounds.y + bounds.height / 2 - file.y - file.height / 2);
          });
      })
    );
    expect(centers.every((difference) => difference < 1)).toBe(true);
    await expect(
      files.getByRole('button', { name: 'Copy public record', exact: true })
    ).toHaveCount(0);
    await expect(rows.locator('.conversation-file-change-name')).toHaveText([
      'pelican.svg',
      'preview.ts',
      'preview.ts',
      longFileName,
      'pelican.png'
    ]);
    await expect(rows.locator('.file-type-icon')).toHaveCount(5);
    await expect(rows.locator('.conversation-file-change-path')).toHaveText([
      'assets/illustrations/pelican.svg',
      'src/preview.ts',
      'src/preview.ts',
      longFilePath,
      'assets/illustrations/line\nbreak/pelican.png'
    ]);
    await expect(rows.first().locator('.change-additions')).toHaveText('+144');
    await expect(rows.first().locator('.change-deletions')).toHaveText('-0');
    await expect(rows.nth(3).locator('.conversation-file-change-stats')).toBeEmpty();
    for (const selector of ['.conversation-file-change-name', '.conversation-file-change-path']) {
      const text = rows.nth(3).locator(selector);
      await expect(text).toHaveCSS('white-space', 'nowrap');
      await expect(text).toHaveCSS('text-overflow', 'ellipsis');
      const geometry = await text.evaluate((element) => ({
        clipped: element.scrollWidth > element.clientWidth + 1,
        height: element.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(element).lineHeight)
      }));
      expect(geometry.clipped).toBe(true);
      expect(geometry.height).toBeCloseTo(geometry.lineHeight, 0);
    }
    await expect(rows.nth(4).locator('.conversation-file-change-note')).toBeVisible();
    for (const index of [0, 1, 2]) {
      await rows.nth(index).getByRole('button').click();
      await expect(page.getByTestId('opened-change')).toHaveText(
        `00000000-0000-4000-8000-00000000000${index}`
      );
    }
    await expect(page.getByTestId('opened-file')).toBeEmpty();
    await rows.nth(3).getByRole('button').click();
    await expect(page.getByTestId('opened-file')).toHaveText(JSON.stringify([longFilePath, false]));
    await rows
      .nth(3)
      .getByRole('button')
      .click({ modifiers: ['Control'] });
    await expect(page.getByTestId('opened-file')).toHaveText(JSON.stringify([longFilePath, true]));
    await page.mouse.move(0, 0);
    await rows.nth(3).getByRole('button').hover();
    await expect(page.getByRole('tooltip')).toContainText(longFilePath);
    await rows.nth(4).getByRole('button').click();
    await expect(page.getByTestId('opened-file')).toHaveText(
      JSON.stringify(['assets/illustrations/line\nbreak/pelican.png', false])
    );
    const firstFile = rows.first().getByRole('button');
    await firstFile.press('Enter');
    await expect(page.getByTestId('opened-change')).toHaveText(
      '00000000-0000-4000-8000-000000000000'
    );
    await expect(firstFile).toBeFocused();
    await expect(firstFile).toHaveCSS('outline-style', 'solid');
    const name = rows.first().locator('.conversation-file-change-name');
    const path = rows.first().locator('.conversation-file-change-path');
    await expect(name).toHaveCSS('font-size', '12px');
    await expect(name).toHaveCSS('font-weight', '400');
    const colors = await files.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      probe.style.color = 'var(--mar-text-secondary)';
      const name = getComputedStyle(probe).color;
      probe.style.color = 'var(--mar-text-muted)';
      const path = getComputedStyle(probe).color;
      probe.remove();
      return { name, path };
    });
    await expect(name).toHaveCSS('color', colors.name);
    await expect(path).toHaveCSS('color', colors.path);
    const positions = await rows.first().evaluate((row) => {
      const name = row.querySelector('.conversation-file-change-name')!.getBoundingClientRect();
      const path = row.querySelector('.conversation-file-change-path')!.getBoundingClientRect();
      return { nameX: name.x, pathX: path.x, nameBottom: name.bottom, pathY: path.y };
    });
    expect(positions.nameX).toBeCloseTo(positions.pathX, 0);
    expect(positions.pathY).toBeGreaterThanOrEqual(positions.nameBottom);
    await expectUnclippedDetail(files);
    await expect
      .poll(() => files.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.mouse.move(0, 0);
    await files.screenshot({
      path: testInfo.outputPath(`file-changes-final-${width}-${theme}.png`)
    });
    await heading.click();
    await expect(files.locator('li')).toHaveCount(0);
    await heading.click();
    await expect(files.locator('li')).toHaveCount(5);
  });
}
for (const [width, theme] of [
  [1280, 'dark'],
  [390, 'daylight']
] as const) {
  test(`unified list design at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&list-layout&list-design&theme=${theme}`
    );
    const process = page.locator('[data-process-id="process"]');
    await process.locator('.process-heading').click();
    await process.locator('.conversation-file-change-details > summary').click();
    const agents = process.locator('.subagent-group');
    await agents.locator('.conversation-record-group > summary').click();
    await agents.locator('.conversation-tool-detail > summary').click();
    await expect(process.locator('.mar-conversation-detail-list')).toHaveCount(2);
    await expect(process.locator('.tool-detail-copy')).toHaveCount(1);
    await process.screenshot({ path: testInfo.outputPath(`unified-lists-${width}-${theme}.png`) });
  });
}
for (const [width, theme] of [
  [1280, 'daylight'],
  [390, 'dark']
] as const) {
  test(`detail edges use container padding without losing section gaps at ${width}px ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&spacing-probe&theme=${theme}`
    );
    const probe = page.getByTestId('spacing-probe');
    const tools = probe.locator('.tool-content');
    await expect(probe.locator('.generic-detail')).toHaveCount(3);
    await expect(probe.locator('.execution-detail')).toHaveCount(3);
    await expect(probe.locator('.skill-detail')).toHaveCount(2);
    await expect(probe.locator('.web-detail')).toHaveCount(2);
    await expect(probe.locator('.compact-detail')).toHaveCount(2);
    await expect(probe.getByTestId('spacing-execution-error')).toContainText('EXEC_FAILED');
    await expect(probe.getByTestId('spacing-skill-error')).toContainText('SKILL_FAILED');
    for (const root of await tools.all()) {
      const edges = await root.evaluate((element) => ({
        name: element.parentElement?.closest('[data-testid]')?.getAttribute('data-testid'),
        top: parseFloat(getComputedStyle(element.firstElementChild!).marginTop),
        bottom: parseFloat(getComputedStyle(element.lastElementChild!).marginBottom)
      }));
      expect.soft(edges.top, `${edges.name} first content margin`).toBe(0);
      expect.soft(edges.bottom, `${edges.name} last content margin`).toBe(0);
    }
    const sectionGap = await probe
      .getByTestId('spacing-generic-sections')
      .locator('.tool-content-section')
      .last()
      .evaluate((element) => parseFloat(getComputedStyle(element).marginTop));
    expect(sectionGap).toBeGreaterThan(0);
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const closed = page.locator('.conversation-timeline details:not([open]) > summary');
    for (let i = 0; i < 40 && (await closed.count()); i++) await closed.first().click();
    await expect(closed).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    const contents = page.locator('.conversation-content-detail');
    await expect(page.locator('.conversation-file-change-list')).toHaveCount(2);
    await expect(contents).toHaveCount(5);
    for (const root of await contents.all()) {
      const edges = await root.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const content = Array.from(element.children).filter(
          (child) => getComputedStyle(child).position !== 'absolute'
        );
        const first = content[0]!;
        const last = content.at(-1)!;
        const style = getComputedStyle(element);
        return {
          name: element.textContent,
          top: first.getBoundingClientRect().top - bounds.top,
          bottom: bounds.bottom - last.getBoundingClientRect().bottom,
          paddingTop: parseFloat(style.paddingTop),
          paddingBottom: parseFloat(style.paddingBottom)
        };
      });
      expect
        .soft(Math.abs(edges.top - edges.paddingTop), `${edges.name} top padding`)
        .toBeLessThan(1);
      expect
        .soft(Math.abs(edges.bottom - edges.paddingBottom), `${edges.name} bottom padding`)
        .toBeLessThan(1);
    }
    const plans = page.locator('.plan-step-list');
    await expect(plans).toHaveCount(2);
    const stepsOnly = page.locator('.conversation-item.plan').filter({ hasText: 'Only step' });
    await expect(stepsOnly.locator('summary .conversation-record-meta')).toHaveText(/^1 /);
    await expect(stepsOnly.locator('.conversation-content-detail')).toHaveText('Only step');
    await expect(
      page.locator('.conversation-item.plan').filter({ hasText: 'Following step' })
    ).toContainText('Plan introduction');
    const followingSteps = plans.filter({ hasText: 'Following step' });
    expect(
      await followingSteps.evaluate((element) => parseFloat(getComputedStyle(element).marginTop))
    ).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await page.screenshot({
      path: testInfo.outputPath(`detail-edges-${width}.png`),
      fullPage: true
    });
  });
}
test('updates a conditional fallback slot and does not schedule copy feedback after unmount', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-tool-detail.html?lifecycle-probe&locale=en-US`);
  const probe = page.getByTestId('lifecycle-probe');
  const detail = probe.getByTestId('lifecycle-detail').locator('.tool-detail');
  await expect(detail).not.toHaveClass(/mar-conversation-detail-body/);
  await probe.getByTestId('toggle-slot').click();
  await expect(detail).toHaveClass(/mar-conversation-detail-body/);
  await expect(probe.getByTestId('lifecycle-slot')).toHaveText('Slot content');
  await probe.getByTestId('toggle-slot').click();
  await expect(detail).not.toHaveClass(/mar-conversation-detail-body/);
  await expect(probe.getByTestId('lifecycle-slot')).toHaveCount(0);

  await detail.getByRole('button', { name: 'Copy public record' }).click();
  await expect(probe.getByTestId('copy-pending')).toHaveText('true');
  await probe.getByTestId('unmount-detail').click();
  await expect(detail).toHaveCount(0);
  await page.evaluate(() => {
    const original = window.setTimeout;
    const feedback = Object.assign(window, { feedbackTimers: 0 });
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 500) feedback.feedbackTimers++;
      return original(handler, timeout, ...args);
    }) as typeof window.setTimeout;
  });
  await probe.getByTestId('resolve-copy').click();
  await expect(probe.getByTestId('copy-completed')).toHaveText('true');
  expect(
    await page.evaluate(() => (window as Window & { feedbackTimers?: number }).feedbackTimers)
  ).toBe(0);
});
test('does not acknowledge a single skill copy on a newly merged row', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&unified&detail-layout&lifecycle-probe&locale=en-US`
  );
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const skill = page.locator('[data-tool-presentation="SKILL"]');
  await skill.locator('> summary').click();
  const copy = skill.locator('.tool-detail-copy');
  await copy.click();
  await expect(page.getByTestId('copy-pending')).toHaveText('true');
  await page.getByTestId('load-skills').click();
  await expect(skill.locator('.skill-detail')).toHaveCount(3);
  await page.getByTestId('resolve-copy').click();
  await expect(page.getByTestId('copy-completed')).toHaveText('true');
  expect(await copy.getAttribute('aria-label')).toBe('Copy public record');
});
test('updates fixed labels in the mounted detail without changing raw text or expansion', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-tool-detail.html?lifecycle-probe&locale=en-US`);
  const detail = page.getByTestId('locale-detail').locator('.tool-detail');
  const input = '  input stays\n  unchanged\n';
  const output = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  expect(
    await detail.locator('pre').evaluateAll((nodes) => nodes.map((node) => node.textContent))
  ).toEqual([input, output]);
  await expect(detail).toContainText('Input:');
  await expect(detail).toContainText('Output:');
  await detail.getByRole('button', { name: 'Show more' }).click();
  await expect(detail.getByRole('button', { name: 'Show less' })).toBeVisible();
  await detail.evaluate((element) => {
    (window as Window & { originalDetail?: Element }).originalDetail = element;
  });
  await page.getByTestId('switch-locale').click();
  expect(
    await detail.evaluate(
      (element) => element === (window as Window & { originalDetail?: Element }).originalDetail
    )
  ).toBe(true);
  await expect(detail).toContainText('输入:');
  await expect(detail).toContainText('输出:');
  expect(
    await detail.locator('pre').evaluateAll((nodes) => nodes.map((node) => node.textContent))
  ).toEqual([input, output]);
  await expect(detail.getByRole('button', { name: '收起' })).toBeVisible();
});
for (const { width, theme, locale } of [
  { width: 1280, theme: 'daylight', locale: 'en-US' },
  { width: 390, theme: 'dark', locale: 'zh-CN' }
]) {
  test(`compact and generic tool details remain readable at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await grantClipboardPermissions(page.context());
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&compact-tools&theme=${theme}&locale=${locale}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    for (const group of await page
      .locator('details.conversation-record-group:not([data-tool-presentation]) > summary')
      .all())
      if (!(await group.locator('..').evaluate((element) => (element as HTMLDetailsElement).open)))
        await group.click();
    const sleep = page.locator('[data-tool-presentation="SLEEP"]');
    await sleep.locator('> summary').click();
    const sleepBody = sleep.locator('.compact-detail');
    await expect(sleepBody).toContainText('sleep');
    await expect(sleepBody).toContainText('800');
    await expect(sleepBody).not.toContainText('raw input for copying');
    await sleepBody.scrollIntoViewIfNeeded();
    await expectUnclippedDetail(sleepBody);
    const sleepBounds = await sleep.locator('.mar-conversation-detail-body').boundingBox();
    for (const [name, expected] of [
      ['tool_search', 'tools <query>'],
      ['view_image', '/fixture/example.png']
    ] as const) {
      const row = page
        .locator('details.conversation-tool-detail')
        .filter({ hasText: name })
        .first();
      await row.locator('> summary').click();
      const body = row.locator('.compact-detail');
      const bounds = await row.locator('.mar-conversation-detail-body').boundingBox();
      expect(Math.abs(bounds!.x - sleepBounds!.x)).toBeLessThan(1);
      await expect(body).toContainText(expected);
      await expect(body).not.toContainText('raw input for copying');
      const meta = body.locator('.tool-detail-meta').first();
      await expect(meta).toHaveCSS('font-weight', '400');
      await expect(meta).toHaveCSS('font-size', '12px');
      const visibleDetail = name === 'tool_search' ? row.locator('.detail-preview-window') : body;
      await visibleDetail.scrollIntoViewIfNeeded();
      await expectUnclippedDetail(visibleDetail);
      if (name === 'view_image') {
        await expect(body.locator('img')).toHaveCount(0);
        await expect(body).toContainText('image/png · 800 × 600');
        await expect(body).toContainText(locale === 'en-US' ? 'Source size' : '原始尺寸');
        await expect(body).toContainText('1600 × 1200');
        await expect(body).not.toContainText(/Image preview unavailable|图片预览不可用/);
      }
      if (name === 'tool_search') {
        const more = row.getByRole('button', { name: /Show more|展开更多/ });
        await expect(more).toBeVisible();
        await row.getByRole('button', { name: /Copy public record|复制公开记录/ }).click();
        const copied = JSON.parse(await readCopiedText(page));
        expect(copied.payload.inputSummary).toBe('raw input for copying');
        expect(copied.payload.toolPresentation.tools).toHaveLength(20);
        await more.click();
        await expect(row.getByRole('button', { name: /Show less|收起/ })).toBeVisible();
        await row.locator('> summary').click();
        await expect(row.locator('.compact-detail')).toHaveCount(0);
        await row.locator('> summary').click();
        await expect(row.getByRole('button', { name: /Show more|展开更多/ })).toBeVisible();
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await page.screenshot({
      path: testInfo.outputPath(`compact-details-${width}-${theme}.png`),
      fullPage: true
    });
    await process.click();
    await expect(page.locator('.compact-detail')).toHaveCount(0);
    await page.goto(`${fixture.url}conversation-tool-detail.html?theme=${theme}&locale=${locale}`);
    const generic = page.getByTestId('generic');
    await generic.locator('> summary').click();
    await expect(generic.locator('.generic-detail')).toContainText('Partial inspection output');
    await expect(generic.locator('.generic-detail')).toContainText('INSPECTION_FAILED');
    await generic.scrollIntoViewIfNeeded();
    await expectUnclippedDetail(generic.locator('.generic-detail'));
    await page.screenshot({
      path: testInfo.outputPath(`generic-details-${width}-${theme}.png`),
      fullPage: true
    });
  });
}
for (const variant of [
  { width: 1280, theme: 'daylight', locale: 'en-US', more: 'Show more', less: 'Show less' },
  { width: 390, theme: 'dark', locale: 'zh-CN', more: '展开更多', less: '收起' }
]) {
  test(`previews the complete detail area by height at ${variant.width}px`, async ({
    page
  }, testInfo) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.setViewportSize({ width: variant.width, height: 900 });
    await grantClipboardPermissions(page.context());
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline=1&unified=1&updates=1&read-association=1&preview=1&theme=${variant.theme}&locale=${variant.locale}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const read = page.locator('[data-tool-presentation="READ"]');
    await read.locator('> summary').click();
    const file = read.locator('.conversation-tool-detail');
    await file.locator('> summary').click();
    const preview = file.locator('.detail-preview-window');
    const more = file.getByRole('button', { name: variant.more, exact: true });
    await expect(more).toBeVisible();
    await expect(more.locator('svg')).toHaveCount(1);
    await expect(more).toHaveCSS('border-top-width', '0px');
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const toggleColor = await more.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-secondary)';
      element.append(probe);
      const rest = getComputedStyle(probe).color;
      probe.style.color = 'var(--mar-text-primary)';
      const hover = getComputedStyle(probe).color;
      probe.style.color = 'var(--mar-control-focus)';
      const focus = getComputedStyle(probe).color;
      probe.remove();
      return { rest, hover, focus };
    });
    await expect(more).toHaveCSS('color', toggleColor.rest);
    const collapsedIcon = await more
      .locator('svg')
      .evaluate((element) => getComputedStyle(element).transform);
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(file.locator('pre')).toContainText('Returned line 40');
    await expect(file.locator('pre')).not.toContainText('[Truncated]');
    const heights = await preview.evaluate((element) => ({
      visible: element.getBoundingClientRect().height,
      full: element.firstElementChild!.getBoundingClientRect().height,
      limit: parseFloat(getComputedStyle(element).lineHeight) * 12
    }));
    expect(heights.visible).toBeLessThanOrEqual(heights.limit + 1);
    expect(heights.full).toBeGreaterThan(heights.visible);
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.screenshot({
      path: testInfo.outputPath(`detail-preview-${variant.width}.png`),
      fullPage: true
    });
    await more.hover();
    await expect(more).toHaveCSS('color', toggleColor.hover);
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const copyRecord = file.getByRole('button', { name: /Copy public record|复制公开记录/ });
    await copyRecord.click();
    const copied = JSON.parse(await readCopiedText(page));
    await copyRecord.focus();
    expect(copied.payload.output.blocks[0].text).toContain('Returned line 40');
    await page.keyboard.press('Tab');
    await expect(more).toBeFocused();
    await expect(more).toHaveCSS('outline-color', toggleColor.focus);
    await expect(more).toHaveCSS('outline-style', 'solid');
    await expect(more).toHaveCSS('outline-width', '2px');
    await page.keyboard.press('Enter');
    const less = file.getByRole('button', { name: variant.less, exact: true });
    await expect(less).toHaveAttribute('aria-expanded', 'true');
    expect(
      await less.locator('svg').evaluate((element) => getComputedStyle(element).transform)
    ).not.toBe(collapsedIcon);
    await expect(preview).toHaveCSS('max-height', 'none');
    await less.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await more.click();
    await file.locator('> summary').click();
    await expect(file.locator('.detail-preview')).toHaveCount(0);
    await file.locator('> summary').click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await page.getByTestId('stream-details').click();
    await expect(file.locator('pre')).toContainText('live output');
    await expect(more).toHaveCount(0);
    await page.getByTestId('finish-details').click();
    await expect(file.locator('pre')).toContainText('[Truncated]');
    await expect(more).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    expect(pageErrors).toEqual([]);
  });
}
test('uses area height for wrapped single-line execution output and keeps copy outside', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${fixture.url}conversation-tool-detail.html`);
  const exec = page.getByTestId('exec');
  await exec.locator('summary').click();
  await expect(exec.getByRole('button', { name: 'Show more', exact: true })).toHaveCount(0);
  await page.getByTestId('finish').click();
  const more = exec.getByRole('button', { name: 'Show more', exact: true });
  await expect(more).toBeVisible();
  await expect(exec.getByRole('button', { name: 'Copy public record' })).toBeVisible();
  expect(
    await exec
      .locator('.detail-preview-window')
      .evaluate((element) => element.scrollHeight > element.clientHeight)
  ).toBe(true);
  await more.click();
  await expect(exec.locator('.detail-preview-window')).toHaveCSS('max-height', 'none');
  await expect(exec.locator('.tool-output-text')).toContainText('TAIL');
  await expect(exec.locator('.execution-detail')).toHaveText(/TAIL\s+\[Truncated\]\s+Exit 0$/, {
    useInnerText: true
  });
  await expect(exec.getByRole('button', { name: 'Show less', exact: true })).toBeVisible();
});
for (const { width, locale, theme, labels } of [
  { width: 1280, locale: 'en-US', theme: 'daylight', labels: ['Show more', 'Show less'] },
  { width: 390, locale: 'zh-CN', theme: 'dark', labels: ['展开更多', '收起'] }
]) {
  test(`detail preview chevron stays aligned with its text at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?preview-probe=1&locale=${locale}&theme=${theme}`
    );
    await page.getByTestId('stretch-preview').click();

    for (const [index, label] of labels.entries()) {
      const expanded = index === 1;
      const toggle = page
        .getByTestId('preview-probe')
        .getByRole('button', { name: label, exact: true });
      await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
      const geometry = await toggle.evaluate((button) => {
        const icon = button.querySelector('svg')!.getBoundingClientRect();
        const label = button.querySelector('.detail-preview-toggle-text')!;
        const text = label.getBoundingClientRect();
        return {
          width: icon.width,
          fontSize: parseFloat(getComputedStyle(label).fontSize),
          centerOffset: icon.y + icon.height / 2 - (text.y + text.height / 2)
        };
      });
      expect(geometry.width).toBeCloseTo(geometry.fontSize, 1);
      expect(geometry.centerOffset).toBeCloseTo(0, 0);
      await toggle.screenshot({
        path: testInfo.outputPath(expanded ? 'show-less.png' : 'show-more.png')
      });
      if (!expanded) await toggle.click();
    }
  });
}
test('detail preview animates height and reverses from its current size', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}conversation-tool-detail.html?preview-probe=1`);
  const probe = page.getByTestId('preview-probe');
  await page.getByTestId('stretch-preview').click();
  const toggle = probe.getByRole('button', { name: 'Show more', exact: true });
  await expect(toggle).toBeVisible();

  const preview = probe.locator('.detail-preview-window');
  const sizes = await preview.evaluate(async (element) => {
    const button =
      element.parentElement!.querySelector<HTMLButtonElement>('button[aria-controls]')!;
    const height = () => element.getBoundingClientRect().height;
    async function toggleAndGetMotion() {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      return element.getAnimations()[0];
    }

    const collapsed = height();
    const full = element.firstElementChild!.getBoundingClientRect().height;
    const expand = await toggleAndGetMotion();
    if (!expand?.effect) throw new Error('Expected a detail expansion animation');
    const endTime = expand.effect.getComputedTiming().endTime;
    if (typeof endTime !== 'number') throw new Error('Expected a time-based detail animation');
    expand.pause();
    expand.currentTime = endTime / 2;
    const middle = height();

    const shrink = await toggleAndGetMotion();
    if (!shrink) throw new Error('Expected a detail collapse animation');
    shrink.pause();
    shrink.currentTime = 0;
    const reversal = height();
    shrink.finish();
    return { collapsed, full, middle, reversal };
  });
  expect(sizes.middle).toBeGreaterThan(sizes.collapsed);
  expect(sizes.middle).toBeLessThan(sizes.full);
  expect(sizes.reversal).toBeCloseTo(sizes.middle, 0);
  await expect
    .poll(async () => (await preview.boundingBox())?.height)
    .toBeCloseTo(sizes.collapsed, 0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.click();
  await expect(preview).toHaveCSS('max-height', 'none');
  expect(await preview.evaluate((element) => element.getAnimations().length)).toBe(0);
  expect((await preview.boundingBox())!.height).toBeCloseTo(sizes.full, 0);
});
test('a detail expansion releases its old height when the content grows', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}conversation-tool-detail.html?preview-probe=1`);
  const probe = page.getByTestId('preview-probe');
  const preview = probe.locator('.detail-preview-window');
  await expect(probe.getByRole('button', { name: 'Show more', exact: true })).toBeVisible();
  await preview.evaluate(async (element) => {
    element.parentElement!.querySelector<HTMLButtonElement>('button[aria-controls]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    const animation = element.getAnimations()[0];
    if (!animation) throw new Error('Expected a detail expansion animation');
    animation.pause();
  });

  await page.getByTestId('stretch-preview').click();
  await expect(preview.locator('pre')).toHaveText('wrapped content '.repeat(800).trim());
  await expect(preview).toHaveCSS('max-height', 'none');
  expect(await preview.evaluate((element) => element.getAnimations().length)).toBe(0);
  await expect(probe.getByRole('button', { name: 'Show less', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
});
test('remeasures on resize and reveals a keyboard-focused link below the preview', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}conversation-tool-detail.html?preview-probe=1`);
  const probe = page.getByTestId('preview-probe');
  const more = probe.getByRole('button', { name: 'Show more', exact: true });
  const less = probe.getByRole('button', { name: 'Show less', exact: true });
  await expect(more).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 900 });
  await expect(more).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(more).toHaveCount(0);
  await page.getByTestId('stretch-preview').click();
  await expect(more).toBeVisible();
  const link = page.getByTestId('preview-link');
  await link.focus();
  await expect(less).toHaveAttribute('aria-expanded', 'true');
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
});
for (const [width, theme] of [
  [1100, 'dark'],
  [390, 'daylight']
] as const) {
  test(
    'latest group previews follow appends and hide on expansion at ' + width + 'px',
    async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(
        `${fixture.url}conversation-tool-detail.html?timeline&group-previews&locale=zh-CN&theme=${theme}`
      );
      const process = page.locator('[data-process-id="process"]');
      await process.locator('.process-heading').click();
      const search = process.locator('[data-tool-presentation="WEB_SEARCH"]');
      const previews = process.locator('.conversation-group-preview');
      await expect(search.locator('.conversation-group-preview')).toHaveText('HTML details');
      await page.getByTestId('append-preview').click();
      await expect(previews).toHaveText([
        'conversation-presentation.ts',
        'tool_search',
        'wait Luna',
        'ConversationTimeline.vue',
        'site:developer.mozilla.org Map.groupBy JavaScript reference',
        '读取 MDN 集合分组文档',
        'Map.groupBy() - JavaScript | MDN'
      ]);
      await expect(process).not.toContainText('Hidden message');
      await expect(search.locator('.conversation-group-meta')).toHaveText('2 次调用');
      for (const preview of await previews.all()) {
        const row = preview.locator('..');
        await expect(preview).toBeVisible();
        expect(
          await row.evaluate(
            (el) =>
              el.scrollWidth <= el.clientWidth &&
              el.querySelector('strong')!.scrollWidth <= el.querySelector('strong')!.clientWidth
          )
        ).toBe(true);
      }
      if (width === 390)
        expect(
          await search
            .locator('.conversation-group-preview')
            .evaluate((el) => el.scrollWidth > el.clientWidth)
        ).toBe(true);
      await page.mouse.move(0, 0);
      await process.screenshot({
        animations: 'disabled',
        path: testInfo.outputPath('groups-' + width + '.png')
      });
      for (const group of [
        search,
        process.locator('.command-group > details'),
        process.locator('[data-tool-presentation="WEB_FETCH"]')
      ]) {
        await group.locator('> summary').click();
        await expect(group.locator('.conversation-group-preview')).toBeHidden();
        await expect(group.locator('> details')).toHaveCount(2);
      }
      await page.mouse.move(0, 0);
      await process.screenshot({
        animations: 'disabled',
        path: testInfo.outputPath('expanded-' + width + '.png')
      });
      await search.locator('> summary').click();
      await expect(search.locator('.conversation-group-preview')).toBeVisible();
    }
  );
}
test('mounts grouped web details only while open and releases them with the process', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-tool-detail.html?timeline=1&unified=1&web-layout`);
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const search = page.locator('[data-tool-presentation="WEB_SEARCH"]');
  const fetch = page.locator('[data-tool-presentation="WEB_FETCH"]');
  await expect(search.locator('.tool-detail, .conversation-tool-sources a')).toHaveCount(0);
  await expect(fetch.locator('.tool-detail')).toHaveCount(0);
  await openWebCall(search);
  await expect(search).toHaveJSProperty('open', true);
  await openWebCall(fetch);
  await expect(fetch).toHaveJSProperty('open', true);
  await expect(search.locator('.conversation-tool-sources a')).toHaveCount(7);
  await expect(search.locator('.conversation-tool-sources a').first()).toHaveAttribute(
    'href',
    'https://example.com/docs'
  );
  await expect(search.locator('.conversation-tool-sources a').first()).toHaveAttribute(
    'rel',
    'noopener noreferrer'
  );
  await expect(search.locator('.conversation-tool-source-host').first()).toHaveText(
    'https://example.com/docs'
  );
  await expect(search.locator('.conversation-tool-sources')).toContainText(
    'A plain-text search summary.'
  );
  await expect(search.locator('.conversation-tool-sources')).toContainText('<plain summary>');
  await expect(search.locator('.conversation-tool-sources plain')).toHaveCount(0);
  expect(await search.locator('.conversation-tool-sources').innerHTML()).toContain(
    '&lt;plain summary&gt;'
  );
  await expect(search.locator('.web-query')).toHaveText('Documentation and release notes');
  await expect(search.locator('.tool-detail')).not.toContainText('Input:');
  await expect(search.locator('.web-output')).toHaveCount(0);
  await expect(search.locator('.tool-detail')).not.toContainText(
    'Redundant source output is preserved in the copied public record.'
  );
  await expect(fetch.locator('.web-page-url a')).toHaveAttribute(
    'href',
    'https://example.com/docs'
  );
  await expect(fetch.locator('.web-page-url a')).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(fetch.locator('.web-output')).toContainText('Returned page paragraph 1.');
  await expect(fetch.locator('.tool-detail')).not.toContainText('Input:');
  await search.locator('> summary').click();
  await expect(search.locator('.tool-detail, .conversation-tool-sources a')).toHaveCount(0);
  await process.click();
  await expect(
    page.locator('[data-tool-presentation="WEB_FETCH"] .mar-conversation-detail-text')
  ).toHaveCount(0);
  await process.click();
  await expect(
    page.locator('[data-tool-presentation="WEB_FETCH"] .mar-conversation-detail-text')
  ).toHaveCount(0);
});
