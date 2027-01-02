import { test, expect, type Route } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { credential } from './support/web-codex-credentials-fixture.js';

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

for (const [label, networkProxy, socks5Url] of [
  ['PROXY', { id: 'proxy-1', status: 'AVAILABLE', name: 'PROXY' }, null],
  ['代理已禁用。', { id: 'proxy-1', status: 'DISABLED' }, null],
  ['不使用代理', undefined, null],
  ['socks5://proxy.invalid:1080', undefined, 'socks5://proxy.invalid:1080']
] as const) {
  const scenario = networkProxy?.status ?? (socks5Url ? 'inline proxy' : 'no proxy');
  test(`OAuth credential details use consistent typography for ${scenario}`, async ({ page }) => {
    let savedUrl: string | null = socks5Url;
    let delay: Promise<void> | undefined;
    const item = credential();
    const details = () => ({
      credential: savedUrl
        ? credential({
            proxy: {
              configured: true,
              host: new URL(savedUrl).hostname,
              port: 1080,
              hasUsername: false
            }
          })
        : item,
      networkProxy,
      socks5Url: savedUrl
    });
    await page.route('**/api/**', async (route) => {
      if (delay) await delay;
      const path = new URL(route.request().url()).pathname;
      const json = path.endsWith('/models')
        ? { models: [] }
        : path.endsWith(`/${item.id}`)
          ? { details: details() }
          : { credentials: [item] };
      return route.fulfill({ json });
    });
    await page.goto(`${fixture.url}model-proxy.html?locale=zh-CN&theme=dark`);
    await page.getByText('OAuth 凭据', { exact: true }).first().click();
    await page.getByText(item.name, { exact: true }).click();
    const dialog = page.getByRole('dialog');
    const proxy = socks5Url
      ? dialog.locator('.credential-proxy-url code')
      : dialog.getByText(label, { exact: true });
    await expect(proxy).toBeVisible();
    const body = await dialog.getByText(item.name, { exact: true }).evaluate((el) => {
      const { fontFamily, fontSize } = getComputedStyle(el);
      return { fontFamily, fontSize };
    });
    const id = dialog.getByText(item.id, { exact: true });
    await expect(id).toHaveCSS('font-size', body.fontSize);
    const mono = await id.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(mono).not.toBe(body.fontFamily);
    await expect(proxy).toHaveCSS('font-family', socks5Url ? mono : body.fontFamily);
    await expect(proxy).toHaveCSS('font-size', body.fontSize);
    if (socks5Url) {
      await expect(dialog).not.toContainText(socks5Url);
      await expect(dialog.locator('.credential-proxy-url input')).toHaveCount(0);
      const eye = dialog.getByRole('button', { name: '显示密码' });
      await expect(eye).toHaveAttribute('aria-pressed', 'false');
      await eye.click();
      await expect(proxy).toHaveText(socks5Url);
      await expect(eye).toHaveAttribute('aria-pressed', 'true');
      await eye.press('Space');
      await expect(dialog).not.toContainText(socks5Url);
      await eye.press('Enter');
      const relogin = dialog.getByRole('button', { name: '重新登录' });
      await page.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }), {
        times: 1
      });
      await relogin.click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(proxy).toHaveText(socks5Url);
      savedUrl = 'socks5://updated.invalid:1080';
      await dialog.getByRole('button', { name: '重新登录' }).click();
      const editor = dialog.locator('.network-proxy-field input[type=password]');
      await expect(editor).toHaveValue(savedUrl);
      await editor.fill(socks5Url);
      const mode = dialog.locator('.network-proxy-field').getByRole('combobox').first();
      await mode.click();
      await page.getByRole('option', { name: '不使用代理' }).click();
      await mode.click();
      await page.getByRole('option', { name: '自定义 SOCKS5 地址' }).click();
      await expect(editor).toHaveValue(socks5Url);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.getByText(item.name, { exact: true }).click();
      await expect(eye).toHaveAttribute('aria-pressed', 'false');
      await expect(proxy).not.toContainText(savedUrl);
      await eye.click();
      await expect(proxy).toHaveText(savedUrl);
      const gate = Promise.withResolvers<void>();
      delay = gate.promise;
      const request = page.waitForRequest(`**/${item.id}`);
      await relogin.click();
      const pending = await request;
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      gate.resolve();
      await (await pending.response())?.finished();
      await page.getByText(item.name, { exact: true }).click();
      await expect(proxy).not.toContainText(savedUrl);
      await eye.click();
      await expect(proxy).toHaveText(savedUrl);
      await expect(dialog).toHaveCount(1);
    }
  });
}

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
      const input = dialog.getByLabel(proxyLabel, { exact: true }).and(page.locator('input'));
      await expect(input).toHaveValue(proxy);
      await expect(input).toHaveAttribute('type', 'password');
      const proxyField = dialog.locator('.mar-ui-form-item').filter({
        has: page.getByLabel(proxyLabel, { exact: true }).and(page.locator('input'))
      });
      await input.focus();
      await expect(proxyField).toHaveCount(1);
      await expect(proxyField.locator('.mar-form-hint')).toHaveCount(0);
      await expect(input).toHaveAttribute(
        'placeholder',
        locale === 'zh-CN' ? 'socks5://主机:端口' : 'socks5://host:port'
      );
      const toggle = proxyField.getByRole('button', {
        name: locale === 'zh-CN' ? '显示密码' : 'Show password'
      });
      await toggle.click();
      await expect(input).toHaveAttribute('type', 'text');
      await expect(input).toHaveValue(proxy);
      await toggle.click();
      await expect(input).toHaveAttribute('type', 'password');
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
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(writes).toHaveLength(1);
      await proxyField.getByRole('combobox').first().click();
      await page
        .getByRole('option', {
          name: locale === 'zh-CN' ? '不使用代理' : 'No proxy',
          exact: true
        })
        .click();
      await dialog.getByRole('button', { name: save, exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(writes[1]?.socks5Url).toBeNull();
      await page.getByRole('button', { name: edit, exact: true }).click();
      await expect(input).toHaveCount(0);
      await expect(
        dialog
          .locator('.network-proxy-field')
          .getByText(locale === 'zh-CN' ? '不使用代理' : 'No proxy', { exact: true })
          .filter({ visible: true })
      ).toBeVisible();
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

test('network proxy management separates validation, rejected writes, and failed readback', async ({
  page
}) => {
  const row = {
    id: 'proxy-1',
    name: 'East',
    revision: 1,
    enabled: true,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    createdAt: 1797768800000,
    updatedAt: 1797768800000
  };
  let reads = 0;
  let writes = 0;
  let readback: Route | undefined;
  await page.route('**/api/network-proxies**', async (route) => {
    if (route.request().method() === 'PATCH') {
      if (++writes === 1) return route.fulfill({ status: 409 });
      row.name = route.request().postDataJSON().name;
      row.revision++;
      return route.fulfill({ json: row });
    }
    if (++reads === 2) {
      readback = route;
      return;
    }
    return route.fulfill({
      json: { items: [{ ...row, name: reads > 2 ? 'Verified' : row.name }] }
    });
  });
  await page.goto(`${fixture.url}model-proxy.html?locale=zh-CN&proxies`);
  await page.getByRole('button', { name: '编辑' }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('名称', { exact: true });
  const save = dialog.getByRole('button', { name: '保存' });
  await name.fill('');
  await save.click();
  await expect(dialog.getByText(/请输入代理名称/)).toBeVisible();
  expect(writes).toBe(0);
  await name.fill('West');
  await save.click();
  await expect(page.getByText(/保存代理失败/)).toBeVisible();
  await expect(name).toHaveValue('West');
  await page.locator('.mar-message-close').click();
  await save.click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => Boolean(readback)).toBe(true);
  const messages = page.locator('.mar-message-text');
  await expect(messages).toHaveText(['已保存代理']);
  await expect(page.getByRole('button', { name: 'West' })).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  const finished = page.waitForEvent(
    'requestfinished',
    (request) => request === readback?.request()
  );
  await readback!.fulfill({ status: 503 });
  await finished;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect(messages).toHaveText(['已保存代理']);
  await expect(page.getByRole('button', { name: 'West' })).toBeVisible();
  await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.getByRole('button', { name: 'Verified' })).toBeVisible();
  expect(writes).toBe(2);
});

test('network proxy management retries initial failure inline and keeps rows after refresh failure', async ({
  page
}) => {
  let reads = 0;
  await page.route('**/api/network-proxies', (route) => {
    if (++reads === 1 || reads === 3) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: {
        items: [
          {
            id: 'p1',
            name: reads === 2 ? 'East' : 'East 2',
            revision: 1,
            enabled: true,
            ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
            createdAt: 1797768800000,
            updatedAt: 1797768800000
          }
        ]
      }
    });
  });
  await page.goto(`${fixture.url}model-proxy.html?locale=zh-CN&proxies`);
  const messages = page.locator('.mar-message-text');
  await expect(page.getByText('加载失败', { exact: true })).toBeVisible();
  await expect(messages).toHaveCount(0);
  await page.getByRole('button', { name: '重试' }).click();
  const row = page.getByRole('button', { name: 'East', exact: true });
  await expect(row).toBeVisible();
  const search = page.getByRole('textbox', { name: '搜索代理名称' });
  await search.fill('Ea');
  const refresh = page.getByRole('button', { name: '刷新' });
  await refresh.click();
  await expect(messages).toHaveText(['刷新失败']);
  await expect(row).toBeVisible();
  await expect(search).toHaveValue('Ea');
  await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0);
  await refresh.click();
  await expect(page.getByRole('button', { name: 'East 2' })).toBeVisible();
  expect(reads).toBe(4);
});

test('network proxy management previews impact and requires confirmation', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1220, height: 720 });
  const rows = ['研发出口 · 东京', '模型服务 · 新加坡', '多媒体 · 法兰克福'].map((name, index) => ({
    name,
    id: 'proxy-' + index,
    revision: 1,
    enabled: index !== 2,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    createdAt: 1797768800000,
    updatedAt: 1797768800000 - index * 600000
  }));
  let deleted = false;
  let attempts = 0;
  const draftUrl = 'socks5://demo.example.test:1080';
  const testInputs: unknown[] = [];
  await page.route('**/api/network-proxies**', async (route) => {
    const request = route.request();
    if (request.url().endsWith('/network-proxies/test')) {
      testInputs.push(request.postDataJSON());
      return route.fulfill({ json: { durationMs: 42 } });
    }
    if (request.method() === 'DELETE') {
      expect(request.postDataJSON()).toEqual({ revision: 1, referenceCount: 3 });
      if (++attempts === 1)
        return route.fulfill({ status: 503, json: { code: 'NETWORK_PROXY_RESOLUTION_FAILED' } });
      deleted = true;
      await route.fulfill({ status: 204 });
      return;
    }
    if (request.url().endsWith('references'))
      return route.fulfill({
        json: {
          referenceCount: 3,
          items: [
            { type: 'MODEL', name: '代码助手' },
            { type: 'CREDENTIAL', name: '团队订阅' },
            { type: 'CONNECTOR', name: '图片生成' }
          ]
        }
      });
    return route.fulfill({ json: { items: deleted ? rows.slice(1) : rows } });
  });
  await page.goto(`${fixture.url}model-proxy.html?locale=zh-CN&proxies`);
  const shot = async (name: string) =>
    page.screenshot({ path: testInfo.outputPath(name + '.png'), animations: 'disabled' });
  await expect(page.getByText(rows[0]!.name)).toBeVisible();
  const actions = page.locator('.mar-table-actions');
  await expect(actions.getByRole('button')).toHaveText(['刷新', '新增代理']);
  const filters = page.locator('.mar-filter-row');
  const keyword = filters.getByRole('textbox');
  const status = filters.getByRole('combobox');
  await expect(filters).toBeVisible();
  const [filterBox, refreshBox, createBox] = await Promise.all([
    filters.boundingBox(),
    actions.getByRole('button').first().boundingBox(),
    actions.getByRole('button').last().boundingBox()
  ]);
  expect(refreshBox!.x).toBeCloseTo(filterBox!.x, 0);
  expect(refreshBox!.y).toBeGreaterThan(filterBox!.y + filterBox!.height);
  expect(createBox!.x - refreshBox!.x - refreshBox!.width).toBeCloseTo(8, 0);
  const tests = page.getByRole('button', { name: '测试', exact: true });
  await expect(tests).toHaveCount(3);
  await expect(tests.locator('svg')).toHaveCount(0);
  await shot('list');
  await tests.first().click();
  await expect(
    page.getByText('「研发出口 · 东京」：服务器连接成功，耗时 42 毫秒。', { exact: true })
  ).toBeVisible();
  expect(testInputs).toEqual([{ id: rows[0]!.id }]);
  await keyword.fill('法兰克福');
  await status.click();
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.getByRole('option', { name: '已禁用' }).click();
  await page.reload();
  await expect(keyword).toHaveValue('法兰克福');
  await keyword.fill('');
  await expect(page.getByText(rows[2]!.name)).toBeVisible();
  await expect(page.getByText(rows[0]!.name)).toBeHidden();
  await filters.locator('.mar-ui-select').hover();
  await filters.locator('.mar-ui-select').getByRole('button').click();
  await expect(page.getByText(rows[0]!.name)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 780 });
  await expect(actions.getByRole('button').last()).toBeInViewport();
  await shot('proxy-mobile');
  await page.setViewportSize({ width: 1220, height: 720 });
  await page.getByText('新增代理', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('名称', { exact: true }).fill('团队共享出口');
  await dialog.locator('input[type=password]').fill(draftUrl);
  const reveal = dialog.getByRole('button', { name: '显示密码' });
  await reveal.click();
  await expect(dialog.locator('input[type=password]')).toHaveCount(0);
  await expect(reveal).toHaveAttribute('aria-pressed', 'true');
  await reveal.click();
  await expect(dialog.locator('input[type=password]')).toHaveValue(draftUrl);
  const testDraft = dialog.getByRole('button', { name: '测试', exact: true });
  await expect(testDraft).toBeVisible();
  await expect(testDraft.locator('svg')).toHaveCount(0);
  await shot('create');
  await testDraft.click();
  await expect(page.getByText('服务器连接成功，耗时 42 毫秒。', { exact: true })).toBeVisible();
  expect(testInputs).toEqual([{ id: rows[0]!.id }, { socks5Url: draftUrl }]);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('columnheader', { name: '引用配置' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /查看引用/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '详情', exact: true })).toHaveCount(0);
  await page
    .locator('.mar-ui-table__row')
    .filter({ hasText: rows[0]!.name })
    .getByText('已启用', { exact: true })
    .click({ timeout: 4000 });
  await expect(dialog).toHaveAccessibleName('网络代理详情');
  await expect(dialog.getByText('proxy-0', { exact: true })).toBeVisible();
  await expect(dialog.getByText(rows[0]!.name, { exact: true })).toBeVisible();
  await expect(dialog.locator('input')).toHaveCount(0);
  await expect(dialog.getByText('代码助手')).toBeVisible();
  await shot('details');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: rows[0]!.name, exact: true }).press('Enter');
  await expect(dialog.getByText('代码助手')).toBeVisible();
  await shot('references');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByText('删除', { exact: true }).first().click();
  await expect(page.getByText(/影响 3 个/)).toBeVisible();
  expect(deleted).toBe(false);
  await expect(page.getByRole('dialog').locator('dt')).toHaveText(['模型', 'OAuth 凭据', '连接器']);
  await expect(page.getByRole('dialog').locator('dd')).toHaveText(['1', '1', '1']);
  await shot('confirm');
  await page.getByRole('dialog').getByText('删除', { exact: true }).click();
  await expect.poll(() => attempts).toBe(1);
  await expect(dialog).toBeVisible();
  await dialog.getByText('删除', { exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: rows[0]!.name, exact: true })).toHaveCount(0);
  expect(deleted).toBe(true);
});

test('network proxy management filters the full list before paging and loads more on mobile', async ({
  page
}, testInfo) => {
  const items = Array.from({ length: 23 }, (_, index) => ({
    id: 'p' + index,
    name: 'Endpoint ' + index,
    enabled: true,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    revision: 1,
    createdAt: 1797768800000,
    updatedAt: 1797768800000
  }));
  await page.route('**/api/network-proxies', (route) => route.fulfill({ json: { items } }));
  await page.setViewportSize({ width: 1100, height: 710 });
  await page.goto(`${fixture.url}model-proxy.html?locale=en-US&theme=dark&proxies`);
  const last = page.getByText('Endpoint 22', { exact: true });
  const first = page.getByText('Endpoint 0', { exact: true });
  const search = page.getByRole('textbox', { name: 'Search by proxy name' });
  await expect(first).toBeVisible();
  await expect(last).toHaveCount(0);
  await page.getByRole('button', { name: 'Page 2', exact: true }).click();
  await expect(last).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('proxy-dark.png'), animations: 'disabled' });
  await search.fill('Endpoint 0');
  await expect(first).toBeVisible();
  await expect(page.locator('.management-pagination')).toHaveCount(0);
  await search.fill('');
  await expect(first).toBeVisible();
  await page.setViewportSize({ width: 390, height: 740 });
  await page.locator('.management-mobile-status').scrollIntoViewIfNeeded();
  await expect(last).toBeVisible();
});

test('model and OAuth share the proxy picker and retain a deleted reference until explicit repair', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 970 });
  const options = ['研发出口 · 东京', '模型服务 · 新加坡'].map((name, i) => ({
    id: 'p' + i,
    name,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
  }));
  let deleted = false;
  const saves: Record<string, unknown>[] = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/options'))
      return route.fulfill({ json: { items: deleted ? options.slice(1) : options } });
    if (path.endsWith('/connection'))
      return route.fulfill({
        json: {
          details: {
            socks5Url: null,
            networkProxy: deleted
              ? { id: 'p0', status: 'DELETED' }
              : { id: 'p0', name: options[0]!.name, status: 'AVAILABLE' }
          }
        }
      });
    if (route.request().method() === 'PUT') {
      saves.push(route.request().postDataJSON());
      return route.fulfill({ json: {} });
    }
    return route.fulfill({
      json: path.endsWith('/models')
        ? {
            models: [{ ...inlineModel, name: '代码助手', modelId: 'gpt-5', proxyConfigured: true }]
          }
        : { credentials: [] }
    });
  });
  await page.goto(`${fixture.url}model-proxy.html?locale=zh-CN`);
  const shot = async (name: string) =>
    page.screenshot({ path: testInfo.outputPath(name + '.png'), animations: 'disabled' });
  const dialog = page.getByRole('dialog');
  const edit = page.getByText('编辑', { exact: true });
  await edit.click();
  const field = dialog.locator('.network-proxy-field');
  await field.getByRole('combobox').last().click();
  await expect(page.getByRole('option', { name: /新加坡/ })).toBeVisible();
  await shot('model');
  await page.getByRole('option', { name: /新加坡/ }).click();
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '自定义 SOCKS5 地址' }).click();
  await field.locator('input[type=password]').fill('   ');
  await dialog.getByText('保存', { exact: true }).click();
  await expect(dialog.getByText('请输入 SOCKS5 地址', { exact: true })).toBeVisible();
  expect(saves).toHaveLength(0);
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '使用网络代理' }).click();
  await expect(field).toContainText('新加坡');
  await dialog.getByText('保存', { exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({ networkProxyId: 'p1', socks5Url: null });
  deleted = true;
  await edit.click();
  await expect(dialog.getByText(/代理已删除/)).toBeVisible();
  await field.scrollIntoViewIfNeeded();
  await expect(page.getByText('模型配置已保存。')).toHaveCount(0);
  await shot('deleted');
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '不使用代理' }).click();
  await dialog.getByText('保存', { exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(saves[1]).toMatchObject({ networkProxyId: null, socks5Url: null });
  await page.getByText('OAuth 凭据', { exact: true }).first().click();
  await page.getByText('添加 OAuth 凭据', { exact: true }).click();
  await field.getByRole('combobox').first().click();
  await expect(page.getByRole('option', { name: '使用网络代理' })).toBeVisible();
  await expect(page.getByText('模型配置已保存。')).toHaveCount(0);
  await shot('oauth');
  await page.getByRole('option', { name: '自定义 SOCKS5 地址' }).click();
  await dialog.getByRole('textbox').first().fill('Test OAuth');
  const start = dialog.getByText('开始设备登录', { exact: true });
  await start.click();
  await expect(dialog.getByText('请输入 SOCKS5 地址', { exact: true })).toBeVisible();
  await field.locator('input[type=password]').fill('socks5://proxy.test:1080/invalid-path');
  await start.click();
  await expect(dialog.getByRole('alert').filter({ hasText: /socks5:\/\//i })).toBeVisible();
});
