import {
  readCopiedText,
  grantClipboardPermissions,
  clipboardPermissions
} from './support/clipboard.js';
import { expect, test, type Locator } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-tool-detail.html', {
    protocolSource: true
  });
});
test.afterAll(async () => {
  await fixture?.close();
});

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

async function expectUnclippedDetail(content: Locator) {
  await content.evaluate(async (element) => {
    const animations = new Set<Animation>();
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement)
      for (const animation of ancestor.getAnimations()) animations.add(animation);
    await Promise.all([...animations].map((animation) => animation.finished));
  });
  // Reveal the final geometry, not an ancestor temporarily clipped by its disclosure animation.
  await content.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      content.evaluate((element) => {
        const bottom = element.getBoundingClientRect().bottom;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          if (
            ['hidden', 'clip'].includes(getComputedStyle(parent).overflowY) &&
            parent.getBoundingClientRect().bottom < bottom - 1
          )
            return false;
        }
        return true;
      })
    )
    .toBe(true);
}

test('replaces only the current process task snapshot and keeps other processes after reopening', async ({
  page
}) => {
  await grantClipboardPermissions(page.context());
  await page.goto(`${fixture.url}conversation-tool-detail.html?timeline&task-snapshots`);
  const first = page.locator('[data-process-id="process"]');
  const second = page.locator('[data-process-id="other-process"]');
  for (const process of [first, second]) {
    const heading = process.locator('.process-heading');
    if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
  }
  await expect(first.locator('.task-list')).toHaveCount(1);
  await expect(first.locator('.task-list')).toContainText('Initial task snapshot');
  await expect(second.locator('.task-list')).toContainText('Separate process task');
  const copy = first.locator('.task-list .tool-detail-copy');
  await expect(copy).toHaveCount(1);
  await copy.click();
  await expect(copy).toHaveAttribute('aria-label', 'Copied');
  expect(JSON.parse(await readCopiedText(page))).toMatchObject({
    id: 'tasks-initial',
    kind: 'todo_list',
    payload: { items: [{ text: 'Initial task snapshot', status: 'COMPLETED' }] }
  });
  await first.locator('.task-list > summary').click();
  await expect(copy).toHaveCount(0);
  await expect(first.getByText('Initial task snapshot', { exact: true })).toBeHidden();
  await page.getByTestId('append-task-snapshot').click();
  await expect(first.locator('.task-list')).toHaveCount(1);
  await expect(first.locator('.task-list')).toContainText('Latest task snapshot');
  await expect(first.getByText('Latest task snapshot', { exact: true })).toBeVisible();
  await expect(first).not.toContainText('Initial task snapshot');
  await expect(second.locator('.task-list')).toContainText('Separate process task');
  await expect(copy).toHaveAttribute('aria-label', 'Copy public record');
  await copy.click();
  expect(JSON.parse(await readCopiedText(page))).toMatchObject({
    id: 'tasks-latest',
    payload: { items: [{ text: 'Latest task snapshot', status: 'COMPLETED' }] }
  });
  await first.locator('.process-heading').click();
  await expect(first.locator('.task-list')).toHaveCount(0);
  await first.locator('.process-heading').click();
  await expect(first.locator('.task-list')).toHaveCount(1);
  await expect(first.locator('.task-list')).toContainText('Latest task snapshot');
  await expect(first).not.toContainText('Initial task snapshot');
  await expect(copy).toHaveCount(1);
  await expect(copy).toHaveAttribute('aria-label', 'Copy public record');
});

for (const [width, theme, locale] of [
  [1280, 'daylight', 'en-US'],
  [390, 'dark', 'en-US'],
  [1280, 'dark', 'zh-CN'],
  [390, 'daylight', 'zh-CN']
] as const) {
  test(`task, file and Agent lists share compact rows at ${width}px in ${locale}`, async ({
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
    const tasks = process.locator('.task-list-items');
    const files = process.locator('.conversation-file-change-list');
    const agents = process.locator('.agent-detail .mar-conversation-detail-list');
    await expect(agents.locator('li')).toHaveCount(3);
    await expect(agents).toContainText('Review native tool details');
    await expect(agents.locator('a, button')).toHaveCount(0);
    await expect(tasks.locator('li')).toHaveCount(3);
    for (const [list, title] of [
      [tasks, locale === 'en-US' ? 'Tasks' : '任务列表'],
      [agents, locale === 'en-US' ? 'Agents' : 'Agent 列表']
    ] as const) {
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
      if (list === tasks) {
        const text = tasks.locator('.agent-markdown').first();
        expect(
          await text.evaluate(
            (element) =>
              element.getBoundingClientRect().height /
              parseFloat(getComputedStyle(element).lineHeight)
          )
        ).toBeGreaterThan(1.5);
      }
    }
    const taskDetail = process.locator('.task-list .conversation-content-detail');
    const fileDetail = process.locator(
      '.conversation-file-change-details .conversation-content-detail'
    );
    const [taskFrame, fileFrame] = await Promise.all([
      taskDetail.boundingBox(),
      fileDetail.boundingBox()
    ]);
    expect(taskFrame!.x).toBeCloseTo(fileFrame!.x, 0);
    expect(taskFrame!.width).toBeCloseTo(fileFrame!.width, 0);
    const copy = taskDetail.getByRole('button', {
      name: locale === 'en-US' ? 'Copy public record' : '复制公开记录',
      exact: true
    });
    await expect(copy).toHaveCount(1);
    await expect(copy).toBeVisible();
    // Measure both edges in one frame while ancestor disclosures may still be settling.
    const insets = await taskDetail.evaluate((detail) => {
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
    await expect(tasks.locator('.task-list-status')).toHaveText(
      locale === 'en-US' ? ['To-do', 'In progress', 'Done'] : ['待办', '进行中', '已完成']
    );
    const runningStatus = agents.locator('li').first().locator('.mar-conversation-list-marker');
    const idleStatus = agents.locator('li').nth(1).locator('.mar-conversation-list-marker');
    const completedStatus = agents.locator('li').nth(2).locator('.mar-conversation-list-marker');
    const [agentGreen, taskGreen, neutral] = await agents.evaluate((element) => {
      const style = getComputedStyle(element);
      return [
        '--mar-control-color-success',
        '--mar-color-success-text',
        '--mar-text-secondary'
      ].map((token) => style.getPropertyValue(token).trim());
    });
    const markerColor = (marker: Locator) =>
      marker.evaluate((element) => getComputedStyle(element).color).then(resolvedColorToHex);
    expect(await markerColor(runningStatus)).toBe(agentGreen);
    expect(await markerColor(tasks.locator('.task-list-status--done'))).toBe(taskGreen);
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
    await expect(tasks).toHaveCSS(
      'row-gap',
      await files.evaluate((element) => getComputedStyle(element).rowGap)
    );
    await expect(tasks).toHaveCSS('border-top-width', '0px');
    for (const row of await tasks.locator('li').all())
      await expect(row).toHaveCSS('border-bottom-width', '0px');
    for (const list of [tasks, files, agents]) {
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
    await expect(process.locator('.tool-detail-copy')).toHaveCount(2);
    const taskContent = tasks.locator('.task-list-content').first();
    await expect(taskContent).toHaveCSS('white-space', 'normal');
    expect(
      await taskContent.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)
    ).toBe(true);
    await taskContent.getByRole('link', { name: 'Review fixture' }).click();
    await expect(page.getByTestId('opened-file')).toHaveText(
      JSON.stringify(['list-regression.md', false])
    );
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
    const agentCopy = agentGroup.getByRole('button', {
      name: locale === 'en-US' ? 'Copy public record' : '复制公开记录',
      exact: true
    });
    await agentCopy.click();
    await expect(page.getByTestId('copied')).toContainText(fullTitle);
    await copy.click();
    await expect(page.getByTestId('copied')).toContainText('Long task content wraps naturally.');
    await page.mouse.move(0, 0);
    await process.screenshot({
      path: testInfo.outputPath(`task-file-lists-${width}-${locale}.png`)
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
    await expect(process.locator('.mar-conversation-detail-list')).toHaveCount(3);
    await expect(process.locator('.tool-detail-copy')).toHaveCount(2);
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

async function expectGenericDetail(detail: Locator) {
  await expect(detail.locator('pre')).toHaveText(['Preserved input', 'Partial inspection output']);
  for (const text of [
    'Details: Inspect fixture',
    'Input:',
    'Output:',
    '[Truncated]',
    'Progress: Stopped at the last file',
    'Error: INSPECTION_FAILED'
  ])
    await expect(detail).toContainText(text);
}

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

async function openWebCall(group: Locator) {
  await group.locator('> summary').click();
  await group.locator('.conversation-tool-detail > summary').click();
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

test('read file details separate their path and range from the associated raw file text', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline=1&unified=1&read-association=1`
  );
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const read = page.locator('[data-tool-presentation="READ"]');
  await read.locator('> summary').click();
  await read.locator('.conversation-tool-detail > summary').click();
  const detail = read.locator('.mar-conversation-detail-text');
  await expect(read.locator('.conversation-tool-detail > summary')).toContainText('3–4');
  await expect(read.locator('.tool-detail-heading')).toHaveText('/fixture/example.ts · 3–4');
  await expect(detail).toHaveText('  first file\r\nsecond line\r\n', { useInnerText: false });
  await expect(detail).not.toContainText('3–4');
  await expect(detail).not.toContainText('/fixture/example.ts');
  await expect(detail).not.toContainText('1: export const result');
});

for (const [width, theme, locale] of [
  [1280, 'daylight', 'en-US'],
  [390, 'dark', 'zh-CN']
] as const) {
  test(`renders raw heredoc and unformatted output at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1200 });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&execution-input&theme=${theme}&locale=zh-CN`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const group = page.locator('.command-group');
    await group.locator('> details > summary').click();
    const items = group.locator('.conversation-command-detail');
    await expect(items).toHaveCount(2);
    for (const item of await items.all()) {
      const summary = item.locator('> summary');
      const original = await summary.textContent();
      await summary.click();
      await expect(item.locator('.tool-source-text .hljs-keyword').first()).toBeVisible();
      await expect(item.locator('.tool-source-text .mar-code-syntax').first()).toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)'
      );
      expect(await summary.textContent()).toBe(original);
      await expect(item.getByRole('button', { name: '复制公开记录' })).toHaveCount(1);
    }
    await expect(items.first().locator('.tool-exit')).toContainText('0');
    const code = items.last();
    const literal = code.locator('.tool-source-text .hljs-string');
    await expect(literal).toHaveCount(1);
    expect(await literal.textContent()).toBe("<<'SH'\nsed -n '1,3p' src/index.ts\nSH");
    const stringColor = await items
      .first()
      .locator('.tool-source-text .hljs-string')
      .first()
      .evaluate((el) => getComputedStyle(el).color);
    expect(stringColor).toBe(theme === 'daylight' ? 'rgb(9, 103, 94)' : 'rgb(208, 169, 139)');
    await expect(literal).toHaveCSS('color', stringColor);
    expect(stringColor).not.toBe(
      await code.locator('.tool-source-text').evaluate((el) => getComputedStyle(el).color)
    );
    expect(await code.locator('.tool-source-text').textContent()).toContain(
      "const cmd = <<'SH'\nsed -n '1,3p' src/index.ts\nSH\nconst r = await"
    );
    expect(await code.locator('.tool-output-text').textContent()).toBe(
      'export function total(a, b) {\n  return a + b;\n}'
    );
    await page.mouse.move(0, 0);
    await group.screenshot({
      path: testInfo.outputPath(`commands-${width}.png`),
      animations: 'disabled'
    });
  });
  test(`renders the revised Read, Skill and execution layouts at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await grantClipboardPermissions(page.context());
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&read-association&detail-layout&theme=${theme}&locale=${locale}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const read = page.locator('[data-tool-presentation="READ"]');
    await read.locator('> summary').click();
    const readHeading = read.locator('.conversation-tool-detail > summary');
    const readPreview = readHeading.locator('.conversation-tool-preview');
    await expect(readPreview).toHaveText('/fixture/example.ts · 3–4');
    expect(
      await readPreview.evaluate((element) => element.scrollWidth <= element.clientWidth)
    ).toBe(true);
    await readHeading.click();
    await expect(read.locator('.tool-detail-heading')).toHaveText('/fixture/example.ts · 3–4');
    const skill = page.locator('[data-tool-presentation="SKILL"]');
    await skill.locator('> summary').click();
    await expect(skill.locator('.tool-detail-heading')).toHaveText('mar-web-spec');
    const readBounds = await read.locator('.mar-conversation-detail-body').boundingBox();
    const skillBounds = await skill.locator('.mar-conversation-detail-body').boundingBox();
    expect(Math.abs(skillBounds!.x - readBounds!.x)).toBeLessThan(1);
    const description = skill.locator('.mar-conversation-detail-text');
    await expect(description).toHaveText(
      'Design <plain> interfaces.\nKeep the original description and its line breaks.'
    );
    await expect(skill.locator('plain')).toHaveCount(0);
    await expect(skill).not.toContainText('Complete skill output');
    await expect(skill).not.toContainText('original skill request');
    await expect(skill).not.toContainText('Output:');
    await skill.getByRole('button', { name: /Copy public record|复制公开记录/ }).click();
    await expect(skill.getByRole('button', { name: /Copied|已复制/ })).toBeVisible();
    const copied = JSON.parse(await readCopiedText(page));
    expect(copied.payload.output.blocks[0].text).toBe(
      'Complete skill output is copied, not displayed.'
    );
    await page.locator('.command-group > details > summary').click();
    const shell = page
      .locator('.conversation-command-detail')
      .filter({ has: page.locator('.conversation-command-preview', { hasText: 'printf test' }) });
    await shell.locator('> summary').click();
    await expect(shell.locator('.tool-detail-heading')).toHaveText('run_command');
    await expect(shell.locator('.tool-source-text')).toHaveText(
      locale === 'en-US' ? 'Command: printf test' : '命令: printf test'
    );
    await expect(shell.locator('.execution-output').nth(0)).toContainText(
      locale === 'en-US' ? 'Output:' : '输出:'
    );
    await expect(shell.locator('.execution-output').nth(1)).toContainText('stderr:');
    const code = page.locator('.conversation-command-detail').filter({
      has: page.locator('.conversation-command-preview', {
        hasText: 'const result = await tools.read'
      })
    });
    await code.locator('> summary').click();
    await expect(code.locator('.tool-detail-heading')).toHaveText('run_code');
    await expect(code.locator('.tool-source-text')).toContainText(
      locale === 'en-US' ? 'Code: const result' : '代码: const result'
    );
    await expect(code.locator('.tool-source-text .hljs-keyword').first()).toHaveText('const');
    await expect(code.locator('.tool-source-text')).toContainText('reads: [{ path:');
    await expect(code.locator('.conversation-command-preview')).toContainText('reads:[{path:');
    await expect(code.locator('.tool-output-text')).toHaveText('Observed the requested file.');
    await expect(code.locator('.tool-output-text span')).toHaveCount(0);
    await code.getByRole('button', { name: /Copy public record|复制公开记录/ }).click();
    expect(JSON.parse(await readCopiedText(page)).payload.command).toContain('reads:[{path:');
    await expect(code.locator('.tool-exit')).toHaveCount(0);
    for (const body of [read, skill, shell, code]) {
      const heading = body.locator('.tool-detail-heading');
      await expect(heading).toHaveCSS('font-size', '12px');
      await expect(heading).toHaveCSS('font-weight', '400');
      for (const content of await body.locator('.mar-conversation-detail-text').all()) {
        await expect(content).toHaveCSS('font-size', '12px');
        await expect(content).toHaveCSS('font-weight', '400');
      }
      expect(await heading.evaluate((element) => getComputedStyle(element).color)).not.toBe(
        await body
          .locator('.mar-conversation-detail-text')
          .first()
          .evaluate((element) => getComputedStyle(element).color)
      );
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await page.setViewportSize({ width, height: 1600 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUnclippedDetail(code.locator('.execution-detail'));
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.screenshot({
      path: testInfo.outputPath(`revised-details-${width}-${theme}.png`),
      fullPage: true
    });
    await page.getByTestId('load-skills').click();
    await expect(skill).toHaveCount(1);
    const names = ['mar-web-spec', 'mar-browser-use', 'mar-web-spec'];
    await expect(skill.locator('.conversation-record-preview')).toHaveText(
      names.join(locale === 'en-US' ? ', ' : '、')
    );
    await expect(skill.locator('.conversation-record-meta')).toHaveText(
      locale === 'en-US' ? 'Failed' : '失败'
    );
    await expect(skill.locator('.tool-detail-heading')).toHaveText([
      'mar-web-spec',
      locale === 'en-US' ? 'mar-browser-use · Failed' : 'mar-browser-use · 失败',
      'mar-web-spec'
    ]);
    await expect(skill.locator('.skill-detail').nth(1)).toContainText('Cannot load browser tools');
    await expect(skill.locator('.skill-detail').last()).toContainText('Reloaded');
    await expect(skill.locator('details')).toHaveCount(0);
    await expect(skill.locator('.mar-conversation-detail-body')).toHaveCount(1);
    await skill.locator('.tool-detail-copy').click();
    await expect
      .poll(async () => JSON.parse(await readCopiedText(page)))
      .toEqual([
        copied,
        expect.objectContaining({ id: 'skill-extra-0' }),
        expect.objectContaining({ id: 'skill-extra-1' })
      ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await skill.screenshot({ path: testInfo.outputPath(`merged-skills-${width}.png`) });
  });
}

for (const width of [1280, 390]) {
  test(`wait rows use explicit commands, code or resource IDs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await grantClipboardPermissions(page.context());
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&wait-titles&locale=${width === 390 ? 'zh-CN' : 'en-US'}&theme=${width === 390 ? 'dark' : 'daylight'}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    await page.locator('.command-group > details > summary').click();
    const source = `pnpm test --filter fixture ${'long-argument-'.repeat(24)}`;
    const code = `await tools.run_command({ command: "${source}" });\nawait tools.agent_wait({ agentId: "peer" });`;
    for (const [targetId, toolName, title] of [
      ['p_known', 'run_command_wait', `wait <${source}>`],
      ['c_known', 'run_code_wait', `wait <${code}>`],
      ['p_unknown', 'run_command_wait', 'wait <p_unknown>'],
      ['c_unknown', 'run_code_wait', 'wait <c_unknown>']
    ] as const) {
      const row = page.locator('.conversation-command-detail').filter({
        has: page.locator('.conversation-command-preview', { hasText: title })
      });
      const matchingRow = row;
      const preview = matchingRow.locator('.conversation-command-preview');
      await expect(preview).toHaveText(title.replaceAll('\n', ' '));
      if (targetId === 'p_known' || targetId === 'c_known') {
        expect(await preview.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
          true
        );
      }
      await expect(matchingRow.locator('.tool-detail')).toHaveCount(0);
      await matchingRow.locator('> summary').click();
      await expect(matchingRow.locator('.tool-detail-heading')).toContainText(`${toolName} · Poll`);
      if (targetId === 'p_unknown' || targetId === 'c_unknown')
        await expect(matchingRow.locator('.tool-detail-heading')).toContainText(targetId);
      if (targetId === 'c_known') {
        await expect(matchingRow.locator('.execution-detail')).toContainText(
          width === 390 ? '代码:' : 'Code:'
        );
        await expect(matchingRow.locator('.execution-detail')).toContainText(code);
        await expect(matchingRow.locator('.tool-detail-heading')).not.toContainText(targetId);
      }
      await matchingRow.getByRole('button', { name: /Copy public record|复制公开记录/ }).click();
      await expect(matchingRow.getByRole('button', { name: /Copied|已复制/ })).toBeVisible();
      const copied = JSON.parse(await readCopiedText(page));
      expect(copied.payload.toolPresentation.execution.toolName).toBe(toolName);
      expect(copied.payload.toolPresentation.execution.targetId).toBe(targetId);
      if (targetId === 'c_known')
        expect(copied.payload.toolPresentation.execution.source.text).toBe(code);
      await matchingRow.locator('> summary').click();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
  });

  test(`Read keeps a long path on one line and shows the full path and range on expansion at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const path = `/fixture/${'long-directory/'.repeat(24)}README.md`;
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&read-association&read-path=${encodeURIComponent(path)}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const read = page.locator('[data-tool-presentation="READ"]');
    await read.locator('> summary').click();
    const heading = read.locator('.conversation-tool-detail > summary');
    const preview = heading.locator('.conversation-tool-preview');
    await expect(preview).toHaveText(`${path} · 3–4`);
    expect(await preview.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true
    );
    const height = (await heading.boundingBox())!.height;
    await heading.click();
    await expect(read.locator('.tool-detail-heading')).toHaveText(`${path} · 3–4`);
    await expect(read.locator('.mar-conversation-detail-text')).toHaveText(
      '  first file\r\nsecond line\r\n'
    );
    expect((await heading.boundingBox())!.height).toBe(height);
    await heading.click();
    await expect(read.locator('.mar-conversation-detail-text')).toHaveCount(0);
  });
}

test('Read keeps the file path visible before many line ranges on mobile', async ({
  browser
}, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 900 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    const path = '/tmp/read-guide-922796-notes.md';
    const ranges = Array.from({ length: 16 }, (_, i) => `${i * 100 + 1}–${(i + 1) * 100}`).join(
      ', '
    );
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&read-association&read-many-ranges&theme=dark&read-path=${encodeURIComponent(path)}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.tap();
    const read = page.locator('[data-tool-presentation="READ"]');
    await read.locator('> summary').tap();
    const heading = read.locator('.conversation-tool-detail > summary');
    const preview = heading.locator('.conversation-tool-preview');
    await expect(preview).toHaveText(`${path} · ${ranges}`);
    await expect(heading.locator('.conversation-record-meta')).toHaveText('Completed');
    const geometry = await preview.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const path = element.querySelector('.conversation-read-path')!;
      const text = document.createRange();
      text.selectNodeContents(path);
      return {
        pathRight: path.getBoundingClientRect().right,
        textRight: text.getBoundingClientRect().right,
        previewRight: box.right,
        overflow: element.scrollWidth > element.clientWidth
      };
    });
    expect(geometry.overflow).toBe(true);
    expect(geometry.textRight).toBeLessThanOrEqual(geometry.pathRight + 1);
    expect(geometry.textRight).toBeLessThan(geometry.previewRight);
    await heading.tap();
    const detailHeading = read.locator('.tool-detail-heading');
    await expect(detailHeading).toBeVisible();
    await expect(detailHeading).toHaveText(`${path} · ${ranges}`);
    await read.screenshot({ path: testInfo.outputPath('read-many-ranges-mobile.png') });
  } finally {
    await context.close();
  }
});

for (const truncation of ['HEAD', 'SOURCE']) {
  test(`places the ${truncation} notice beside associated READ content`, async ({ page }) => {
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&unified&read-association&read-truncation=${truncation}`
    );
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const read = page.locator('[data-tool-presentation="READ"]');
    await read.locator('> summary').click();
    await expect(read).toHaveJSProperty('open', true);
    await read.locator('.conversation-tool-detail > summary').click();
    const detail = read.locator('.mar-conversation-detail-text');
    await expect(detail).toContainText('[Truncated]');
    const text = await detail.textContent();
    expect(text?.match(/\[Truncated\]/gu)).toHaveLength(1);
    if (truncation === 'HEAD') expect(text).toMatch(/^\[Truncated\][\s\S]+second line\s*$/u);
    else expect(text).toMatch(/^ {2}first file[\s\S]+\[Truncated\]$/u);
  });
}

test('READ replaces body and association together, then falls back when a snapshot has none', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&unified&updates&read-association`
  );
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const read = page.locator('[data-tool-presentation="READ"]');
  await read.locator('> summary').click();
  await read.locator('.conversation-tool-detail > summary').click();
  const detail = read.locator('.mar-conversation-detail-text');
  await expect(detail).toContainText('first file');
  await page.getByTestId('stream-details').click();
  await expect.poll(() => detail.textContent()).toContain('  live output\n\n  next line\n');
  await expect(detail).not.toContainText('first file');
  await page.getByTestId('finish-details').click();
  await expect.poll(() => detail.textContent()).toContain('  authoritative tail\n');
  await expect(detail).not.toContainText('live output');
  await page.getByTestId('clear-read-association').click();
  await expect(detail).toContainText('unassociated replacement');
  await expect(detail).not.toContainText('authoritative tail');
});

for (const [width, theme] of [
  [1280, 'daylight'],
  [390, 'dark']
] as const) {
  test(`web details keep source hierarchy, safe links and shared preview at ${width}px in ${theme}`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 1100 },
      reducedMotion: 'reduce',
      permissions: clipboardPermissions(browser)
    });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}conversation-tool-detail.html?timeline&unified&web-layout&theme=${theme}`
      );
      const process = page.locator('.process-heading').first();
      if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
      const search = page.locator('[data-tool-presentation="WEB_SEARCH"]');
      const fetch = page.locator('[data-tool-presentation="WEB_FETCH"]');
      await openWebCall(search);
      await openWebCall(fetch);
      await expect(search.locator('.web-query')).toHaveText('Documentation and release notes');
      await expect(search.locator('.web-output')).toHaveCount(0);
      await expect(search.locator('.tool-detail')).not.toContainText('copy-only input');
      await expect(search.locator('.detail-preview-toggle')).toBeVisible();
      await expect(search.locator('.detail-preview-toggle')).toHaveAttribute(
        'aria-expanded',
        'false'
      );
      await expect(fetch.locator('.web-page-origin')).toContainText(
        'From: https://example.com/old'
      );
      await expect(fetch.locator('.web-page-url a')).toHaveAttribute(
        'href',
        'https://example.com/docs'
      );
      const sourceColor = theme === 'dark' ? 'rgb(117, 183, 255)' : 'rgb(23, 78, 158)';
      for (const link of [fetch.locator('.web-page-url a'), fetch.locator('.web-page-origin a')]) {
        await expect(link).toHaveCSS('color', sourceColor);
        await expect(link).toHaveCSS('text-decoration-line', 'underline');
      }
      await expect(fetch.locator('.web-output')).toContainText('Returned page paragraph 1.');
      await page.screenshot({
        path: testInfo.outputPath(`web-details-${width}-${theme}.png`),
        fullPage: true
      });
      const pageLink = fetch.locator('.web-page-url a');
      await pageLink.hover();
      await expect(pageLink).toHaveCSS(
        'color',
        theme === 'dark' ? 'rgb(162, 206, 255)' : 'rgb(18, 58, 120)'
      );
      await search.locator('.detail-preview-toggle').click();
      await expect(search.locator('.conversation-tool-sources li')).toHaveCount(8);
      await expect(search.locator('a[href^="javascript:"]')).toHaveCount(0);
      await expect(search.locator('.conversation-tool-sources script')).toHaveCount(0);
      await expect(search.locator('.conversation-tool-sources')).toContainText('<unsafe title>');
      await expect(search.locator('.conversation-tool-sources')).toContainText(
        '<script>plain text only</script>'
      );
      await expect(search.locator('.conversation-tool-sources a').first()).toHaveAttribute(
        'rel',
        'noopener noreferrer'
      );
      await expect(search.locator('.conversation-tool-sources a').first()).toHaveCSS(
        'color',
        sourceColor
      );
      await expect(search.locator('.conversation-tool-source-host').first()).toHaveCSS(
        'font-size',
        '12px'
      );
      await expect(search.locator('.web-detail')).toHaveCSS('font-weight', '400');
      await fetch.locator('.detail-preview-toggle').click();
      await expect(fetch.locator('.web-output')).toContainText('Returned page paragraph 30.');
      await expect(fetch.locator('.web-detail')).toContainText('[Truncated]');
      await search.locator('.tool-detail-copy').click();
      await expect(page.getByTestId('copied')).toContainText('copy-only input');
      const copied = JSON.parse((await page.getByTestId('copied').textContent())!);
      expect(copied.payload.inputSummary).toContain('copy-only input');
      expect(copied.payload.outputSummary).toContain('Redundant source output');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      await search.locator('> summary').click();
      await expect(search.locator('.web-detail')).toHaveCount(0);
      await openWebCall(search);
      await expect(search.locator('.detail-preview-toggle')).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`detail-only native web tools keep their ordinary group at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}conversation-tool-detail.html?timeline&unified&external-web`);
    const process = page.locator('.process-heading').first();
    if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
    const groups = page.locator('details.conversation-record-group:not([data-tool-presentation])');
    for (const group of await groups.all()) await group.locator('> summary').click();
    for (const [name, text] of [
      ['WebSearch', 'Native documentation query'],
      ['WebFetch', 'https://example.com/native-page']
    ] as const) {
      const row = groups.locator('details.conversation-tool-detail').filter({ hasText: name });
      await expect(row).toHaveCount(1);
      await expect(row.locator('.web-detail')).toHaveCount(0);
      await row.locator('> summary').click();
      await expect(row.locator('.web-detail')).toContainText(text);
      if (name === 'WebSearch') {
        await expect(row.locator('.web-output')).toHaveCount(0);
        await expect(row.locator('.web-detail')).not.toContainText('Native public output');
      } else await expect(row.locator('.web-detail')).toContainText('Native public output');
      await expect(row.locator('.web-detail')).not.toContainText('copy-only native input');
      await expect(row.locator('.conversation-tool-sources')).toHaveCount(0);
      await row.locator('> summary').click();
      await expect(row.locator('.web-detail')).toHaveCount(0);
    }
    await expect(page.locator('[data-tool-presentation="WEB_SEARCH"]')).toHaveCount(1);
    await expect(page.locator('[data-tool-presentation="WEB_FETCH"]')).toHaveCount(1);
  });
}

test('renders image and search details within the ordinary tool group', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-tool-detail.html?timeline&unified&specialized`);
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const groups = page.locator('details.conversation-record-group:not([data-tool-presentation])');
  for (const group of await groups.all()) await group.locator('> summary').click();
  for (const [name, expected] of [
    ['view_image', '/fixture/image.png'],
    ['tool_search', 'mcp__example']
  ] as const) {
    const row = page.locator('details.conversation-tool-detail').filter({ hasText: name }).first();
    await row.locator(':scope > summary').click();
    await expect(row.locator('.tool-detail')).toContainText(expected);
    await expect(row.locator('.tool-detail')).toHaveClass(/mar-conversation-detail-body/);
  }
});

for (const [width, theme] of [
  [1280, 'daylight'],
  [390, 'dark']
] as const) {
  test(`captures specialized details at ${width}px in ${theme}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce'
    });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}conversation-tool-detail.html?timeline&unified&specialized&read-association&long&theme=${theme}`
      );
      const process = page.locator('.process-heading').first();
      if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
      const read = page.locator('[data-tool-presentation="READ"]');
      await read.locator('> summary').click();
      await read.locator('.conversation-tool-detail > summary').click();
      await openWebCall(page.locator('[data-tool-presentation="WEB_SEARCH"]'));
      for (const group of await page
        .locator('details.conversation-record-group:not([data-tool-presentation])')
        .all())
        await group.locator('> summary').click();
      for (const name of ['view_image', 'tool_search']) {
        const detail = page
          .locator('details.conversation-tool-detail')
          .filter({ hasText: name })
          .first();
        await detail.locator('> summary').click();
        await expect(detail.locator('.tool-detail')).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      await page.screenshot({
        path: testInfo.outputPath(`specialized-${theme}-${width}.png`),
        fullPage: true
      });
    } finally {
      await context.close();
    }
  });
}

test('specialized tool details replace live output with the authoritative result', async ({
  page
}) => {
  await grantClipboardPermissions(page.context());
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline=1&unified=1&updates=1&read-association=1`
  );
  const process = page.locator('.process-heading').first();
  if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
  const read = page.locator('[data-tool-presentation="READ"]');
  await read.locator(':scope > summary').click();
  await expect(read).toHaveJSProperty('open', true);
  await read.locator('.conversation-tool-detail > summary').click();
  await expect(read.locator('.mar-conversation-detail-text')).toHaveText(
    '  first file\r\nsecond line\r\n',
    { useInnerText: false }
  );
  for (const kind of ['WEB_SEARCH', 'WEB_FETCH'])
    await openWebCall(page.locator(`[data-tool-presentation="${kind}"]`));
  const child = page.locator('.subagent-group');
  await child.locator('.conversation-record-group > summary').click();
  await child.locator('.conversation-tool-detail > summary').click();
  const bodies = [
    read.locator('.mar-conversation-detail-text'),
    child.locator('.mar-conversation-detail-text')
  ];
  const webRegions = ['WEB_SEARCH', 'WEB_FETCH'].map((kind) => ({
    kind,
    region: page.locator(`[data-tool-presentation="${kind}"] .web-detail`)
  }));
  await page.getByTestId('stream-details').click();
  for (const [index, body] of bodies.entries()) {
    await expect
      .poll(() => body.textContent(), { message: `live detail ${index}` })
      .toContain(
        index === 0 ? '  live output\n\n  next line\n' : ':\n  live output\n\n  next line\n'
      );
    await expect(body).not.toContainText('Truncated');
  }
  for (const { kind, region } of webRegions) {
    if (kind === 'WEB_SEARCH') {
      await expect(region.locator('.web-output')).toHaveCount(0);
      await expect(region).not.toContainText('live output');
    } else
      await expect
        .poll(() => region.locator('.web-output .mar-conversation-detail-text').textContent())
        .toBe('  live output\n\n  next line\n');
    await expect(region).not.toContainText('[Truncated]');
  }
  await page.getByTestId('finish-details').click();
  for (const [index, body] of bodies.entries()) {
    if (index === 0) {
      await expect.poll(() => body.textContent()).toContain('  authoritative tail\n');
      const readText = (await body.textContent()) ?? '';
      expect(readText.indexOf('[Truncated]')).toBeGreaterThan(
        readText.indexOf('authoritative tail')
      );
    } else {
      await expect
        .poll(() => body.textContent())
        .toContain(':\n  authoritative tail\n\n[Truncated]');
    }
    await expect(body).not.toContainText('live output');
    await expect(body).not.toContainText('export const result');
    await expect(body).not.toContainText('The requested page content.');
    await expect(body).not.toContainText('Message delivered.');
  }
  for (const { kind, region } of webRegions) {
    if (kind === 'WEB_SEARCH') {
      await expect(region.locator('.web-output')).toHaveCount(0);
      await expect(region).not.toContainText('authoritative tail');
      await expect(region).toContainText('[Truncated]');
    } else {
      await expect
        .poll(() => region.locator('.web-output .mar-conversation-detail-text').textContent())
        .toBe('  authoritative tail\n');
      const text = await region.textContent();
      expect(text!.indexOf('[Truncated]')).toBeGreaterThan(text!.indexOf('authoritative tail'));
    }
    await expect(region).not.toContainText('live output');
    await expect(region).not.toContainText('Relevant documentation found.');
    await expect(region).not.toContainText('The requested page content.');
  }
  await expect(page.locator('.conversation-tool-sources a')).toHaveAttribute(
    'href',
    'https://example.com/docs'
  );
  await page.locator('[data-tool-presentation="WEB_SEARCH"] .tool-detail-copy').click();
  await expect(page.getByTestId('copied')).toContainText('authoritative tail');
  const copied = JSON.parse((await page.getByTestId('copied').textContent())!);
  expect(copied.payload.output).toMatchObject({
    blocks: [{ channel: 'TEXT', text: '  authoritative tail\n' }],
    truncation: 'SOURCE'
  });
});

test('places the HEAD marker before authoritative output without repeating it at the end', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-tool-detail.html?head`);
  const exec = page.getByTestId('exec');
  await exec.locator('summary').click();
  await page.getByTestId('finish').click();
  const pre = exec.locator('.tool-output-text');
  await expect(pre).toHaveText(/^\[Truncated\]\nx+TAIL$/);
  await expect(exec.locator('.tool-exit')).toHaveText('Exit 0');
  await expect(pre).not.toContainText('TAIL\n[Truncated]');
  await expect(pre).not.toContainText('visible stdout');
});

for (const width of [1280, 390]) {
  test(`execution details, copy and terminal replacement at ${width}px`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      permissions: clipboardPermissions(browser)
    });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}conversation-tool-detail.html?theme=${width === 390 ? 'dark' : 'daylight'}`
      );
      const exec = page.getByTestId('exec');
      await exec.locator('summary').click();
      await expect(exec.locator('.tool-detail-heading')).toHaveText('run_command');
      await expect(exec.locator('.tool-source-text')).toHaveText('Command: printf test');
      await expect(exec.locator('.execution-detail')).toContainText('Working directory: /fixture');
      const cwd = exec.locator('.tool-cwd-value');
      await expect(cwd).toHaveText('/fixture');
      await expect(cwd).toHaveCSS(
        'color',
        await exec
          .locator('.tool-source-text')
          .evaluate((element) => getComputedStyle(element).color)
      );
      expect(await cwd.evaluate((element) => getComputedStyle(element).color)).not.toBe(
        await cwd.locator('..').evaluate((element) => getComputedStyle(element).color)
      );
      await expect(exec).toContainText('visible stdout');
      await expect(exec).toContainText('visible stderr');
      await expect(exec).not.toContainText('combined should not replace streams');
      const copyButton = exec.getByRole('button', { name: 'Copy public record' });
      await expect(copyButton).toHaveText('');
      await expect(exec).not.toContainText('may be truncated');
      for (const pre of await exec.locator('pre').all()) {
        await expect(pre).toHaveCSS('border-top-width', '0px');
        await expect(pre).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(pre).toHaveCSS('max-height', 'none');
      }
      const detailBox = await exec.locator('.tool-detail').boundingBox();
      const copyBox = await copyButton.boundingBox();
      expect(
        Math.abs(copyBox!.x + copyBox!.width + 8 - detailBox!.x - detailBox!.width)
      ).toBeLessThan(2);
      expect(copyBox!.y - detailBox!.y).toBeLessThan(12);

      await exec.getByRole('button', { name: 'Copy public record' }).click();
      await expect(page.getByTestId('copied')).toContainText('exec-a');
      const copied = JSON.parse((await page.getByTestId('copied').textContent()) ?? '{}');
      expect(copied.id).toBe('exec-a');
      expect(copied.payload.command).toBe('printf test');
      await expect(exec.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
      await page.getByTestId('empty').locator('summary').click();
      await expect(page.getByTestId('empty').locator('.execution-output')).toHaveCount(0);
      await expect(page.getByTestId('empty')).not.toContainText('No output');
      await expect(page.getByTestId('empty')).not.toContainText('stderr');
      await page.getByTestId('generic').locator('summary').click();
      await expectGenericDetail(page.getByTestId('generic').locator('.generic-detail'));
      await page.getByTestId('wait').locator('summary').click();
      await expect(page.getByTestId('wait')).toContainText('Wait failed');
      await expect(page.getByTestId('wait').locator('.tool-detail-heading')).toHaveText(
        'run_command_wait · Poll'
      );
      await expect(page.getByTestId('wait').locator('.tool-source-text')).toHaveText(
        'Command: pnpm test --filter fixture'
      );
      await page.getByTestId('declined').locator('summary').click();
      await expect(page.getByTestId('declined')).toContainText('Declined');
      await expect(page.getByTestId('declined')).not.toContainText(
        'toolPresentation.detail.DECLINED'
      );
      await page.getByTestId('finish').click();
      await expect(exec).toContainText('TAIL');
      await expect(exec).toContainText('[Truncated]');
      await expect(exec.locator('.execution-detail')).toHaveText(/\[Truncated\]\s+Exit 0$/, {
        useInnerText: true
      });
      await expect(exec).not.toContainText('visible stdout');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      await page.screenshot({
        path: testInfo.outputPath(`execution-${width}.png`),
        fullPage: true
      });
      await page.getByTestId('fail-copy').click();
      await exec.getByRole('button', { name: 'Copy public record' }).click();
      await expect(page.getByTestId('copy-error')).toHaveText('true');
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 390]) {
  for (const theme of ['daylight', 'dark']) {
    test(`tool details blend into the timeline at ${width}px in ${theme}`, async ({
      browser
    }, testInfo) => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      try {
        const page = await context.newPage();
        const reasoningQuery = theme === 'dark' ? '&reasoning-pair' : '';
        await page.goto(
          `${fixture.url}conversation-tool-detail.html?timeline=1&long=1&unified=1&theme=${theme}${reasoningQuery}`
        );
        const process = page.locator('.process-heading').first();
        if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
        const group = page.locator('.conversation-record-group').filter({ hasText: 'Command' });
        await group.locator(':scope > summary').click();
        const command = page.locator('.conversation-command-detail');
        await command.locator(':scope > summary').click();
        const detail = command.locator('.tool-detail');
        await expect(detail).toContainText('visible stdout');
        await expect(detail).toContainText('visible stderr');
        await expect(detail.locator('.tool-source-text')).toHaveCount(1);
        await expect(detail.locator('.execution-output')).toHaveCount(2);
        await expect(detail.locator('strong, dl, dt, dd')).toHaveCount(0);
        await expect(detail.locator('.tool-source-text')).toContainText(
          'Code: observe.result(await tools.run_command('
        );
        await expect(detail.locator('.execution-output > .tool-detail-meta')).toHaveText([
          'Output:',
          'stderr:'
        ]);
        await expect(detail.locator('.tool-output-text')).toHaveText([
          'visible stdout',
          'visible stderr'
        ]);
        await expect(detail).not.toContainText('Working directory:');
        const detailSurface = await detail.evaluate((element) => {
          const swatch = document.createElement('span');
          swatch.style.backgroundColor =
            'color-mix(in srgb, var(--mar-conversation-canvas), var(--mar-text-primary) 6%)';
          element.append(swatch);
          const expected = getComputedStyle(swatch).backgroundColor;
          swatch.remove();
          return { actual: getComputedStyle(element).backgroundColor, expected };
        });
        expect(detailSurface.actual).toBe(detailSurface.expected);
        const expand = detail.getByRole('button', { name: 'Show more', exact: true });
        if (await expand.isVisible()) await expand.click();
        const textBounds = await detail.locator('.tool-source-text').boundingBox();
        const titleBounds = await command.locator('.conversation-command-preview').boundingBox();
        expect(Math.abs(textBounds!.x - titleBounds!.x)).toBeLessThan(3);
        await expect(detail.locator('.tool-source-text')).toHaveCSS('font-weight', '400');

        await expectUnclippedDetail(detail.locator('.execution-detail'));

        const button = detail.getByRole('button', { name: 'Copy public record' });
        await expect(button).toHaveText('');
        const bounds = await detail.boundingBox();
        const copyBounds = await button.boundingBox();
        expect(
          Math.abs(copyBounds!.x + copyBounds!.width + 8 - bounds!.x - bounds!.width)
        ).toBeLessThan(2);
        for (const pre of await detail.locator('pre').all()) {
          await expect(pre).toHaveCSS('border-top-width', '0px');
          await expect(pre).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect(pre).toHaveCSS('overflow-y', 'visible');
          await expect(pre).toHaveCSS('overflow-x', 'visible');
          await expect(pre).toHaveCSS('max-height', 'none');
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true
        );
        const reasoning = page.locator('.reasoning-group');
        await reasoning.locator('summary').click();
        const thinking = reasoning.locator('.mar-conversation-detail-text');
        await expect(thinking).toContainText('Keep the changes focused.');
        if (reasoningQuery) await expect(thinking).toContainText('Check the shared reading start.');
        const thinkingBounds = await thinking.boundingBox();
        expect(Math.abs(thinkingBounds!.x - textBounds!.x)).toBeLessThan(1);
        const thinkingStyle = await thinking.evaluate((element) => ({
          fontSize: getComputedStyle(element).fontSize,
          lineHeight: getComputedStyle(element).lineHeight,
          color: getComputedStyle(element).color,
          expectedColor: getComputedStyle(element.closest('.conversation-item')!).color,
          background: getComputedStyle(element.closest('.mar-conversation-detail-body')!)
            .backgroundColor
        }));
        expect(thinkingStyle.fontSize).toBe('12px');
        expect(thinkingStyle.color).toBe(thinkingStyle.expectedColor);
        const read = page.locator('[data-tool-presentation="READ"]');
        await read.locator(':scope > summary').click();
        await read.locator('.conversation-tool-detail > summary').click();
        for (const kind of ['WEB_SEARCH', 'WEB_FETCH'])
          await openWebCall(page.locator(`[data-tool-presentation="${kind}"]`));
        await expect(
          page.locator('.conversation-tool-sources .mar-conversation-detail-text')
        ).toHaveCSS('font-size', thinkingStyle.fontSize);
        await expect(page.locator('.conversation-tool-sources a')).toHaveCSS(
          'font-size',
          thinkingStyle.fontSize
        );
        const subagent = page.locator('.subagent-group');
        await subagent.locator('.conversation-record-group > summary').click();
        await subagent.locator('.conversation-tool-detail > summary').click();
        const generic = page.locator('.tool-group:not(:has([data-tool-presentation]))');
        await generic.locator('.conversation-record-group > summary').click();
        await generic.locator('.conversation-tool-detail > summary').click();
        await expectGenericDetail(generic.locator('.generic-detail'));
        const surfaces = page.locator('.mar-conversation-detail-body');
        const search = page.locator('[data-tool-presentation="WEB_SEARCH"]');
        await expect(search.locator('.web-detail')).toBeVisible();
        await expect(search.locator('.web-output')).toHaveCount(0);
        await expect(search.locator('.mar-conversation-detail-body')).toHaveCount(1);
        await expect(surfaces).toHaveCount(7);
        for (const surface of await surfaces.all()) {
          const spacing = await surface.evaluate((element) => {
            const text = element.querySelector('.mar-conversation-detail-text')!;
            const heading = element.parentElement!.querySelector(':scope > summary')!;
            const title = heading.querySelector(
              ':scope > strong, :scope > span:not(.mar-disclosure-icon):not(.conversation-record-icon)'
            )!;
            return {
              hasTypeIcon: !!heading.querySelector(':scope > .conversation-record-icon'),
              left: element.getBoundingClientRect().left,
              textLeft: text.getBoundingClientRect().left,
              inset: text.getBoundingClientRect().left - element.getBoundingClientRect().left,
              expectedInset: parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.75,
              titleOffset: text.getBoundingClientRect().left - title.getBoundingClientRect().left
            };
          });
          expect(Math.abs(spacing.left - bounds!.x)).toBeLessThan(1);
          expect(Math.abs(spacing.textLeft - textBounds!.x)).toBeLessThan(1);
          expect(Math.abs(spacing.inset - spacing.expectedInset)).toBeLessThan(1);
          if (!spacing.hasTypeIcon) expect(Math.abs(spacing.titleOffset)).toBeLessThan(3);
          await expect(surface).toHaveCSS('background-color', thinkingStyle.background);
          const radius = await surface.evaluate((element) =>
            getComputedStyle(element).getPropertyValue('--mar-radius-surface').trim()
          );
          await expect(surface).toHaveCSS('border-radius', radius);
          const contents = surface.locator('.mar-conversation-detail-text');
          expect(await contents.count()).toBeGreaterThan(0);
          for (const content of await contents.all()) {
            await expect(content).toHaveCSS('font-size', thinkingStyle.fontSize);
            await expect(content).toHaveCSS('line-height', thinkingStyle.lineHeight);
          }
          await expect(surface).toHaveCSS('overflow-y', 'visible');
        }
        await expect(page.locator('.conversation-tool-sources a')).toHaveAttribute(
          'href',
          'https://example.com/docs'
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true
        );
        await page.setViewportSize({ width, height: 1600 });
        await page.evaluate(() => window.scrollTo(0, 0));
        await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
        await page.screenshot({
          path: testInfo.outputPath(`timeline-${theme}-${width}.png`),
          fullPage: true
        });
      } finally {
        await context.close();
      }
    });
  }
}

test('File deliveries preserve animated GIFs with the bounded thumbnail loader', async ({
  page
}) => {
  const requests: string[] = [];
  await page.route('**/api/delivery/demo.GIF*', (route) => {
    requests.push(new URL(route.request().url()).search);
    return route.fulfill({
      contentType: 'image/gif',
      body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    });
  });
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&delivery-scene=gif`
  );
  const image = page.locator('.file-delivery img');
  await expect(image).toHaveJSProperty('naturalWidth', 1);
  expect(requests).toEqual(['?originalGif=1']);
  await image.click();
  await expect(page.getByTestId('opened-file')).toHaveText(JSON.stringify(['demo.GIF', false]));
});

test('File deliveries appear after the final reply only on success', async ({ page }, testInfo) => {
  for (const scene of ['running', 'failed', 'single', 'multiple', 'mixed', 'mobile']) {
    await page.setViewportSize({ width: scene === 'mobile' ? 390 : 850, height: 930 });
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&delivery-scene=${scene}&locale=zh-CN&theme=${scene === 'mixed' ? 'dark' : 'light'}`
    );
    const timeline = page.locator('.conversation-timeline');
    const cards = timeline.locator('.file-delivery');
    await expect(timeline.locator('.agent-markdown').last()).toBeVisible();
    await expect(cards).toHaveCount(
      ['running', 'failed'].includes(scene) ? 0 : scene === 'single' ? 1 : 3
    );
    await expect(timeline.locator('.artifact')).toHaveCount(await cards.count());
    if (scene === 'failed' || scene === 'running') continue;
    expect((await cards.first().boundingBox())!.y).toBeGreaterThan(
      (await timeline.locator('.agent-markdown').last().boundingBox())!.y
    );
    const list = (await timeline.locator('.file-list').boundingBox())!;
    let bottom = list.y;
    for (const card of await cards.all()) {
      const box = (await card.boundingBox())!;
      expect(box.width).toBeCloseTo(list.width, 0);
      expect(box.y).toBeGreaterThanOrEqual(bottom);
      bottom = box.y + box.height;
    }
    if (scene === 'mobile') {
      const longFile = cards.nth(1);
      expect(await longFile.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await longFile.getByRole('button', { name: '渠道预算明细' }).click();
      await expect(page.getByTestId('opened-file')).toHaveText(
        JSON.stringify(['reports/' + 'quarterly'.repeat(16) + '.xlsx', false])
      );
    }
    if (scene === 'mixed') {
      await expect(timeline.getByRole('link', { name: /ZIP/ })).toBeVisible();
      await expect(timeline.getByRole('link', { name: '查看销售看板' })).toBeVisible();
    }
    await page.evaluate(() => document.fonts.ready);
    await timeline.screenshot({
      path: testInfo.outputPath(`delivery-${scene}.png`),
      animations: 'disabled'
    });
  }
});

test('File deliveries keep images in delivery order with compact, aligned icons', async ({
  page
}) => {
  await page.setViewportSize({ width: 960, height: 1100 });
  await page.route('**/api/delivery/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"/>'
    })
  );
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&delivery-scene=odd&locale=zh-CN`
  );
  const rows = page.locator('.file-delivery');
  await expect(rows.locator('strong')).toHaveText([
    '销售看板',
    '月度收入',
    '渠道预算明细',
    '月度订单',
    '季度复盘汇报',
    '用户增长'
  ]);
  await expect(rows.locator('img[data-image-state=ready]')).toHaveCount(3);
  await expect(rows.locator('img').first()).toHaveCSS('object-fit', 'cover');
  const firstRow = rows.first();
  await page.mouse.move(1, 1);
  const background = await firstRow.evaluate((el) => getComputedStyle(el).backgroundColor);
  await firstRow.getByRole('button', { name: '预览', exact: true }).hover();
  await expect(firstRow).not.toHaveCSS('background-color', background);
  await page.mouse.move(1, 1);
  await expect(firstRow).toHaveCSS('background-color', background);
  const checkAlignment = async () => {
    const boxes = await rows.evaluateAll((items) =>
      items.map((item) => ({
        row: item.getBoundingClientRect().toJSON(),
        title: item.querySelector('strong')!.getBoundingClientRect().left,
        image: item.querySelector('img')?.getBoundingClientRect().width
      }))
    );
    const first = boxes[0];
    if (!first) throw new Error('Expected file delivery rows');
    let previousBottom: number | undefined;
    for (const box of boxes) {
      expect(box.title).toBe(first.title);
      expect(box.row.height).toBe(first.row.height);
      if (previousBottom !== undefined) expect(box.row.top).toBeGreaterThan(previousBottom);
      previousBottom = box.row.bottom;
      if (box.image !== undefined) expect(box.image).toBeLessThanOrEqual(44);
    }
  };
  await checkAlignment();
  await page.setViewportSize({ width: 390, height: 1200 });
  await expect
    .poll(() =>
      rows.evaluateAll((items) => new Set(items.map((item) => item.getBoundingClientRect().x)).size)
    )
    .toBe(1);
  await checkAlignment();
});

test('File deliveries stay separate from the app and keep the latest eligible result for each path', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 840 });
  let failedImages = 0;
  await page.route('**/api/delivery/**', (route) => {
    if (route.request().url().includes('/charts/'))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="teal"/></svg>'
      });
    failedImages++;
    return route.fulfill({ status: 404 });
  });
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&mini-app-artifact=draft&locale=zh-CN&theme=dark`
  );
  const files = page.locator('.file-delivery');
  const chart = files.nth(1).getByRole('img');
  await expect(chart).toBeVisible();
  await expect(chart).toHaveAttribute(
    'src',
    '/api/delivery/charts/one.png?maxWidth=320&maxHeight=240'
  );
  await expect(files.nth(2).locator('.file-type-icon')).toBeVisible();
  await expect(files.locator('strong')).toHaveText([
    'Dashboard',
    'Chart',
    'Second chart',
    'Slides'
  ]);
  await expect(page.locator('.artifact')).toHaveCount(5);
  const app = page.locator('.artifact').filter({ hasText: 'Delivery probe' });
  await expect(app).toHaveCount(1);
  await expect(app.locator('.file-delivery')).toHaveCount(0);
  await expect(page.locator('.artifact.file-delivery')).toHaveCount(4);
  await expect(files.nth(1)).toContainText('charts/one.png');
  await expect(files.nth(2)).toContainText('other/one.png');
  const columns = () =>
    files.evaluateAll((rows) => new Set(rows.map((row) => row.getBoundingClientRect().x)).size);
  const checkGaps = async () => {
    const gaps = await page.locator('.artifact').evaluateAll((cards) =>
      cards.flatMap((card, i) => {
        const previous = cards[i - 1];
        return previous
          ? [card.getBoundingClientRect().top - previous.getBoundingClientRect().bottom]
          : [];
      })
    );
    expect(gaps).toHaveLength(4);
    for (const gap of gaps) expect(gap).toBeCloseTo(8, 3);
  };
  expect(await columns()).toBe(1);
  await checkGaps();
  await page.setViewportSize({ width: 960, height: 840 });
  await checkGaps();
  await expect.poll(columns).toBe(1);
  expect((await files.first().boundingBox())!.width).toBe((await app.boundingBox())!.width);
  expect((await files.last().boundingBox())!.width).toBe(
    (await files.first().boundingBox())!.width
  );
  await page
    .locator('.conversation-timeline')
    .screenshot({ path: testInfo.outputPath('delivery-app.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 840 });
  await expect.poll(columns).toBe(1);
  const result = page.getByTestId('opened-file');
  const title = files.first().getByRole('button', { name: 'Dashboard' });
  await page.mouse.move(1, 1);
  const background = await files.first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const initial = await title.evaluate((el) => getComputedStyle(el).color);
  await title.hover();
  await expect(title).toHaveCSS('cursor', 'pointer');
  await expect(title).toHaveCSS('text-decoration-line', 'none');
  await expect(title).toHaveCSS('color', initial);
  await expect(files.first()).not.toHaveCSS('background-color', background);
  await expect(page.getByRole('tooltip')).toHaveText('reports/dashboard.html');
  await expect(title).toHaveAccessibleDescription('reports/dashboard.html');
  await title.press('Enter');
  await expect(result).toHaveText(JSON.stringify(['reports/dashboard.html', false]));
  await chart.click();
  await expect(result).toHaveText(JSON.stringify(['charts/one.png', false]));
  await files
    .nth(2)
    .locator('.file-type-icon')
    .click({ modifiers: ['Control'] });
  await expect(result).toHaveText(JSON.stringify(['other/one.png', true]));
  const preview = files.first().getByRole('button', { name: '预览', exact: true });
  await preview.click();
  await expect(result).toHaveText(JSON.stringify(['reports/dashboard.html', false]));
  await preview.click({ modifiers: ['Control'] });
  await expect(result).toHaveText(JSON.stringify(['reports/dashboard.html', true]));
  await files
    .nth(1)
    .getByRole('button', { name: '预览' })
    .click({ modifiers: ['Meta'] });
  await expect(result).toHaveText(JSON.stringify(['charts/one.png', true]));
  await expect(files.getByRole('button', { name: '预览', exact: true })).toHaveCount(4);
  expect(failedImages).toBe(1);
  expect(await files.first().evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('Mini App artifact starts extension confirmation only from its preview action', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&mini-app-artifact=extension&locale=zh-CN&theme=dark`
  );
  const card = page.locator('.artifact');
  const title = card.getByText('Delivery probe', { exact: true });
  await page.mouse.move(1, 1);
  const background = await card.evaluate((el) => getComputedStyle(el).backgroundColor);
  await title.hover();
  await expect(card).toHaveCSS('background-color', background);
  await expect(title).toHaveCSS('text-decoration-line', 'none');
  await expect(card.locator('.identity')).not.toHaveAttribute('title');
  const confirm = page.getByRole('button', { name: '开始预览' });
  await card.locator('.artifact-icon').click();
  await title.click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const preview = card.getByRole('button', { name: '预览扩展' });
  await expect(preview.locator('.mar-ui-button__icon:first-child svg')).toBeVisible();
  await expect(preview).toBeEnabled();
  await card.getByRole('button', { name: '发布', exact: true }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(preview).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirm).toBeVisible();
});

test('Mini App artifact previews its widget from the title or the preview action', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&mini-app-artifact=widget&locale=en-US`
  );
  const card = page.locator('.artifact');
  await expect(card.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const identity = card.getByRole('button', { name: 'Delivery probe', exact: true });
  await expect(identity).toHaveAccessibleDescription(/Published.*Widget details/i);
  await identity.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Delivery probe' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const preview = card.getByRole('button', { name: 'Preview widget' });
  await expect(preview.locator('.mar-ui-button__icon:first-child svg')).toBeVisible();
  await preview.click();
  await expect(page.getByRole('dialog', { name: 'Delivery probe' })).toBeVisible();
});

test('Mini App artifact uses card hover and matching preview and publish controls', async ({
  page
}) => {
  for (const theme of ['daylight', 'dark']) {
    await page.goto(
      `${fixture.url}conversation-tool-detail.html?timeline&mini-app-artifact=draft&locale=zh-CN&theme=${theme}`
    );
    const card = page.locator('.artifact');
    const title = card.getByText('Delivery probe', { exact: true });
    const embedded = card.getByRole('button', { name: '预览', exact: true });
    const preview = card.getByRole('link', { name: '独立预览' });
    const publish = card.getByRole('button', { name: '发布', exact: true });
    await expect(publish).toBeVisible();
    await page.mouse.move(1, 1);
    const color = await title.evaluate((el) => getComputedStyle(el).color);
    const background = await card.evaluate((el) => getComputedStyle(el).backgroundColor);
    await title.hover();
    await expect(title).toHaveCSS('color', color);
    await expect(card).not.toHaveCSS('background-color', background);
    await expect(title).toHaveCSS('cursor', 'pointer');
    await expect(title).toHaveCSS('text-decoration-line', 'none');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(preview).toHaveAttribute('target', '_blank');
    await page.mouse.move(1, 1);
    await preview.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(card.locator('.identity')).toBeFocused();
    await expect(card.locator('.identity')).not.toHaveCSS('outline-style', 'none');
    await expect(title).toHaveCSS('color', color);
    await page.keyboard.press('Tab');
    for (const action of [embedded, preview, publish]) {
      await expect(action).toHaveClass(/mar-ui-button--inline/);
      await expect(action.locator('.mar-ui-button__icon:first-child svg')).toBeVisible();
      if (action !== embedded) await page.keyboard.press('Tab');
      await expect(action).toBeFocused();
      await expect(action).not.toHaveCSS('outline-style', 'none');
    }
    await page.mouse.move(1, 1);
    // Test the pressed style without letting a native link drag take over the pointer.
    await preview.evaluate((link) =>
      link.addEventListener('dragstart', (event) => event.preventDefault(), { once: true })
    );
    for (const action of [embedded, preview, publish]) {
      const idle = await action.evaluate((el) => getComputedStyle(el).color);
      await action.hover();
      await expect(action).not.toHaveCSS('color', idle);
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await page.mouse.down();
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await page.mouse.move(1, 1);
      await page.mouse.up();
      await expect(action).toHaveCSS('color', idle);
    }
    expect((await preview.boundingBox())!.height).toBe((await publish.boundingBox())!.height);
    const dialog = page.getByRole('dialog', { name: 'Delivery probe' });
    for (const close of ['button', 'escape']) {
      await title.click();
      await expect(dialog).toBeVisible();
      if (close === 'button') await dialog.locator('.mar-ui-dialog__close').click();
      else {
        await page.mouse.move(1, 1);
        await page.keyboard.press('Escape');
      }
      await expect(dialog).toBeHidden();
      await expect(card.locator('.identity')).toBeFocused();
      await expect(card.locator('.identity')).toHaveCSS('outline-style', 'none');
      await expect(card).toHaveCSS('background-color', background);
      await expect(title).toHaveCSS('color', color);
    }
  }
});

test('Mini App artifact opens only on demand and switches surface without changing snapshot', async ({
  page
}) => {
  const appId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    snapshotId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const refs: unknown[] = [];
  await page.route('**/api/experimental/apps/*/preview', (route) => {
    const data = route.request().postDataJSON();
    refs.push(data);
    return route.fulfill({
      json: { url: `/apps/${appId}/snapshots/${snapshotId}/#preview=${data.surface}` }
    });
  });
  await page.route('**/api/experimental/apps/*/runtime', (route) => {
    const surface = route.request().postDataJSON().token;
    return route.fulfill({
      json: {
        appId,
        userId: '1',
        runtimeId: surface,
        credential: 'fixture',
        bridgeId: 'fixture',
        snapshotId,
        manifest: { name: 'Delivery probe', apiRevision: 1 },
        icon: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        surface,
        mode: 'preview',
        entry: '/fixture/' + surface,
        expiresAt: Date.now() + 600000
      }
    });
  });
  await page.route('**/mini-app-sdk.js', (route) =>
    route.fulfill({
      path: 'mar-web-console/public/mini-app-sdk.js',
      contentType: 'text/javascript'
    })
  );
  await page.route('**/fixture/*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body:
        '<script src="/mini-app-sdk.js" data-bridge="fixture"></script>' +
        new URL(route.request().url()).pathname
    })
  );
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&mini-app-artifact&locale=zh-CN&theme=dark`
  );
  const card = page.locator('.artifact .identity');
  await expect(card).toBeVisible();
  await expect(page.locator('.artifact')).toHaveCount(1);
  await expect(card.locator('.artifact-icon svg')).toBeVisible({ timeout: 2000 });
  await expect(card.locator('.artifact-icon')).toHaveText('');
  const tile = card.locator('.artifact-icon');
  const panel = page.locator('.artifact');
  const themed = await panel.evaluate((el) => {
    const style = getComputedStyle(el);
    return [
      '--mar-reply-emphasis',
      '--mar-conversation-process',
      '--mar-conversation-surface',
      '--mar-conversation-border'
    ].map((token) => style.getPropertyValue(token).trim());
  });
  const actual = await panel.evaluate((el) => {
    const tile = el.querySelector('.artifact-icon')!;
    return [
      getComputedStyle(tile.querySelector('svg')!).color,
      getComputedStyle(tile).backgroundColor,
      getComputedStyle(el).backgroundColor,
      getComputedStyle(el).borderTopColor
    ];
  });
  expect(actual.map(resolvedColorToHex)).toEqual(themed);
  await panel.evaluate((el) => el.style.setProperty('--mar-conversation-process', '#283450'));
  await expect(tile).toHaveCSS('background-color', 'rgb(40, 52, 80)');
  await panel.evaluate((el) => el.style.removeProperty('--mar-conversation-process'));
  const actions = page.locator('.delivery-actions');
  await expect(
    actions.getByRole('link', { name: '独立预览' }).locator('.mar-ui-button__icon:first-child svg')
  ).toHaveCount(1);
  await expect(actions.getByRole('button', { name: /固定/u })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: '发布', exact: true })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: '分享' }).locator('svg')).toBeVisible();
  const reply = page.getByText('The command finished.', { exact: true });
  await expect(reply).toBeVisible();
  expect((await card.boundingBox())!.y).toBeGreaterThan((await reply.boundingBox())!.y);
  await expect(actions.getByRole('link', { name: '独立预览' })).toHaveAttribute(
    'href',
    `/apps/${appId}/snapshots/${snapshotId}/`
  );
  expect(refs).toEqual([]);
  await tile.click();
  const modal = page.getByRole('dialog', { name: 'Delivery probe' });
  const preview = modal.frameLocator('iframe');
  async function checkSurface(surface: string) {
    await expect(preview.locator('body')).toHaveText('/fixture/' + surface);
    await expect(preview.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(
      await preview
        .locator('body')
        .evaluate(() =>
          (
            window as Window & { mar?: { app: { context: { get(): unknown } } } }
          ).mar?.app.context.get()
        )
    ).toMatchObject({ surface, apiRevision: 1 });
  }
  await checkSurface('standalone');
  await expect(modal.locator('header img')).toBeVisible();
  await modal.locator('.actions button').first().click();
  await checkSurface('widget');
  await expect(modal.locator('iframe')).toHaveCount(1);
  expect(refs).toEqual([
    { snapshotId, surface: 'standalone' },
    { snapshotId, surface: 'widget' }
  ]);
  await page.keyboard.press('Escape');
  await expect(modal).not.toBeVisible();
  await expect(card).toBeVisible();
  await actions.getByRole('button', { name: '预览', exact: true }).click();
  await checkSurface('standalone');
  await page.keyboard.press('Escape');
  await expect(modal).not.toBeVisible();
  const share = page.getByRole('button', { name: '分享', exact: true });
  const dialog = page.getByRole('dialog', { name: '分享' });
  for (const close of ['escape', 'button', 'escape']) {
    await share.click();
    await expect(dialog.getByText('暂无分享链接')).toBeVisible();
    if (close === 'escape') await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).not.toBeVisible();
  }
});
