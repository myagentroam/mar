import { selectMobileMode } from './support/mobile-mode.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  json,
  write
} from './support/web-console-api.js';

// Composer, attachments, commands, and context

for (const width of [390, 420]) {
  test(`Mobile inputs share compact typography across login and Composer at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.goto('/console');
    await expect(page.getByLabel('密码', { exact: true })).toHaveCSS('font-size', '14px');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await selectMobileMode(page, '工作');
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    await tree.getByRole('button', { name: 'project', exact: true }).click();
    const editor = page.getByRole('textbox', { name: '输入消息' });
    await expect(editor).toHaveCSS('font-size', '14px');
    await expect
      .poll(() => editor.evaluate((element) => getComputedStyle(element, '::placeholder').fontSize))
      .toBe('14px');
    await editor.fill('检查移动端输入字号 Mobile input typography');
    await expect(editor).toHaveCSS('font-size', '14px');
    await expect(page.locator('.workbench-navigation-bar')).toHaveCSS('height', '46px');
    await expect(page.getByTestId('workbench-brand').getByRole('button')).toHaveCSS(
      'height',
      '36px'
    );
    await page.screenshot({ path: testInfo.outputPath(`mobile-input-${width}.png`) });
  });
}
test('New Session focuses the Composer from buttons and keyboard shortcuts', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  const existingSession = page.locator('.session-link').first();
  const newSession = page.locator('.new-session-button');
  await existingSession.click();
  await newSession.click();
  await expect(page.locator('.session-link.selected')).toHaveCount(0);
  await expect(composer).toBeFocused();
  await page.keyboard.type('Draft message');
  await newSession.click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('Draft message');
  await page.keyboard.type(' continued');
  await expect(composer).toHaveValue('Draft message continued');

  for (const modifier of ['Alt', 'Control']) {
    await existingSession.click();
    await expect(page.locator('.session-link.selected')).toHaveCount(1);
    await existingSession.focus();
    await expect(composer).not.toBeFocused();
    await page.keyboard.press(`${modifier}+n`);
    await expect(page.locator('.session-link.selected')).toHaveCount(0);
    await expect(composer).toBeFocused();
  }
});
test('Composer delegates plain text paste to native textarea behavior', async ({
  page,
  browserName
}) => {
  test.skip(browserName === 'firefox', 'Firefox does not expose text from synthetic paste events.');
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.click();
  await composer.pressSequentially('已有内容');
  const pasteResult = await composer.evaluate((element) => {
    const editor = element as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '纯文本');
    clipboardData.setData('text/html', '<strong>富文本</strong>');
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData
    });
    editor.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, value: editor.value };
  });

  expect(pasteResult).toEqual({ defaultPrevented: false, value: '已有内容' });
  await expect(composer).toHaveValue('已有内容');
});
test('Native Composer text paste can be undone', async ({ page, context, browserName }) => {
  test.skip(
    browserName === 'firefox',
    'Firefox Playwright does not support clipboard permissions.'
  );
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  await grantClipboardPermissions(context);
  await page.evaluate(() => navigator.clipboard.writeText('纯文本'));
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.click();
  await composer.pressSequentially('已有内容');
  await composer.press('Control+V');
  await expect(composer).toHaveValue('已有内容纯文本');
  await composer.press('Control+KeyZ');
  await expect(composer).toHaveValue('已有内容');

  await composer.fill('');
  await page.evaluate(() => navigator.clipboard.writeText('/plan'));
  await composer.press('Control+V');
  await expect(composer).toHaveValue('/plan');
  await expect(page.locator('.command-picker')).toBeHidden();
});
test('Composer suppresses submission and suggestions during IME composition until final native input', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  const result = await composer.evaluate((element) => {
    const editor = element as HTMLTextAreaElement;
    editor.focus();
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    editor.value = '中';
    editor.setSelectionRange(1, 1);
    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: '中',
        inputType: 'insertCompositionText',
        isComposing: true
      })
    );
    const enter = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Enter',
      isComposing: true
    });
    editor.dispatchEvent(enter);
    editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: '中',
        inputType: 'insertText',
        isComposing: false
      })
    );
    return { enterPrevented: enter.defaultPrevented, value: editor.value };
  });

  expect(result).toEqual({ enterPrevented: false, value: '中' });
  await expect(composer).toHaveValue('中');
  await expect(page.locator('.command-picker')).toBeHidden();
  expect(writes.filter((write) => write.url.includes('/messages'))).toHaveLength(0);
});
test('Composer converts large pasted text into TXT attachments instead of editor content', async ({
  page,
  browserName
}) => {
  test.skip(browserName === 'firefox', 'Firefox does not expose text from synthetic paste events.');
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const pastedText = '文'.repeat(3_000);
  let uploaded: { name: string; body: string } | undefined;
  await mockWorkspaceUploadRelay(page, {
    received: (upload, body) => {
      uploaded = { name: upload.fileName, body: body.toString('utf8') };
    }
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('保留正文');
  const result = await composer.evaluate((editor, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
    editor.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, childNodes: editor.childNodes.length };
  }, pastedText);

  expect(result.defaultPrevented).toBe(true);
  expect(result.childNodes).toBeLessThan(10);
  await expect(composer).toHaveValue('保留正文');
  await expect(page.getByText(/pasted-text-\d{8}-\d{6}\.txt/)).toBeVisible();
  await expect
    .poll(() => uploaded)
    .toEqual({
      name: expect.stringMatching(/^pasted-text-\d{8}-\d{6}\.txt$/),
      body: pastedText
    });
});
test('Composer attaches short text with Ctrl+Alt+V without changing the selection', async ({
  page,
  context,
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Requires browser clipboard permissions.');
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const uploads: string[] = [];
  await mockWorkspaceUploadRelay(page, {
    received: (_, body) => {
      uploads.push(body.toString('utf8'));
    }
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await grantClipboardPermissions(context);
  await page.evaluate(() => navigator.clipboard.writeText('  short text  '));
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('keep me');
  await composer.selectText();
  await composer.press('Control+Alt+KeyV');
  await expect.poll(() => uploads).toEqual(['  short text  ']);
  await expect(composer).toHaveValue('keep me');
  await expect(composer).toHaveJSProperty('selectionStart', 0);
  await expect(composer).toHaveJSProperty('selectionEnd', 7);
  await page.evaluate(() => {
    navigator.clipboard.readText = () =>
      Promise.reject(new DOMException('Denied', 'NotAllowedError'));
  });
  await composer.press('Control+Alt+KeyV');
  await expect(page.getByText('无法读取剪贴板，请检查浏览器权限。')).toBeVisible();
  await expect(composer).toHaveValue('keep me');
  expect(uploads).toHaveLength(1);
});
test('Composer image paste prevents default rich-text insertion', async ({ page, browserName }) => {
  test.skip(
    browserName === 'firefox',
    'Firefox synthetic DataTransfer does not expose the added file to paste handlers.'
  );
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let uploadCompleted = false;
  await mockWorkspaceUploadRelay(page, {
    received: (_upload, body) => {
      expect(body).toEqual(Buffer.from('image'));
      uploadCompleted = true;
    }
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('保留正文');
  const defaultPrevented = await composer.evaluate((editor) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['image'], 'pasted.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData
    });
    editor.dispatchEvent(event);
    return event.defaultPrevented;
  });

  expect(defaultPrevented).toBe(true);
  await expect(composer).toHaveValue('保留正文');
  await expect(composer.locator('img')).toHaveCount(0);
  await expect.poll(() => uploadCompleted).toBe(true);
});
test('Dark theme keeps new sessions distinct from primary actions', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mar.theme', 'dark'));
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const newSession = page.getByRole('button', { name: '新建会话', exact: true });
  const [createFill, text, primaryFill, primaryHover] = await newSession.evaluate((button) => {
    const probe = document.createElement('span');
    button.append(probe);
    const colors = [
      '--mar-session-create-fill',
      '--mar-text-primary',
      '--mar-control-primary-bg',
      '--mar-control-primary-hover'
    ].map((token) => {
      probe.style.color = `var(${token})`;
      return getComputedStyle(probe).color;
    });
    probe.remove();
    return colors;
  });
  await expect(newSession).toHaveCSS('background-color', createFill!);
  await expect(newSession).not.toHaveCSS('background-color', primaryFill!);
  await expect(newSession).toHaveCSS('color', text!);
  await newSession.hover();
  await expect(newSession).not.toHaveCSS('background-color', createFill!);
  await expect(newSession).not.toHaveCSS('background-color', primaryHover!);
  await expect(newSession).toHaveCSS('color', text!);
});
test('Composer Alt+M opens the model menu and delegates arrow keys to it', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  const model = page.locator('.composer-model-effort-select');
  const menu = page.locator('.mar-ui-popup.composer-model-effort-popper');
  await expect(model).toContainText('GPT-5.6 Sol Medium');
  await composer.fill('draft');
  await composer.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(2, 2));
  await composer.focus();
  await composer.press('Alt+m');
  const select = model.getByRole('combobox');
  const active = menu.locator('.mar-ui-option--active');
  await expect(select).toBeFocused();
  await expect(menu).toBeVisible();
  await select.press('ArrowDown');
  await expect(active).toHaveText('GPT-5.6 Terra');
  await select.press('ArrowRight');
  await expect(active).toHaveText('Medium');
  await select.press('ArrowUp');
  await expect(active).toHaveText('Low');
  await select.press('Enter');
  await expect(menu).not.toBeVisible();
  await expect(model).toContainText('GPT-5.6 Sol Low');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('draft');
  await expect(composer).toHaveJSProperty('selectionStart', 2);

  await model.click();
  await expect(menu).toBeVisible();
  await select.press('Tab');
  await expect(select).toBeFocused();
  await expect(active).toHaveText('Low');
  await select.press('ArrowDown');
  await expect(active).toHaveText('Medium');
  await select.press('Tab');
  await expect(active).toHaveText('GPT-5.6 Sol');
  await select.press('Shift+Tab');
  await expect(active).toHaveText('Low');
  await select.press('ArrowDown');
  await select.press('Enter');
  await expect(model).toContainText('GPT-5.6 Sol Medium');
  await select.press('Tab');
  await expect(page.locator('.composer-access-select').getByRole('combobox')).toBeFocused();

  await model.click();
  await select.press('ArrowLeft');
  await expect(active).toHaveText('GPT-5.6 Sol');
  await select.press('ArrowDown');
  await expect(active).toHaveText('GPT-5.6 Terra');
  await select.press('Enter');
  await expect(model).toContainText('GPT-5.6 Terra Medium');
  await expect(composer).toBeFocused();
  await model.click();
  await select.press('Shift+Tab');
  await expect(active).toHaveText('Medium');
  await select.press('ArrowDown');
  await expect(active).toHaveText('High');
  await menu.getByText('High', { exact: true }).click();
  await expect(model).toContainText('GPT-5.6 Terra High');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveJSProperty('selectionStart', 2);
  await model.click();
  await menu.getByText('GPT-5.6 Sol', { exact: true }).click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveJSProperty('selectionStart', 2);
});
test('New Codex sessions enable the service tier with /fast without adding it to the first message', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, (route) =>
    json(route, {
      profiles: [
        {
          runner: 'codex',
          models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', supportedEfforts: ['medium'] }],
          accessOptions: [{ id: 'on-request', label: 'On-request' }],
          capabilities: ['history.read', 'turn.start'],
          commands: [
            {
              id: 'fast',
              runner: 'codex',
              label: '/fast',
              description: 'Toggle the fast service tier.',
              inputHint: '/fast',
              source: 'CODEX_APP_SERVER',
              interaction: 'TOGGLE',
              available: true,
              reasonCode: null
            }
          ]
        }
      ]
    })
  );
  await page.route('**/api/runner-commands', (route) => {
    const input = (route.request().postDataJSON() as { input: string }).input;
    return write(route, writes, { command: 'fast', enabled: input === '/fast on' });
  });
  await page.route('**/api/agent-sessions/start', (route) =>
    write(route, writes, {
      session: {
        id: 'fast-thread',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'fast-thread',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      run: {
        id: 'fast-run',
        sessionId: 'fast-thread',
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: 'fast-message'
      }
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.pressSequentially('/fast');
  await expect(page.getByRole('option', { name: /\/fast/ })).toBeVisible();
  await composer.press('Enter');
  await expect
    .poll(() => writes.filter((entry) => entry.url.includes('/api/runner-commands')))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          body: JSON.stringify({
            nodeId: 'node-1',
            runner: 'codex',
            commandId: 'fast',
            input: '/fast on'
          })
        })
      ])
    );
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  expect(writes.some((entry) => entry.url.includes('/api/agent-sessions/start'))).toBe(false);
  await composer.fill('First message');
  await composer.press('Enter');
  await expect
    .poll(() => writes.find((entry) => entry.url.includes('/api/agent-sessions/start')))
    .toBeDefined();
  expect(
    JSON.parse(writes.find((entry) => entry.url.includes('/api/agent-sessions/start'))!.body)
  ).toMatchObject({ content: 'First message', deferredCommands: [] });
});
test('New sessions open Composer directly and submit settings with the first message and attachments', async ({
  page
}) => {
  test.setTimeout(60_000);
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let sessionListRequests = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/agent-sessions')
      sessionListRequests += 1;
  });
  await page.route('**/api/workspaces/workspace-1/watch', (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        customTitle: '新建会话',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'GIT_WORKSPACE'
    )
  );
  let composerUploadCount = 0;
  let composerUploadShouldFail = false;
  const firstUpload = Promise.withResolvers<void>();
  await mockWorkspaceUploadRelay(page, {
    error: () => (composerUploadShouldFail ? 'UPLOAD_TARGET_EXISTS' : undefined),
    beforeBody: async () => {
      if (++composerUploadCount === 1) await firstUpload.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
    }
  });
  await page.route('**/api/agent-sessions/start', (route) =>
    write(route, writes, {
      session: {
        id: 'session-created',
        workspaceId: 'workspace-1',
        runner: 'codex',
        runnerTitle: '分析这张图片',
        externalSessionId: 'session-created',
        activity: 'RUNNING',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.steer'] }
      },
      run: {
        id: 'run-created',
        sessionId: 'session-created',
        workspaceId: 'workspace-1',
        status: 'SUCCEEDED',
        recoveryState: 'ACTIVE',
        clientMessageId: 'first'
      }
    })
  );
  await page.route('**/api/agent-sessions/session-created?nodeId=node-1', (route) =>
    json(route, {
      session: {
        id: 'session-created',
        workspaceId: 'workspace-1',
        runner: 'codex',
        runnerTitle: '分析这张图片',
        externalSessionId: 'session-created',
        activity: 'RUNNING',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.steer'] }
      }
    })
  );
  await page.route('**/api/agent-sessions/session-created/watch*', (route) => {
    const items = showHistoricalImageAttachment
      ? [
          {
            id: 'historical-image-user',
            kind: 'user_message',
            status: 'COMPLETED',
            payload: {
              text: '历史图片',
              attachments: [
                {
                  name: 'diagram.png',
                  mime: 'image/png',
                  byteSize: 14,
                  runId: 'historical-image-run'
                }
              ]
            }
          }
        ]
      : [];
    return fulfillMockSessionWatch(
      page,
      route,
      {
        id: 'session-created',
        workspaceId: 'workspace-1'
      },
      {
        kind: 'session-watch-snapshot',
        sequence: 10,
        session: {
          id: 'session-created',
          workspaceId: 'workspace-1',
          runner: 'codex',
          externalSessionId: 'session-created',
          runnerTitle: '分析这张图片',
          activity: 'IDLE',
          control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
        },
        runs: [],
        queue: { version: 0, paused: false, items: [] },
        context: null,
        conversation: {
          unit: 'SEGMENT',
          segments: showHistoricalImageAttachment
            ? [
                {
                  id: 'historical-image-turn:segment:0',
                  turnId: 'historical-image-turn',
                  sessionId: 'session-created',
                  runId: null,
                  index: 0,
                  status: 'SUCCEEDED',
                  items
                }
              ]
            : [],
          nextCursor: null
        }
      }
    );
  });
  await page.route('**/api/agent-sessions/session-created/runs?nodeId=node-1', (route) =>
    json(route, { runs: [] })
  );
  await page.route('**/api/agent-sessions/session-created/messages', (route) =>
    write(route, writes, {
      session: {
        id: 'session-created',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'session-created',
        activity: 'RUNNING',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.steer'] }
      },
      run: {
        id: 'run-follow-up',
        sessionId: 'session-created',
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE'
      }
    })
  );
  let showHistoricalImageAttachment = false;
  await page.route(
    /\/api\/agent-sessions\/session-created\/turns\?nodeId=node-1&limit=10(?:&unit=SEGMENT)?$/,
    (route) => {
      const items = showHistoricalImageAttachment
        ? [
            {
              id: 'historical-image-user',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: {
                text: '历史图片',
                attachments: [
                  {
                    name: 'diagram.png',
                    mime: 'image/png',
                    byteSize: 14,
                    runId: 'historical-image-run'
                  }
                ]
              }
            }
          ]
        : [];
      return route.request().url().includes('unit=SEGMENT')
        ? json(route, {
            unit: 'SEGMENT',
            segments: showHistoricalImageAttachment
              ? [
                  {
                    id: 'historical-image-turn:segment:0',
                    turnId: 'historical-image-turn',
                    sessionId: 'session-created',
                    runId: null,
                    index: 0,
                    status: 'SUCCEEDED',
                    items
                  }
                ]
              : [],
            nextCursor: null
          })
        : json(route, {
            turns: showHistoricalImageAttachment
              ? [
                  {
                    id: 'historical-image-turn',
                    sessionId: 'session-created',
                    runId: null,
                    status: 'SUCCEEDED',
                    items
                  }
                ]
              : [],
            nextCursor: null
          });
    }
  );
  await page.route('**/api/agent-sessions/session-created/context?nodeId=node-1', (route) =>
    json(route, { context: null })
  );
  await page.route(
    '**/api/workspaces/workspace-1/queue?nodeId=node-1&sessionId=session-created',
    (route) => json(route, { queue: { version: 0, paused: false, items: [] } })
  );
  await page.route(
    /\/api\/agent-runs\/historical-image-run\/images\/0\?nodeId=node-1(?:&|$)/,
    (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="160"></svg>'
      })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(page.locator('.mar-ui-dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  await expect(page.locator('.composer-shell')).toHaveCount(1);
  await expect(page.getByText('Runner 默认', { exact: true })).toHaveCount(0);
  const draftComposer = page.getByRole('textbox', { name: '输入消息' });
  const modelAndEffort = page.locator('.composer-model-effort-select');
  const agent = page.getByRole('button', { name: /切换 Agent/ });
  await expect(modelAndEffort).toContainText('GPT-5.6 Sol Medium');
  await expect(page.locator('.composer-model-effort-select')).toBeVisible();
  await expect(agent).toBeVisible();
  await expect(agent).toHaveAttribute('aria-haspopup', 'menu');
  await expect(agent.locator('.mar-runner-brand-icon')).toBeVisible();
  await expect(page.locator('.composer-runner-select')).toHaveCount(0);
  await expect(page.locator('.composer-model-effort-select .mar-ui-select__field')).toHaveCSS(
    'box-shadow',
    'none'
  );
  const controlLayout = await page.locator('.composer-configuration').evaluate((element) => {
    const controls = [...element.children].map((control) => ({
      rect: control.getBoundingClientRect(),
      flexGrow: getComputedStyle(control).flexGrow
    }));
    return {
      display: getComputedStyle(element).display,
      flexWrap: getComputedStyle(element).flexWrap,
      width: element.getBoundingClientRect().width,
      overflow: controls.some(
        (control) =>
          control.rect.left < element.getBoundingClientRect().left ||
          control.rect.right > element.getBoundingClientRect().right
      ),
      controls: controls.map((control) => ({
        flexGrow: control.flexGrow,
        width: control.rect.width
      }))
    };
  });
  expect(controlLayout.display).toBe('flex');
  expect(controlLayout.flexWrap).toBe('wrap');
  expect(controlLayout.overflow).toBe(false);
  expect(controlLayout.controls).toHaveLength(3);
  expect(controlLayout.controls.every((control) => control.flexGrow === '0')).toBe(true);
  expect(controlLayout.controls.every((control) => control.width < controlLayout.width)).toBe(true);
  expect(
    await modelAndEffort.locator('.mar-ui-select__label').evaluate((element) => element.clientWidth)
  ).toBeGreaterThan(100);
  await expect
    .poll(() =>
      page
        .locator('.composer-access-select .mar-ui-select__label')
        .evaluate((element) => element.scrollWidth - element.clientWidth)
    )
    .toBeLessThanOrEqual(0);
  const access = page.getByRole('combobox', { name: '权限' });
  await expect(page.locator('.composer-access-select')).toContainText('按需确认');
  await expect(page.locator('.composer-access-select')).toBeVisible();
  await expect(page.locator('.composer-access-select .mar-ui-select__field')).toHaveCSS(
    'box-shadow',
    'none'
  );
  await expect(page.getByRole('button', { name: '新建会话', exact: true })).toHaveClass(
    /new-session-button/
  );
  await agent.click();
  const runnerMenu = page.getByRole('menu', { name: 'Agent', exact: true });
  await expect(runnerMenu).toBeVisible();
  await expect(runnerMenu.getByRole('menuitem', { name: 'Codex' })).toHaveAttribute(
    'aria-current',
    'true'
  );
  await expect(runnerMenu.evaluate((node) => node.matches(':popover-open'))).resolves.toBe(true);
  await runnerMenu.getByRole('menuitem', { name: 'Claude Code' }).click();
  await expect(agent).toContainText('Claude Code');
  await agent.click();
  await runnerMenu.getByRole('menuitem', { name: 'Codex' }).click();
  await expect(agent).toContainText('Codex');
  await modelAndEffort.click();
  const modelAndEffortMenu = page.locator('.mar-ui-popup.composer-model-effort-popper');
  await expect(modelAndEffortMenu).toBeVisible();
  await expect(modelAndEffortMenu.evaluate((node) => node.matches(':popover-open'))).resolves.toBe(
    true
  );
  await expect(
    modelAndEffortMenu.locator('.mar-ui-option-group__label', { hasText: '模型' })
  ).toBeVisible();
  await expect(
    modelAndEffortMenu.locator('.mar-ui-option-group__label', { hasText: '推理' })
  ).toBeVisible();
  await expect(modelAndEffortMenu.locator('.mar-ui-scrollbar').first()).toHaveCSS(
    'overflow-y',
    'auto'
  );
  await modelAndEffortMenu.getByText('High', { exact: true }).click();
  await expect(modelAndEffort).toContainText('GPT-5.6 Sol High');
  await modelAndEffort.click();
  const selectedHigh = modelAndEffortMenu.locator('.composer-model-effort-option-selected', {
    hasText: 'High'
  });
  await expect(selectedHigh).toBeVisible();
  const selectionColor = await modelAndEffortMenu.evaluate((menu) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--mar-fill-selection)';
    menu.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expect(selectedHigh).toHaveCSS('background-color', selectionColor);
  await expect(selectedHigh).toHaveCSS('font-weight', '400');
  await expect(
    modelAndEffortMenu.locator('.composer-model-effort-option-selected', {
      hasText: 'GPT-5.6 Sol'
    })
  ).toBeVisible();
  await modelAndEffortMenu.getByText('GPT-5.6 Terra', { exact: true }).click();
  await expect(modelAndEffort).toContainText('GPT-5.6 Terra Medium');
  await expect(access).toBeVisible();
  await page.locator('.composer-access-select').click();
  const accessMenu = page.locator('.mar-ui-popup.composer-access-popper');
  await expect(accessMenu).toBeVisible();
  await accessMenu.getByText('完全访问', { exact: true }).click();
  await expect(page.locator('.composer-access-select')).toContainText('完全访问');
  await expect(page.locator('.composer-shell')).toHaveCSS('overflow', 'hidden');
  await expect(page.locator('.composer-shell .composer-input')).toHaveCSS(
    'border-top-width',
    '0px'
  );
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveAttribute(
    'placeholder',
    '输入 / 调用命令、# 使用快捷提示词、@ 提及文件或会话、$ 引用密钥，向 Codex 提问...'
  );
  await expect(page.getByRole('button', { name: '添加附件' })).toContainText('');
  await expect(page.getByRole('button', { name: '添加附件' })).toHaveCSS('cursor', 'pointer');
  const composerToolbarAlignment = await page.locator('.composer-toolbar').evaluate((toolbar) => {
    const attachment = toolbar.querySelector<HTMLButtonElement>('.composer-attachment-button');
    const model = toolbar.querySelector<HTMLElement>(
      '.composer-model-effort-select .mar-ui-select__field'
    );
    if (attachment === null || model === null) throw new Error('composer controls are missing');
    const attachmentRect = attachment.getBoundingClientRect();
    const modelRect = model.getBoundingClientRect();
    return {
      topDifference: Math.abs(attachmentRect.top - modelRect.top),
      heightDifference: Math.abs(attachmentRect.height - modelRect.height)
    };
  });
  expect(composerToolbarAlignment.topDifference).toBeLessThanOrEqual(1);
  expect(composerToolbarAlignment.heightDifference).toBeLessThanOrEqual(1);
  await page.getByRole('textbox', { name: '输入消息' }).fill('分析这张图片');
  const composerShell = page.locator('.composer-shell');
  await composerShell.evaluate((shell) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['dropped'], 'dropped.pdf', { type: 'application/pdf' }));
    shell.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer })
    );
  });
  await expect(composerShell).toHaveClass(/composer-drop-target/);
  await composerShell.evaluate((shell) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['dropped'], 'dropped.pdf', { type: 'application/pdf' }));
    shell.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer })
    );
    shell.dispatchEvent(
      new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer })
    );
  });
  await expect(composerShell).toHaveClass(/composer-drop-target/);
  await composerShell.evaluate((shell) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['dropped'], 'dropped.pdf', { type: 'application/pdf' }));
    shell.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await expect(composerShell).not.toHaveClass(/composer-drop-target/);
  await expect(page.locator('.attachment-list')).toContainText('dropped.pdf');
  await expect.poll(() => composerUploadCount).toBe(1);
  await draftComposer.click();
  await draftComposer.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await draftComposer.pressSequentially('/plan');
  await expect(page.getByRole('option', { name: /\/plan/ })).toBeVisible();
  await draftComposer.press('Enter');
  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  await expect(page.locator('.composer-command-states')).toContainText('计划模式');
  await expect(page.getByText('附件仍在上传或上传失败，完成后才能发送。')).toHaveCount(0);
  expect(writes.some((entry) => entry.url === '/api/agent-sessions/start')).toBe(false);
  firstUpload.resolve();
  await page.getByRole('button', { name: '添加附件' }).click();
  const chooserOpened = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: '文件', exact: true }).click();
  const chooser = await chooserOpened;
  expect(chooser.isMultiple()).toBe(true);
  await expect(page.locator('.attachment-file-input')).not.toHaveAttribute('accept');
  await chooser.setFiles([
    {
      name: 'diagram.png',
      mimeType: 'image/png',
      buffer: Buffer.from('not-a-real-png')
    },
    { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') }
  ]);
  await expect(page.locator('.attachment-list img')).toHaveCount(1);
  await expect(page.locator('.attachment-list')).toContainText('notes.pdf');
  await expect(page.locator('.attachment-file-mark')).toHaveCount(0);
  await expect(page.locator('.attachment-list li')).toHaveCount(3);
  await expect(page.locator('.composer-attachment-remove')).toHaveCount(3);
  await expect(page.locator('.composer-attachment-remove').first()).toHaveCSS('width', '24px');
  await expect(page.locator('.composer-attachments')).toHaveCSS('gap', '0px');
  const attachmentLayout = await composerShell.evaluate((shell) => {
    const attachments = shell.querySelector('.composer-attachments')?.getBoundingClientRect();
    const input = shell.querySelector('.composer-input')?.getBoundingClientRect();
    if (attachments === undefined || input === undefined)
      throw new Error('composer attachment list or message input is missing');
    return { attachmentsBottom: attachments.bottom, inputTop: input.top };
  });
  expect(attachmentLayout.attachmentsBottom).toBeLessThanOrEqual(attachmentLayout.inputTop);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  await expect.poll(() => composerUploadCount).toBe(3);
  await expect(page.locator('.attachment-list')).toContainText('上传中…');
  await expect(page.locator('.attachment-list')).not.toContainText('上传中 0%');
  await expect(page.getByText('已上传', { exact: true })).toHaveCount(3);
  composerUploadShouldFail = true;
  await page.locator('.attachment-file-input').setInputFiles({
    name: 'image.png',
    mimeType: 'image/png',
    buffer: Buffer.from('second-image')
  });
  const failure = page.locator('.attachment-list').getByRole('alert');
  await expect(failure).toHaveText('上传失败');
  await expect(failure).toHaveAccessibleDescription('UPLOAD_TARGET_EXISTS');
  await expect(page.locator('.attachment-list li')).toHaveCount(3, { timeout: 2500 });
  composerUploadShouldFail = false;
  await draftComposer.fill('分析这张图片');
  const send = page.getByRole('button', { name: '发送' });
  await expect(send).toBeEnabled();
  const sessionListRequestsBeforeSend = sessionListRequests;
  await send.click();
  await expect
    .poll(() => writes.filter((entry) => entry.url.endsWith('/agent-sessions/start')).length)
    .toBe(1);
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('');
  await expect(page.locator('.composer-attachments')).toHaveCount(0);
  await expect(page.locator('.conversation-user-image')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '分析这张图片' })).toBeVisible();
  const sessionLinks = page.locator('.session-list').locator('.session-link');
  await expect(sessionLinks.filter({ hasText: '分析这张图片' })).toHaveCount(1);
  expect(sessionListRequests).toBe(sessionListRequestsBeforeSend);
  const originalSessionLink = sessionLinks.filter({ hasText: '新建会话' });
  await originalSessionLink.click();
  await expect(originalSessionLink).toHaveClass(/selected/);
  showHistoricalImageAttachment = true;
  const historicalSessionLink = sessionLinks.filter({ hasText: '分析这张图片' });
  await historicalSessionLink.click();
  await expect(historicalSessionLink).toHaveClass(/selected/);
  const historicalImageButton = page
    .getByRole('article')
    .filter({ hasText: '历史图片' })
    .locator('.conversation-user-image-button');
  const historicalImage = historicalImageButton.locator('.conversation-user-image');
  await expect(historicalImage).toHaveCount(1, { timeout: 15_000 });
  await expect
    .poll(() => historicalImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(80);
  const historicalImageLayout = await historicalImageButton.evaluate((button) => {
    const image = button.querySelector('img');
    if (image === null) throw new Error('historical image is missing');
    const buttonRect = button.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    return {
      buttonWidth: buttonRect.width,
      buttonHeight: buttonRect.height,
      imageWidth: imageRect.width,
      imageHeight: imageRect.height,
      imageContentWidth: image.clientWidth,
      imageContentHeight: image.clientHeight,
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight
    };
  });
  expect(historicalImageLayout.buttonWidth).toBe(historicalImageLayout.imageWidth);
  expect(historicalImageLayout.buttonHeight).toBe(historicalImageLayout.imageHeight);
  expect(historicalImageLayout.imageContentWidth * historicalImageLayout.naturalHeight).toBe(
    historicalImageLayout.imageContentHeight * historicalImageLayout.naturalWidth
  );
  expect(historicalImageLayout.imageWidth).toBeLessThanOrEqual(160);
  expect(historicalImageLayout.imageHeight).toBeLessThanOrEqual(120);
  await historicalImageButton.click();
  const imagePreview = page.getByRole('dialog');
  await expect(imagePreview).toContainText('diagram.png');
  await page.keyboard.press('Escape');
  await expect(imagePreview).not.toBeVisible();

  const start = writes.find((entry) => entry.url.endsWith('/api/agent-sessions/start'));
  const startBody = JSON.parse(start?.body ?? '{}');
  expect(startBody).toMatchObject({
    title: '分析这张图片',
    runner: 'codex',
    modelId: 'gpt-5.6-terra',
    effort: 'medium',
    access: 'full-access',
    deferredCommands: [{ commandId: 'plan', input: '/plan' }]
  });
  expect(startBody.attachmentIds).toHaveLength(3);

  await draftComposer.click();
  await draftComposer.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await draftComposer.pressSequentially('/xxx');
  const messageResponse = page.waitForResponse((item) => item.url().includes('/messages'));
  await draftComposer.press('Enter');
  const unknownSlashResponse = await messageResponse;
  expect(JSON.parse(unknownSlashResponse.request().postData() ?? '{}')).toMatchObject({
    content: '/xxx'
  });
});
