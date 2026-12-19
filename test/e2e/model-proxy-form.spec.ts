import { test, expect } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
const inlineModel = {
  id: 'inline',
  name: 'Inline model',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.invalid',
  modelId: 'fixture',
  contextWindowTokens: 200000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['medium'],
  defaultReasoningEffort: 'medium',
  titleGeneration: false,
  codeMode: true,
  hostedWebSearch: false,
  responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
  enabled: true,
  sortOrder: 0,
  access: 'PUBLIC',
  credentialType: 'INLINE_API_KEY',
  credentialConfigured: true
};
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/model-proxy.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const locale of ['zh-CN', 'en-US'] as const) {
  for (const mobile of [false, true]) {
    test(`model SOCKS5 edit and clear ${locale} ${mobile ? 'mobile dark' : 'desktop light'}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize(
        mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }
      );
      const proxy = 'socks5://user:private-password@proxy.invalid:1080';
      let currentProxy: string | null = proxy;
      const writes: Record<string, unknown>[] = [];
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        let body: unknown;
        if (path.endsWith('/connection')) body = { details: { socks5Url: currentProxy } };
        else if (route.request().method() === 'PUT' || route.request().method() === 'POST') {
          const input = route.request().postDataJSON() as Record<string, unknown>;
          writes.push(input);
          currentProxy = input.socks5Url as string | null;
          body = {};
        } else if (path.endsWith('/models'))
          body = {
            models: [{ ...inlineModel, proxyConfigured: currentProxy !== null }]
          };
        else body = { credentials: [] };
        await route.fulfill({ json: body });
      });
      await page.goto(
        `${fixture.url}model-proxy.html?locale=${locale}&theme=${mobile ? 'dark' : 'light'}`
      );
      if (mobile) await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const edit = locale === 'zh-CN' ? '编辑' : 'Edit';
      const copy = locale === 'zh-CN' ? '复制' : 'Duplicate';
      const save = locale === 'zh-CN' ? '保存' : 'Save';
      await page.getByRole('button', { name: edit, exact: true }).click();
      const dialog = page.getByRole('dialog');
      const reasoningEfforts = dialog.getByRole('group').filter({
        has: page.getByRole('checkbox', { name: 'medium', exact: true })
      });
      await expect(reasoningEfforts).toHaveAccessibleName(
        locale === 'zh-CN' ? '支持的思考强度' : 'Supported reasoning efforts'
      );
      await expect(
        reasoningEfforts.getByRole('checkbox', { name: 'medium', exact: true })
      ).toBeChecked();
      const inputs = dialog.getByRole('group', {
        name: locale === 'zh-CN' ? '支持的输入类型' : 'Supported input types',
        exact: true
      });
      const inputNames =
        locale === 'zh-CN' ? ['文本', '图片', '音频', '视频'] : ['Text', 'Image', 'Audio', 'Video'];
      const options = inputs.getByRole('checkbox');
      await expect(options).toHaveCount(4);
      for (const [index, name] of inputNames.entries()) {
        await expect(options.nth(index)).toHaveAccessibleName(name);
        if (index) await expect(options.nth(index)).toBeEnabled();
      }
      await expect(options.first()).toBeChecked();
      await expect(options.first()).toBeDisabled();
      const rows = await options.evaluateAll((items) =>
        items.map((item) => Math.round(item.getBoundingClientRect().top))
      );
      expect(new Set(rows).size).toBe(1);
      const capabilities = dialog.getByRole('group', {
        name: locale === 'zh-CN' ? '模型能力' : 'Model capabilities',
        exact: true
      });
      const capabilityNames =
        locale === 'zh-CN'
          ? [
              '对话模型',
              '支持 Subagent',
              '统一 Compact',
              '会话标题命名',
              'Code Mode',
              '使用资源 URL',
              '支持 Web 搜索',
              'Responses 服务端续接'
            ]
          : [
              'Conversation model',
              'Supports Subagent',
              'Unified Compact',
              'Session title generation',
              'Code Mode',
              'Use resource URLs',
              'Web search',
              'Server-side Responses continuation'
            ];
      await expect(capabilities.getByRole('checkbox')).toHaveCount(capabilityNames.length);
      for (const name of capabilityNames)
        await expect(capabilities.getByRole('checkbox', { name, exact: true })).toHaveCount(1);
      const layout = await capabilities.evaluate((group) => {
        const bounds = group.getBoundingClientRect();
        const boxes = Array.from(group.querySelectorAll('.mar-ui-checkbox'), (option) =>
          option.getBoundingClientRect()
        );
        const sameRowGaps = boxes.slice(1).flatMap((current, index) => {
          const previous = boxes[index]!;
          return Math.abs(current.top - previous.top) < 1 ? [current.left - previous.right] : [];
        });
        return {
          columns: new Set(boxes.map((box) => Math.round(box.left))).size,
          minGap: Math.min(...sameRowGaps),
          hasNeighbors: sameRowGaps.length > 0,
          wraps: boxes.some((box) => box.top > boxes[0]!.bottom - 1),
          fits: boxes.every((box) => box.left >= bounds.left && box.right <= bounds.right + 1)
        };
      });
      expect(layout.columns).toBe(mobile ? 2 : 3);
      expect(layout.fits).toBe(true);
      expect(layout.hasNeighbors).toBe(true);
      expect(layout.minGap).toBeGreaterThanOrEqual(12);
      if (mobile) expect(layout.wraps).toBe(true);
      const imageInputLabel = inputNames[1]!;
      const imageInput = inputs.getByRole('checkbox', { name: imageInputLabel, exact: true });
      await expect(imageInput).not.toBeChecked();
      await inputs.getByText(imageInputLabel, { exact: true }).click();
      await expect(imageInput).toBeChecked();
      if (mobile) {
        for (const [width, columns] of [
          [640, 2],
          [320, 1]
        ] as const) {
          await page.setViewportSize({ width, height: 844 });
          await expect
            .poll(() =>
              capabilities
                .getByRole('checkbox')
                .evaluateAll(
                  (items) =>
                    new Set(items.map((item) => Math.round(item.getBoundingClientRect().left))).size
                )
            )
            .toBe(columns);
          await expect(options.first()).toBeChecked();
          await expect(imageInput).toBeChecked();
        }
        await page.setViewportSize({ width: 390, height: 844 });
      }
      await capabilities.screenshot({ path: testInfo.outputPath('model-capabilities.png') });
      const identityFields = dialog.locator('.model-grid').filter({
        hasText: locale === 'zh-CN' ? '协议' : 'Protocol'
      });
      const modelName = identityFields.getByRole('textbox');
      await expect(modelName).toHaveValue(inlineModel.name);
      const inputSurface = identityFields.locator('.mar-ui-input');
      const selectSurface = identityFields.locator('.mar-ui-select__field');
      await modelName.fill('');
      await dialog.locator('.mar-ui-dialog__body').evaluate((body) => {
        body.scrollTop = body.scrollHeight;
      });
      await dialog.getByRole('button', { name: save, exact: true }).click();
      await expect(modelName).toBeFocused();
      await expect(identityFields.getByRole('alert')).toBeInViewport({ ratio: 1 });
      expect(writes).toEqual([]);
      if (!mobile) {
        const [nameBox, protocolBox] = await Promise.all([
          inputSurface.boundingBox(),
          selectSurface.boundingBox()
        ]);
        expect(Math.abs(nameBox!.y - protocolBox!.y)).toBeLessThanOrEqual(1);
      }
      await modelName.fill(inlineModel.name);
      await modelName.blur();
      await expect(identityFields.getByRole('alert')).toHaveCount(0);
      await page.mouse.move(0, 0);
      await expect
        .poll(async () => {
          const [inputShadow, selectShadow] = await Promise.all(
            [inputSurface, selectSurface].map((surface) =>
              surface.evaluate((element) => getComputedStyle(element).boxShadow)
            )
          );
          return inputShadow !== 'none' && inputShadow === selectShadow;
        })
        .toBe(true);
      const proxyLabel = locale === 'zh-CN' ? 'SOCKS5 代理' : 'SOCKS5 proxy';
      const input = dialog.getByLabel(proxyLabel, { exact: true });
      await expect(input).toHaveValue(proxy);
      await expect(input).toHaveAttribute('type', 'password');
      const proxyField = dialog.locator('.mar-ui-form-item').filter({
        has: page.getByLabel(proxyLabel, { exact: true })
      });
      await input.focus();
      await expect(proxyField).toHaveCount(1);
      await expect(proxyField.locator('.mar-form-hint')).toHaveCount(0);
      await expect(input).toHaveAttribute(
        'placeholder',
        locale === 'zh-CN' ? 'socks5://主机:端口' : 'socks5://host:port'
      );
      await expect(proxyField.getByRole('button')).toHaveCount(0);
      await expect(input).toHaveAccessibleDescription('');
      await input.fill('http://proxy.invalid:1080');
      await dialog.getByRole('button', { name: save, exact: true }).click();
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(dialog.getByRole('alert').filter({ hasText: /socks5/i })).toBeVisible();
      expect(writes).toEqual([]);
      await input.fill(proxy);
      await page.screenshot({ path: testInfo.outputPath('model-proxy.png'), fullPage: true });
      await dialog.getByRole('button', { name: save, exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(writes).toHaveLength(1);
      expect(writes[0]?.socks5Url).toBe(proxy);
      expect(writes[0]?.inputCapabilities).toEqual(['TEXT', 'IMAGE']);
      await page.getByRole('button', { name: copy, exact: true }).click();
      await expect(input).toHaveValue(proxy);
      await input.fill('');
      await dialog.getByRole('button', { name: save, exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(writes[1]?.socks5Url).toBeNull();
      await page.getByRole('button', { name: edit, exact: true }).click();
      await expect(input).toBeEmpty();
      const bounds = await dialog.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.width).toBeLessThanOrEqual(mobile ? 390 : 1280);
    });
  }
}

test('proxy transport tests require a compatible Node and use standard Select states', async ({
  page
}, testInfo) => {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({
      json: path.endsWith('/models')
        ? { models: [{ ...inlineModel, proxyConfigured: true }] }
        : { credentials: [] }
    });
  });
  await page.goto(`${fixture.url}model-proxy.html?locale=en-US&test-node=legacy`);
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByText('No online Node supports this model transport configuration.', { exact: true })
  ).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}model-proxy.html?locale=en-US&test-node=socks5&theme=dark`);
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const nodeCombobox = { name: 'Execution Node', exact: true };
  const select = dialog.getByRole('combobox', nodeCombobox);
  await select.click();
  const list = dialog.getByRole('listbox');
  await expect(list).toHaveAccessibleName('Execution Node');
  const node = list.getByRole('option', { name: 'Fixture Node', exact: true });
  const backup = list.getByRole('option', { name: 'Backup Node', exact: true });
  await expect(backup).toBeVisible();
  await node.hover();
  await expect(node).toHaveAttribute('aria-selected', 'false');
  await expect(node).toHaveCSS('outline-style', 'none');
  const { leftGap, rightGap, fill, hover } = await node.evaluate((row) => {
    const popup = row.closest<HTMLElement>('[role="listbox"]')!;
    const { left, right } = popup.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    const style = getComputedStyle(popup);
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-ui-overlay-row-hover, var(--mar-ui-fill-row-hover))';
    row.append(probe);
    const hover = getComputedStyle(probe).color;
    probe.remove();
    return {
      leftGap: bounds.left - left - parseFloat(style.borderLeftWidth),
      rightGap: right - parseFloat(style.borderRightWidth) - bounds.right,
      fill: getComputedStyle(row).backgroundColor,
      hover
    };
  });
  expect(leftGap).toBeCloseTo(5, 0);
  expect(rightGap).toBeCloseTo(5, 0);
  expect(fill).toBe(hover);
  await page.screenshot({ path: testInfo.outputPath('model-test-node-hover.png') });
  await select.pressSequentially('fixture');
  await expect(select).toHaveValue('fixture');
  await expect(backup).toBeHidden();
  await expect(node).toBeVisible();
  await select.press('ArrowDown');
  await expect(node).toHaveCSS('outline-style', 'solid');
  await expect(select).toHaveAttribute('aria-activedescendant', (await node.getAttribute('id'))!);
  await list.screenshot({ path: testInfo.outputPath('model-test-node-keyboard.png') });
  await node.hover({ position: { x: 12, y: 12 } });
  await expect(node).toHaveCSS('outline-style', 'none');
  // Filtering out the active option must leave Enter with nothing to select.
  await select.press('End');
  await select.pressSequentially('-missing');
  await expect(list.getByRole('option')).toHaveCount(0);
  await expect(select).not.toHaveAttribute('aria-activedescendant', /.+/);
  await select.press('Enter');
  await expect(list).toBeVisible();
  await expect(select).toHaveValue('fixture-missing');
  await select.press('Escape');
  await expect(list).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(select).toBeFocused();
  await expect(select).toHaveValue('');
  await select.pressSequentially('fixture');
  await select.press('ArrowDown');
  await select.press('Enter');
  await expect(select).toHaveAttribute('placeholder', 'Fixture Node');
  // The non-input end of the field must also open without a keyboard outline.
  const field = dialog.locator('.mar-ui-select__field').filter({
    has: page.getByRole('combobox', nodeCombobox)
  });
  const bounds = (await field.boundingBox())!;
  await field.click({ position: { x: bounds.width - 18, y: bounds.height / 2 } });
  await expect(node).toHaveAttribute('aria-selected', 'true');
  await expect(node).toHaveCSS('outline-style', 'none');
});
