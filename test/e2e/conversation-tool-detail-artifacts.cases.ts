import {
  fixture,
  expectUnclippedDetail,
  openWebCall
} from './support/conversation-tool-detail-fixture.js';
import {
  readCopiedText,
  grantClipboardPermissions,
  clipboardPermissions
} from './support/clipboard.js';
import { expect, test, type Locator } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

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
test('File deliveries recover a missing thumbnail only when that file changes', async ({
  page
}) => {
  let reads = 0;
  await page.route('**/api/delivery/todolist.png*', (route) =>
    ++reads === 1
      ? route.fulfill({ status: 404 })
      : route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"/>'
        })
  );
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&delivery-scene=redelivery`
  );
  const fallback = page.locator('.file-delivery .file-type-icon');
  await expect(fallback).toBeVisible();
  await page.getByTestId('other-change').click();
  await expect(page.locator('.file-change-group').first()).toBeVisible();
  await expect(fallback).toBeVisible();
  expect(reads).toBe(1);
  await page.getByTestId('modify').click();
  await expect(page.locator('.file-delivery img')).toHaveJSProperty('naturalWidth', 90);
  expect(reads).toBe(2);
  await page.getByTestId('modify-absolute').click();
  await expect.poll(() => reads).toBe(3);
  await expect(page.locator('.file-delivery img')).toHaveJSProperty('naturalWidth', 90);
});
test('File deliveries reload a changed image at the same path on a later turn', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests: string[] = [];
  await page.route('**/api/delivery/todolist.png*', (route) => {
    requests.push(route.request().url());
    return route.fulfill({
      headers: { 'cache-control': 'private, no-store' },
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${requests.length === 1 ? 100 : 200}" height="100"/>`
    });
  });
  await page.goto(
    `${fixture.url}conversation-tool-detail.html?timeline&file-delivery&delivery-scene=redelivery`
  );
  const images = page.locator('.file-delivery img');
  await expect(images.first()).toHaveJSProperty('naturalWidth', 100);
  await page.getByTestId('redeliver').click();
  await expect(images).toHaveCount(2);
  await expect(images.last()).toHaveJSProperty('naturalWidth', 200);
  await expect(images.first()).toHaveJSProperty('naturalWidth', 200);
  expect(requests).toHaveLength(2);
  expect(new Set(requests).size).toBe(2);
  await images.last().click();
  await expect(page.getByTestId('opened-file')).toHaveText(JSON.stringify(['todolist.png', false]));
});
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
  expect(requests).toEqual([expect.stringMatching(/^\?revision=\d+-\d+&originalGif=1$/u)]);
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
    /^\/api\/delivery\/charts\/one\.png\?revision=\d+-\d+&maxWidth=320&maxHeight=240$/u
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
