import {
  fixture,
  template,
  alternate,
  models,
  conversationHistoryTurn,
  openHostedSend,
  installConversationFileRelay
} from './support/conversation-entry-refresh-fixture.js';
import { downloadTest } from './support/file-download-test.js';
import { previewFiles } from './support/conversation-preview.js';
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
// @test-covers packages/web-core/src/service/conversation-file-service.ts
async function installLinkedOutput(
  page: import('@playwright/test').Page,
  name: string,
  mimeType: string,
  bytes: Buffer
) {
  const { uploads } = await installConversationFileRelay(page);
  const size = bytes.length;
  uploads.set('upload-2', { name, mimeType, size, parts: [bytes], purpose: 'CONVERSATION_FILE' });
  const root = '**/conversations/conversation-1/files';
  await page.route(root + '/metadata?*', (route) =>
    route.fulfill({
      json: {
        id: 'report',
        conversationId: 'conversation-1',
        category: 'FILE',
        logicalPath: '/tmp/' + name,
        relativePath: name,
        displayName: name,
        mimeType,
        size,
        createdAt: 1,
        updatedAt: 2
      }
    })
  );
  await page.route(root + '/stream-ticket', (route) => route.fulfill({ json: { ticket: '0' } }));
}
async function openConversationFileThroughRelay(page: Page, format: 'text' | 'markdown') {
  const markdown = format === 'markdown';
  const bodies = [
    Buffer.of(0, 0x80, 0xff),
    Buffer.from(markdown ? '# second body' : 'second body')
  ];
  const { uploads, order, rangeReads, carriers, oldRequests } =
    await installConversationFileRelay(page);
  const textFile = markdown ? 'browser-1.md' : 'browser-1.txt';
  const mimeType = markdown ? 'text/markdown' : 'text/plain';
  const filePath = '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-2';
  await page.route(`${filePath}/metadata`, (route) =>
    route.fulfill({
      json: {
        id: 'file-upload-2',
        conversationId: 'conversation-1',
        category: 'UPLOAD',
        relativePath: textFile,
        displayName: textFile,
        mimeType,
        size: bodies[1]!.byteLength,
        source: 'USER',
        createdAt: 2,
        updatedAt: 2
      }
    })
  );
  await page.route(`${filePath}/stream-ticket`, (route) => {
    const { range } = route.request().postDataJSON() as {
      range?: { offset: number; length: number };
    };
    expect(route.request().postDataJSON()).not.toHaveProperty('revision');
    rangeReads.push(range);
    return route.fulfill({ json: { ticket: String(rangeReads.length - 1) } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copiedFileText = text;
        }
      }
    });
  });
  await openHostedSend(page);
  const fileInput = page.locator('.related-files-input');
  await expect(fileInput).toBeEnabled();
  await fileInput.setInputFiles(
    bodies.map((buffer, index) => ({
      name: index === 0 ? 'browser-0.bin' : textFile,
      mimeType: index === 0 ? 'application/octet-stream' : mimeType,
      buffer
    }))
  );
  await expect(page.locator('.file-open').filter({ hasText: 'browser-0.bin' })).toBeVisible();
  await page.locator('.file-open').filter({ hasText: textFile }).click();
  const preview = page.getByRole('dialog');
  const source = markdown
    ? preview.locator('.markdown-file-preview').getByRole('heading', { name: 'second body' })
    : preview.locator('.cm-content');
  await expect(source).toHaveText('second body');
  await expect(
    preview.getByRole('button', { name: 'Close file window', exact: true })
  ).toBeFocused();
  await expect(preview.locator('.file-preview-header [data-mar-icon="close"]')).toHaveCount(0);

  return {
    source,
    async verifyDownload() {
      const downloadEvent = page.waitForEvent('download');
      await preview.getByRole('button', { name: /^(Download file|下载文件)$/iu }).click();
      const downloaded = await downloadEvent;
      expect(downloaded.suggestedFilename()).toBe(textFile);
      expect(await readFile(await downloaded.path())).toEqual(bodies[1]);
      expect(rangeReads).toEqual([{ offset: 0, length: bodies[1]!.byteLength }, undefined]);
      expect([...uploads.values()].map(({ parts }) => Buffer.concat(parts))).toEqual(bodies);
      expect(order).toEqual([
        'fin:upload-1',
        'complete:upload-1',
        'fin:upload-2',
        'complete:upload-2'
      ]);
      expect(carriers()).toBe(1);
      expect(oldRequests()).toBe(0);
    }
  };
}
async function verifyConversationFileContextMenu(page: Page, format: 'text' | 'markdown') {
  const { source } = await openConversationFileThroughRelay(page, format);
  const markdown = format === 'markdown';
  const body = page.locator('body');
  if (markdown) {
    await source.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
  } else {
    await source.focus();
    await source.press('Home');
    await source.press('Shift+End');
    await expect(
      page.locator('[data-workspace-preview-quote-actions]').getByRole('button', { name: 'Quote' })
    ).toBeVisible();
  }
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('second body');
  const point = await page.evaluate(() => {
    document.addEventListener(
      'contextmenu',
      (event) =>
        window.setTimeout(() => {
          document.body.dataset.fileContext = `${event.isTrusted}:${event.defaultPrevented}`;
        }, 0),
      { capture: true, once: true }
    );
    const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { x: rect.left + 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
  await expect(body).toHaveAttribute('data-file-context', `true:${!markdown}`);
  if (markdown) {
    await expect(copy).toHaveCount(0);
    await expect(page.locator('[data-workspace-preview-quote-actions]:visible')).toHaveCount(0);
  } else {
    const quote = page.getByRole('menuitem', { name: 'Quote', exact: true });
    await expect(quote).toBeEnabled();
    await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toBeDisabled();
    await copy.click();
    await expect(body).toHaveAttribute('data-copied-file-text', 'second body');
    await source.focus();
    await source.press('Home');
    await source.press('Shift+End');
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await quote.click();
    await expect(page.locator('.quote-pin')).toBeVisible();
    await page.locator('.workspace-file-window-close').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.composer-quote-tag')).toContainText('second body');
  }
}
test('Hosted Composer stops offering insertion while a Run is cancelling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await openHostedSend(page);
  const stop = f.composer.locator('.conversation-stop-button');
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    await expect(f.input).toHaveValue('');
    await f.input.fill('Keep this follow-up draft.');
    await expect(f.send).toBeEnabled();
    // The activity update can arrive while Watch still reports the Run as RUNNING.
    await f.emitActivity('CANCELLING', 1);
    await expect(stop).toBeDisabled();
    await expect(f.send).toHaveCount(0);
    await expect(f.input).toHaveAttribute('readonly', '');
    await f.emitRun('SUCCEEDED');
    await f.emitActivity('IDLE', 2);
    await expect(f.send).toBeEnabled();
    await expect(f.input).toHaveValue('Keep this follow-up draft.');
    expect(f.requests).toHaveLength(1);
  } finally {
    f.release();
  }
});
downloadTest(
  'Hosted inline images download their original path without a directory lookup',
  async ({ page }) => {
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"/>');
    const name = 'chart #a?b+ 1.svg';
    const path = '/tmp/' + name;
    const { uploads, rangeReads } = await installConversationFileRelay(page);
    uploads.set('upload-2', {
      name,
      parts: [bytes],
      purpose: 'CONVERSATION_FILE',
      size: bytes.length,
      mimeType: 'image/svg+xml'
    });
    const requests: string[] = [];
    const root = '**/conversations/conversation-1/files';
    await page.route(root + '/content?*', (route) => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get('path')).toBe(path);
      query.delete('path');
      expect(query.get('ts')).toMatch(/^\d+$/u);
      query.delete('ts');
      requests.push(query.toString());
      return route.fulfill({
        contentType: 'image/svg+xml',
        headers: { 'x-mar-image-resized': '1' },
        body:
          query.size === 0
            ? bytes
            : '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'
      });
    });
    let descriptions = 0;
    await page.route(root + '/metadata?*', (route) => {
      descriptions++;
      expect([...new URL(route.request().url()).searchParams]).toEqual([['path', path]]);
      return route.fulfill({
        json: {
          id: 'chart',
          conversationId: 'conversation-1',
          category: 'FILE',
          logicalPath: path,
          relativePath: name,
          displayName: name,
          mimeType: 'image/svg+xml',
          size: bytes.length,
          createdAt: 1,
          updatedAt: 2
        }
      });
    });
    await page.route(root + '/stream-ticket', (route) => {
      expect(route.request().postDataJSON()).toEqual({ path });
      rangeReads.push(undefined);
      return route.fulfill({ json: { ticket: '0' } });
    });
    const turn = conversationHistoryTurn('session-1', 'Plot');
    turn.items.push({
      ...turn.items[0]!,
      id: 'linked',
      kind: 'assistant_message',
      payload: { text: '![Plot](/tmp/chart%20%23a%3Fb+%201.svg)', format: 'markdown', model: null }
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.locator('.agent-markdown img').click();
    const dialog = page.getByRole('dialog', { name: /Plot/u });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 20);
    const action = dialog.getByRole('button', { name: 'Download file' });
    await expect(action).toBeEnabled();
    expect(descriptions).toBe(0);
    const event = page.waitForEvent('download');
    await action.click();
    const result = await event;
    // The native save dialog may sanitize '?' even though the Relay path is exact.
    expect(result.suggestedFilename()).toMatch(/^chart #a[?_]b\+ 1\.svg$/u);
    expect(await readFile(await result.path())).toEqual(bytes);
    expect(descriptions).toBe(1);
    expect(requests).toEqual(['maxWidth=320&maxHeight=240', 'maxWidth=2560&maxHeight=2560']);
    const original = dialog.getByRole('button', { name: 'View original' });
    await original.click();
    await expect(original).toHaveCount(0);
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
    expect(requests.at(-1)).toBe('');
  }
);
test('Hosted directory links skip previews without hiding invalid file errors', async ({
  page
}) => {
  const turn = conversationHistoryTurn('session-1', 'Files');
  turn.items.push({
    ...turn.items[0]!,
    id: 'folder-link',
    kind: 'assistant_message',
    payload: {
      text: '[Folder](/workspace/files/endless-watch/) [Project](/workspace/files/endless-watch) [Invalid](/workspace/files/broken)',
      format: 'markdown',
      model: null
    }
  });
  const metadata = '**/conversations/conversation-1/files/metadata?*';
  const paths: (string | null)[] = [];
  await page.route(metadata, (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    paths.push(path);
    const code =
      path === '/workspace/files/endless-watch' ? 'FILE_IS_DIRECTORY' : 'CONVERSATION_FILE_INVALID';
    return route.fulfill({
      status: 400,
      json: { error: { code, message: 'Not a regular file.', requestId: 'folder-test' } }
    });
  });
  await openHostedSend(page, { historyTurns: [turn] });
  await page.getByRole('link', { name: 'Folder', exact: true }).click();
  const project = page.getByRole('link', { name: 'Project', exact: true });
  for (const external of [false, true]) {
    const response = page.waitForResponse(metadata);
    await project.click({ modifiers: external ? ['ControlOrMeta'] : [] });
    await (await response).finished();
  }
  await page.getByRole('link', { name: 'Invalid', exact: true }).click();
  await expect(page.locator('.mar-message--error')).toHaveCount(1);
  await expect(page.locator('.mar-message--error')).toContainText('CONVERSATION_FILE_INVALID');
  expect(paths).not.toContain('/workspace/files/endless-watch/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
});
test('Hosted Markdown from the file list opens a ticketed conversation preview', async ({
  page
}) => {
  const { uploads } = await installConversationFileRelay(page);
  const bytes = Buffer.from('# Listed report');
  const name = 'report.md';
  const mimeType = 'text/markdown';
  const size = bytes.length;
  uploads.set('upload-2', { name, mimeType, size, parts: [bytes], purpose: 'CONVERSATION_FILE' });
  const file = {
    id: 'listed',
    conversationId: 'conversation-1',
    category: 'FILE',
    relativePath: name,
    displayName: name,
    mimeType,
    size,
    createdAt: 1,
    updatedAt: 2
  } as const;
  const root = '**/conversations/conversation-1';
  await page.route(root + '/files/listed/metadata', (route) => route.fulfill({ json: file }));
  await page.route(root + '/files/listed/stream-ticket', (route) =>
    route.fulfill({ json: { ticket: '0' } })
  );
  // Serve the standalone fixture at the Console URL generated by the file list.
  await page
    .context()
    .route('**/console?standaloneFile=1*', (route) =>
      route.continue({ url: fixture.url + 'standalone-preview.html' })
    );
  const ticket = 'b'.repeat(64);
  await page.route(root + '/preview-links', (route) => {
    expect(route.request().postDataJSON()).toEqual({ path: name });
    return route.fulfill({ json: { ticket } });
  });
  await page.context().route(root + '/markdown-preview/report.md?*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('__mar_preview')).toBe(ticket);
    return route.fulfill({ contentType: mimeType, body: '# Saved report' });
  });
  await openHostedSend(page, { previewFiles: [file] });
  await page.locator('.file-open').filter({ hasText: name }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Listed report' })).toBeVisible();
  const popup = page.context().waitForEvent('page', { timeout: 4000 });
  await dialog.getByRole('button', { name: 'Open Markdown preview' }).click();
  const rendered = await popup;
  await expect(rendered).toHaveURL(/#preview=b{64}$/u);
  const query = new URL(rendered.url()).searchParams;
  expect(query.get('logicalPath')).toBe('/workspace/files/report.md');
  expect(query.get('markdownPreview')).toBe('1');
  await expect(rendered.getByRole('heading', { name: 'Saved report' })).toBeVisible();
  await expect(rendered.locator('.standalone-file-preview')).not.toContainText(name);
  await rendered.close();
});

for (const persistent of [false, true])
  test(`Hosted Markdown renders sibling images and opens a ${persistent ? 'saved' : 'temporary'} preview`, async ({
    page
  }) => {
    const directory = persistent ? '/workspace/files' : '/tmp';
    const turn = conversationHistoryTurn('session-1', 'Summary');
    turn.items.push({
      ...turn.items[0]!,
      id: 'report-link',
      kind: 'assistant_message',
      payload: { text: `[Report](${directory}/report.md)`, format: 'markdown', model: null }
    });
    const { uploads } = await installConversationFileRelay(page);
    const bytes = Buffer.from('![Chart](chart%20%231.svg)');
    const name = 'report.md';
    const mimeType = 'text/markdown';
    const size = bytes.length;
    uploads.set('upload-2', { name, mimeType, size, parts: [bytes], purpose: 'CONVERSATION_FILE' });
    const root = '**/conversations/conversation-1/files';
    await page.route(root + '/metadata?*', (route) =>
      route.fulfill({
        json: {
          id: 'report',
          conversationId: 'conversation-1',
          category: 'FILE',
          logicalPath: `${directory}/report.md`,
          ...(persistent ? { sitePath: name } : {}),
          relativePath: name,
          displayName: name,
          mimeType,
          size,
          createdAt: 1,
          updatedAt: 2
        }
      })
    );
    await page.route(root + '/stream-ticket', (route) => route.fulfill({ json: { ticket: '0' } }));
    await page.route(root + '/content?*', (route) => {
      expect(new URL(route.request().url()).searchParams.get('path')).toBe(
        `${directory}/chart #1.svg`
      );
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="33" height="20"/>'
      });
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.getByRole('link', { name: 'Report', exact: true }).click();
    await expect(page.getByRole('dialog').locator('img')).toHaveJSProperty('naturalWidth', 33);
    const openPreview = page.getByRole('button', { name: 'Open Markdown preview' });
    await expect(openPreview).toBeVisible({ timeout: 2000 });
    await page.getByRole('dialog').getByRole('button', { name: 'More file actions' }).click();
    await expect(page.getByRole('menuitem', { name: /Markdown/i })).toBeVisible();
    await page.keyboard.press('Escape');
    const grants: string[] = [];
    await page.route('**/conversations/conversation-1/preview-links', (route) => {
      grants.push(route.request().postDataJSON().path);
      return route.fulfill({ json: { ticket: 'b'.repeat(64) } });
    });
    if (!persistent) {
      const dialog = page.getByRole('dialog');
      const read = page.waitForResponse((response) => response.url().endsWith('/stream-ticket'));
      await dialog.getByRole('button', { name: 'Reload', exact: true }).click();
      await read;
      await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 33);
    }
    const popup = page.context().waitForEvent('page', { timeout: 4000 });
    if (persistent) await openPreview.click();
    else await page.keyboard.press('Control+Shift+v');
    const rendered = await popup;
    await rendered.waitForURL((url) => url.searchParams.get('markdownPreview') === '1', {
      timeout: 3500
    });
    expect(new URL(rendered.url()).searchParams.get('logicalPath')).toBe(`${directory}/report.md`);
    expect(grants).toEqual(persistent ? [name] : []);
    await rendered.close();
    if (persistent) return;
    await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture-csrf'));
    await page.goto(
      `${fixture.url}standalone-preview.html?standaloneFile=1&source=conversation&nodeId=node-1&workspaceId=conversation-1&conversationId=conversation-1&logicalPath=/tmp/report.md&path=/tmp/report.md&markdownPreview=1`
    );
    await expect(page.locator('.markdown-preview-page img')).toHaveJSProperty('naturalWidth', 33);
  });
downloadTest(
  'Chat ZIP links download the original archive without a delivery card',
  async ({ page }, testInfo) => {
    const bytes = Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]);
    await installLinkedOutput(page, 'assets.zip', 'application/zip', bytes);
    const turn = conversationHistoryTurn('session-1', 'Archive');
    turn.items.push({
      ...turn.items[0]!,
      id: 'archive',
      kind: 'assistant_message',
      payload: { text: '[Archive](/tmp/assets.zip)', format: 'markdown', model: null }
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.getByRole('link', { name: 'Archive', exact: true }).click();
    await expect(page.locator('.file-delivery')).toHaveCount(0);
    const dialog = page.getByRole('dialog');
    const action = dialog
      .getByRole('button', { name: 'Download file' })
      .filter({ hasText: 'Download file' });
    await expect(action).toBeEnabled();
    await dialog.screenshot({ path: testInfo.outputPath('zip.png'), animations: 'disabled' });
    const event = page.waitForEvent('download');
    await action.click();
    const file = await event;
    expect(file.suggestedFilename()).toBe('assets.zip');
    expect(await readFile(await file.path())).toEqual(bytes);
  }
);
test('Detached Chat HTML executes the authorized file in the sandbox instead of showing source', async ({
  page
}) => {
  const bytes = Buffer.from(
    '<h1>Initial</h1><script>document.querySelector("h1").textContent="Rendered report"</script>'
  );
  await installLinkedOutput(page, 'report.html', 'text/html', bytes);
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture-csrf'));
  await page.goto(
    `${fixture.url}standalone-preview.html?standaloneFile=1&source=conversation&nodeId=node-1&workspaceId=conversation-1&conversationId=conversation-1&logicalPath=/tmp/report.html&path=/tmp/report.html&htmlPreview=1`
  );
  await expect(
    page.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('Rendered report')
  ).toBeVisible();
});
for (const stage of ['document', 'bundle', 'reload'] as const) {
  test(`Hosted Chat preserves Ctrl-clicks while the first popup ${stage} is pending`, async ({
    page,
    context
  }) => {
    const names = stage === 'reload' ? ['first', 'second', 'third'] : ['first', 'second'];
    const turn = conversationHistoryTurn(
      'session-1',
      [
        'Files',
        '<mar_attachments>',
        ...names.map(
          (id) =>
            `  <file name="${id}.mp4" mime="video/mp4" path="mar-attachment://conversation/${id}" />`
        ),
        '</mar_attachments>'
      ].join('\n')
    );
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const navigations: string[] = [];
    await context.route('**/api/auth/me', (route) =>
      route.fulfill({ json: { authenticated: true, userId: 1 } })
    );
    await context.route('**/console?standaloneFile=1**', async (route) => {
      navigations.push(new URL(route.request().url()).searchParams.get('fileId')!);
      if (stage === 'document' && navigations.length === 1) {
        started.resolve();
        await release.promise;
      }
      return route.fulfill({
        response: await route.fetch({ url: fixture.url + 'standalone-preview.html' })
      });
    });
    if (stage !== 'document')
      await context.route('**/standalone-preview-app.ts*', async (route) => {
        if (navigations.length > 1) return route.continue();
        started.resolve();
        await release.promise;
        await route.continue();
      });
    await context.route('**/conversations/*/files/*/metadata', (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
      return route.fulfill({
        json: {
          id,
          category: 'ATTACHMENT',
          conversationId: 'conversation-1',
          relativePath: id + '.mp4',
          displayName: id + '.mp4',
          mimeType: 'video/mp4',
          size: 100,
          createdAt: 1,
          updatedAt: 1
        }
      });
    });
    await context.route('**/conversations/*/files/*/content*', (route) => route.abort());
    await openHostedSend(page, { historyTurns: [turn] });
    // Keep the WindowProxy, not a listener on the short-lived initial document.
    await page.evaluate(() => {
      const open = window.open.bind(window);
      window.open = (...args) => Object.assign(window, { chatPopup: open(...args) }).chatPopup;
    });
    const chips = page.locator('.conversation-file-chip');
    const popup = page.waitForEvent('popup');
    try {
      await chips.first().click({ modifiers: ['Control'] });
      await started.promise;
      await page.evaluate(() => {
        const child = (window as Window & { chatPopup?: Window | null }).chatPopup;
        if (!child) throw new Error('Expected the first Chat popup to be open');
        const focus = child.focus.bind(child);
        child.focus = () => {
          document.body.dataset.popupFocus = 'yes';
          focus();
        };
      });
      await chips.nth(1).click({ modifiers: ['Meta'] });
      await expect(page.locator('body')).toHaveAttribute('data-popup-focus', 'yes');
      if (stage === 'reload') {
        const external = await popup;
        await external.reload({ waitUntil: 'commit' });
        await expect(external.getByRole('heading', { name: 'first.mp4' })).toBeVisible();
        await chips.last().click({ modifiers: ['Control'] });
      }
    } finally {
      release.resolve();
    }
    const external = await popup;
    await expect(external.getByRole('tab')).toHaveText([
      'first.mp4',
      stage === 'reload' ? 'third.mp4' : 'second.mp4'
    ]);
    await expect(external.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
    expect(navigations).toEqual(stage === 'reload' ? ['first', 'first'] : ['first']);
    await external.close();
  });
}
test('Hosted independent file window retains same-name attachments and isolates account restoration', async ({
  page,
  context
}) => {
  const turn = conversationHistoryTurn(
    'session-1',
    'Files\n<mar_attachments>\n  <file name="same.mp4" mime="video/mp4" path="mar-attachment://conversation/first" />\n  <file name="same.mp4" mime="video/mp4" path="mar-attachment://conversation/second" />\n</mar_attachments>'
  );
  let userId = 1;
  let denied = false;
  await context.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { authenticated: true, userId } })
  );
  await context.route('**/console?standaloneFile=1**', async (route) =>
    route.fulfill({ response: await route.fetch({ url: fixture.url + 'standalone-preview.html' }) })
  );
  await context.route('**/conversations/*/files/*/metadata', (route) => {
    const parts = new URL(route.request().url()).pathname.split('/');
    const id = parts.at(-2)!;
    if (denied && parts.at(-4) === 'conversation-1' && id === 'first')
      return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    return route.fulfill({
      json: {
        id,
        category: 'ATTACHMENT',
        conversationId: parts.at(-4),
        relativePath: id + '/same.mp4',
        displayName: 'same.mp4',
        mimeType: 'video/mp4',
        size: 100,
        createdAt: 1,
        updatedAt: 1
      }
    });
  });
  const release = Promise.withResolvers<void>();
  await context.route('**/conversations/*/files/*/content*', async (route) => {
    await release.promise;
    await route.abort();
  });
  try {
    await openHostedSend(page, { historyTurns: [turn] });
    const chips = page.locator('.conversation-file-chip');
    await expect(chips).toHaveCount(2);
    await chips.first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('video')).toHaveAttribute('src', /first\/content/);
    await expect(dialog.getByRole('button', { name: 'Minimize file window' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close file window' }).click();
    await expect(dialog).toBeHidden();
    const popup = page.waitForEvent('popup');
    await chips.first().click({ modifiers: ['Control'] });
    const external = await popup;
    const video = external.locator('video:visible');
    await chips.last().click({ modifiers: ['Meta'] });
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /second\/content/);
    await chips.first().click({ modifiers: ['Control'] });
    await expect(video).toHaveAttribute('src', /first\/content/);
    await expect(external.getByRole('tab')).toHaveCount(2);
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /first\/content/);
    await external.getByRole('tab').last().click();
    await expect(video).toHaveAttribute('src', /second\/content/);
    // Open both links in the same turn, before the first lookup presents the overlay.
    await chips.evaluateAll((items) => items.forEach((item) => (item as HTMLElement).click()));
    await expect(dialog.getByRole('tab')).toHaveCount(2);
    await dialog.getByRole('tab').first().click();
    await expect(dialog.locator('video:visible')).toHaveAttribute('src', /first\/content/);
    await expect(video).toHaveAttribute('src', /second\/content/);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(external.getByRole('tab')).toHaveCount(2);
    // A different chat may deliver an attachment with the same id and display path.
    await external.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set('nodeId', 'node-2');
      url.searchParams.set('workspaceId', 'another-chat');
      url.searchParams.set('conversationId', 'another-chat');
      window.dispatchEvent(
        new CustomEvent('mar-open-standalone-file', { cancelable: true, detail: { url: url.href } })
      );
    });
    await expect(external.getByRole('tab')).toHaveCount(3);
    await expect(video).toHaveAttribute(
      'src',
      /nodes\/node-2\/conversations\/another-chat\/files\/second\/content/
    );
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(3);
    await expect(video).toHaveAttribute('src', /another-chat\/files\/second\/content/);
    await external.getByRole('tab').first().click();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    denied = true;
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /another-chat\/files\/second\/content/);
    await expect(external.locator('video[src*="first"]')).toHaveCount(0);
    userId = 2;
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(0);
    await expect(external.locator('video')).toHaveCount(0);
    await expect(external.locator('.file-preview-state')).toBeVisible();
    // A fresh, explicitly opened target belongs to the new account, never to the snapshot.
    await chips.last().click({ modifiers: ['Control'] });
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/second\/content/);
    await expect(external.getByRole('tab')).toHaveCount(0);
    userId = 3;
    denied = false;
    await external.route(
      '**/conversations/conversation-1/files/first/metadata',
      (route) => route.fulfill({ status: 503, json: { code: 'NODE_UNAVAILABLE' } }),
      { times: 1 }
    );
    await chips.first().click({ modifiers: ['Control'] });
    await expect(external.locator('.file-preview-state')).toBeVisible();
    await expect(external.locator('video')).toHaveCount(0);
    await page.bringToFront();
    await external.bringToFront();
    await external.locator('.file-preview-state button').click();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    await expect(external.locator('video')).toHaveCount(1);
    await external.reload();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    await expect(external.locator('video')).toHaveCount(1);
    await external.close();
  } finally {
    release.resolve();
  }
});
for (const webpage of [false, true]) {
  test(`Hosted late file does not interrupt the newer ${webpage ? 'webpage' : 'file tab'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    if (webpage) await previewFiles(page);
    const turn = conversationHistoryTurn('session-1', 'Files');
    const next = webpage ? '/workspace/files/two.htm' : '/tmp/fast.png';
    turn.items.push({
      ...turn.items[0]!,
      id: 'file-links',
      kind: 'assistant_message',
      payload: { text: `[Slow](/tmp/slow.png) [Next](${next})`, format: 'markdown', model: null }
    });
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/conversations/conversation-1/files/metadata?*', async (route) => {
      const path = new URL(route.request().url()).searchParams.get('path')!;
      if (!path.endsWith('.png')) return route.fallback();
      const name = path.split('/').at(-1)!;
      if (name === 'slow.png') {
        pending.resolve();
        await release.promise;
      }
      await route.fulfill({
        json: {
          id: name,
          conversationId: 'conversation-1',
          category: 'FILE',
          logicalPath: path,
          relativePath: name,
          displayName: name,
          mimeType: 'image/png',
          size: 100,
          createdAt: 1,
          updatedAt: 2
        }
      });
    });
    await page.route('**/conversations/conversation-1/files/content?*', (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="20"/>'
      })
    );
    await openHostedSend(page, { historyTurns: [turn] });
    const dialog = page.getByRole('dialog');
    const heading = dialog.locator('.file-preview-header:visible h2');
    try {
      await page.getByRole('link', { name: 'Slow' }).click();
      await pending.promise;
      await page.getByRole('link', { name: 'Next', exact: true }).click();
      if (webpage)
        await expect(
          page.locator('#conversation-aside').getByRole('tab', { name: /Ready: two.htm/ })
        ).toBeVisible();
      else await expect(heading).toHaveText('fast.png');
    } finally {
      release.resolve();
    }
    if (webpage) {
      const restore = page.getByRole('button', { name: 'Restore file window' });
      await expect(restore).toBeVisible();
      await expect(dialog).toBeHidden();
      await restore.click();
    } else {
      await expect(dialog.getByRole('tab')).toHaveCount(2);
      await expect(dialog.getByRole('tab', { name: 'fast.png' })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await dialog.getByRole('tab', { name: 'slow.png' }).click();
    }
    await expect(heading).toHaveText('slow.png');
  });
}
test('Hosted image links request bounded previews and expose only resized originals', async ({
  page
}) => {
  const turn = conversationHistoryTurn('session-1', 'Pictures');
  turn.items.push({
    ...turn.items[0]!,
    id: 'file-link',
    kind: 'assistant_message',
    payload: {
      text: '[Large](/workspace/scratch/big.png) [Small](/tmp/small.png)',
      format: 'markdown',
      model: null
    }
  });
  const root = '**/conversations/conversation-1/files';
  const requests: string[] = [];
  await page.route(root + '/metadata?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')!;
    const name = path.split('/').at(-1)!;
    return route.fulfill({
      json: {
        id: name,
        conversationId: 'conversation-1',
        category: 'FILE',
        logicalPath: path,
        relativePath: name,
        displayName: name,
        mimeType: 'image/png',
        size: 333,
        createdAt: 1,
        updatedAt: 2
      }
    });
  });
  await page.route(root + '/content?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const path = query.get('path')!;
    query.delete('path');
    expect(query.get('ts')).toMatch(/^\d+$/u);
    query.delete('ts');
    requests.push(path + '?' + query.toString());
    const resized = path.endsWith('big.png') && query.has('maxWidth');
    const width = resized ? 24 : 48;
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': resized ? '1' : '0' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"/>`
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  const dialog = page.getByRole('dialog');
  const original = dialog.getByRole('button', { name: 'View original' });
  await page.getByRole('link', { name: 'Large' }).click();
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 24);
  await original.click();
  await expect(original).toHaveCount(0);
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Minimize file window' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close file window' }).click();
  await expect(dialog).toBeHidden();
  // Hold the older request until the newer tab is showing the original image.
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(root + '/metadata?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('path') === '/tmp/small.png') {
      pending.resolve();
      await release.promise;
    }
    await route.fallback();
  });
  try {
    await page.getByRole('link', { name: 'Small' }).click();
    await pending.promise;
    await page.getByRole('link', { name: 'Large' }).click();
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 24);
    await original.click();
    await expect(original).toHaveCount(0);
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  } finally {
    release.resolve();
  }
  await expect(dialog.getByRole('tab')).toHaveCount(2);
  const small = dialog.getByRole('tab', { name: 'small.png' });
  await small.click();
  await expect(small).toHaveAttribute('aria-selected', 'true');
  await dialog.getByRole('tab', { name: 'big.png' }).click();
  await expect(dialog.locator('img:visible')).toHaveJSProperty('naturalWidth', 48);
  await small.click();
  await page.keyboard.press('Alt+w');
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await expect(dialog.locator('.file-preview-header h2')).toHaveText('big.png');
  await expect(original).toHaveCount(0);
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('link', { name: 'Small' })).toBeVisible();
  expect(requests).toEqual([
    '/workspace/scratch/big.png?maxWidth=2560&maxHeight=2560',
    '/workspace/scratch/big.png?',
    '/workspace/scratch/big.png?maxWidth=2560&maxHeight=2560',
    '/workspace/scratch/big.png?',
    '/tmp/small.png?maxWidth=2560&maxHeight=2560'
  ]);
});
test('Hosted Files blocks another selection until the upload settles', async ({ page }) => {
  await installConversationFileRelay(page);
  await openHostedSend(page);
  const gate = Promise.withResolvers<void>();
  await page.route('**/uploads/preflight', async (route) => {
    await gate.promise;
    await route.fallback();
  });
  const button = page.locator('.files-drop-target');
  const input = page.locator('.related-files-input');
  try {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
    await picker.setFiles({
      name: 'held.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('held')
    });
    await expect(input).toBeDisabled();
    await expect(button).toBeDisabled();
    await expect(button).not.toHaveAttribute('aria-disabled', 'false');
    await expect(button).toHaveCSS('cursor', 'not-allowed');
  } finally {
    gate.resolve();
  }
  await expect(page.locator('.file-open').filter({ hasText: 'held.txt' })).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(input).toBeEnabled();
});
downloadTest(
  'Hosted Files uploads, previews, and downloads through one browser Relay socket',
  async ({ page }) => {
    const { verifyDownload } = await openConversationFileThroughRelay(page, 'text');
    await verifyDownload();
    await page.keyboard.press('Escape');
    let deletes = 0;
    await page.route(
      '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-1',
      (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        deletes++;
        return route.fulfill({ json: { deletedFileId: 'file-upload-1', files: [] } });
      }
    );
    const remove = page.getByRole('button', { name: 'Delete file “browser-0.bin”' });
    await remove.click();
    const confirmation = page.getByRole('dialog');
    const confirm = confirmation.getByRole('button', { name: 'Delete file', exact: true });
    await expect(confirm).toHaveClass(/mar-ui-button--danger/);
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirmation).toHaveCount(0);
    await expect(remove).toBeVisible();
    expect(deletes).toBe(0);
    await remove.click();
    await confirm.click();
    await expect(remove).toHaveCount(0);
    expect(deletes).toBe(1);
  }
);
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
test('Hosted Files offers Copy and Quote without Paste in plain-text previews', async ({
  page
}) => {
  await verifyConversationFileContextMenu(page, 'text');
});
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
test('Hosted Files keeps native context menus in rendered Markdown', async ({ page }) => {
  await verifyConversationFileContextMenu(page, 'markdown');
});
for (const theme of ['daylight', 'dark']) {
  test(`Hosted draft keeps its canvas and controls steady after history in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    const refreshStarted = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const switchModels = Promise.withResolvers<void>();
    let catalogReads = 0;
    let firstTemplateModelReads = 0;
    await page.route('**/api/conversation-templates', (route) =>
      route.fulfill({
        json: { templates: ++catalogReads === 1 ? [template] : [template, alternate] }
      })
    );
    await page.route('**/conversation-templates/*/model-options', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith(`/${alternate.id}/model-options`)) {
        await switchModels.promise;
        return route.fulfill({ json: { models: [models[1]], defaultModelId: 'model-2' } });
      }
      if (++firstTemplateModelReads > 1) {
        refreshStarted.resolve();
        await refresh.promise;
      }
      return route.fulfill({ json: { models: [models[0]], defaultModelId: 'model-1' } });
    });

    const historyMessage = 'Previously sent message';
    await openHostedSend(page, {
      theme,
      historyTurns: [conversationHistoryTurn('session-1', historyMessage)]
    });
    const main = page.locator('#conversation-pane-conversation');
    const history = main.locator('.conversation-scroll');
    await expect(history.getByText(historyMessage)).toBeVisible();
    const historyCanvas = await history.evaluate(
      (element) => getComputedStyle(element).backgroundColor
    );
    const newChat = page.getByRole('button', { name: 'New chat', exact: true });
    const draft = main.locator('.conversation-entry-page');
    const input = draft.locator('textarea');
    const templateControl = draft.locator('.conversation-template-trigger');
    const modelControl = draft.locator('.conversation-model-slot .mar-ui-select__trigger');

    await newChat.click();
    await expect(modelControl).toHaveText('Model One High');
    await input.fill('Keep this draft while switching templates');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(history.getByText(historyMessage)).toBeVisible();
    await newChat.click();
    await expect(modelControl).toHaveText('Model One High');
    const draftCanvas = await draft.evaluate((element) => {
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        const color = getComputedStyle(parent).backgroundColor;
        if (color !== 'rgba(0, 0, 0, 0)') return color;
      }
    });
    expect.soft(draftCanvas).toBe(historyCanvas);

    try {
      await templateControl.click();
      await refreshStarted.promise;
      const alternateItem = page.getByRole('menuitem', { name: alternate.name, exact: true });
      await expect(alternateItem).toBeVisible();
      await expect.soft(modelControl).toBeEnabled({ timeout: 1000 });
      await expect
        .soft(draft.locator('.conversation-model-slot [data-mar-icon="chevron-down"]'))
        .toBeVisible({ timeout: 1000 });
      await expect(modelControl).toHaveText('Model One High');

      await alternateItem.click();
      await expect(templateControl).toHaveText(alternate.name);
      await expect(modelControl).toBeDisabled();
      await expect(draft.locator('.mar-ui-select__suffix .mar-ui-select__loading')).toBeVisible();
      switchModels.resolve();
      await expect(modelControl).toHaveText('Model Two High');
      const refreshed = page.waitForResponse('**/conversation-templates/template-1/model-options');
      refresh.resolve();
      await refreshed;
      await expect(modelControl).toHaveText('Model Two High');
      await expect(modelControl).toBeEnabled();

      await templateControl.click();
      await page.getByRole('menuitem', { name: template.name, exact: true }).click();
      await expect(templateControl).toHaveText(template.name);
      await expect(modelControl).toHaveText('Model One High');
      await expect(input).toHaveValue('Keep this draft while switching templates');
      await expect(history).toHaveCount(0);
    } finally {
      refresh.resolve();
      switchModels.resolve();
    }
  });
}
test('A model refresh failure remains retryable after returning from history', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const refreshStarted = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let modelReads = 0;
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  await page.route('**/conversation-templates/*/model-options', async (route) => {
    if (++modelReads === 2) {
      refreshStarted.resolve();
      await refresh.promise;
      return route.fulfill({ status: 503, json: { error: 'MODELS_UNAVAILABLE' } });
    }
    return route.fulfill({ json: { models, defaultModelId: 'model-1' } });
  });
  await openHostedSend(page);
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  const draft = page.locator('.conversation-entry-page');
  const model = draft.locator('.conversation-model-slot .mar-ui-select__trigger');
  const retry = draft.getByRole('button', { name: 'Could not load models. Retry' });

  try {
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    await draft.locator('.conversation-template-trigger').click();
    await refreshStarted.promise;
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(draft).toHaveCount(0);
    await newChat.click();
    await expect(model).toBeEnabled();
    refresh.resolve();
    await expect(retry).toBeVisible();
    await expect(model).toHaveText('Model One High');
    await retry.click();
    await expect.poll(() => modelReads).toBe(3);
    await expect(
      draft.locator('.conversation-model-slot [data-mar-icon="chevron-down"]')
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    refresh.resolve();
  }
});
test('A late catalog refresh loads the replacement template models after returning from history', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const refreshStarted = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let catalogReads = 0;
  await page.route('**/api/conversation-templates', async (route) => {
    if (++catalogReads === 1) return route.fulfill({ json: { templates: [template] } });
    refreshStarted.resolve();
    await refresh.promise;
    return route.fulfill({ json: { templates: [alternate] } });
  });
  await page.route('**/conversation-templates/*/model-options', (route) => {
    const index = route.request().url().endsWith(`/${alternate.id}/model-options`) ? 1 : 0;
    return route.fulfill({ json: { models: [models[index]], defaultModelId: models[index]!.id } });
  });
  await openHostedSend(page);
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  const draft = page.locator('.conversation-entry-page');
  const templateControl = draft.locator('.conversation-template-trigger');
  const model = draft.locator('.conversation-model-slot .mar-ui-select__trigger');
  try {
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    await templateControl.click();
    await refreshStarted.promise;
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(draft).toHaveCount(0);
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    refresh.resolve();
    await expect(templateControl).toHaveText(alternate.name);
    await expect(model).toHaveText('Model Two High');
    await expect(model).toBeEnabled();
  } finally {
    refresh.resolve();
  }
});
for (const theme of ['daylight', 'dark']) {
  test(`Hosted Composer keeps its focus border through keyboard and mouse send in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    const f = await openHostedSend(page, { theme });
    const shell = f.composer.locator('.composer-shell');
    try {
      await expect(f.input).toBeEditable();
      const idleBorder = await shell.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      await f.input.fill(f.prompt);
      const focusedBorder = await shell.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      expect(focusedBorder).not.toBe(idleBorder);

      await f.input.press('Enter');
      await expect.poll(() => f.requests.length).toBe(1);
      await expect(f.input).toHaveAttribute('readonly', '');
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      f.reply(true);
      await expect(f.input).toBeEditable();
      await expect(f.input).toHaveValue(f.prompt);
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);

      await f.send.hover();
      await page.mouse.down();
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      await page.mouse.up();
      await expect.poll(() => f.requests.length).toBe(2);
      await expect(f.input).toHaveAttribute('readonly', '');
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      f.reply();
      await expect(f.input).toHaveValue('');
      await expect(f.input).toBeEditable();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      await f.input.blur();
      await expect(shell).toHaveCSS('border-top-color', idleBorder);
    } finally {
      f.release();
    }
  });
}
test('Hosted send displays only request feedback before Watch, including after HTTP settlement', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const f = await openHostedSend(page);
  try {
    await f.input.fill(f.prompt);
    await f.input.blur();
    await expect(f.send).toHaveCSS('background-color', 'rgb(36, 114, 212)');
    await expect(f.send).toHaveCSS('color', 'rgb(255, 255, 255)');
    const sendIconWidth = await f.send
      .locator('[data-mar-icon="send"]')
      .evaluate((icon) => parseFloat(getComputedStyle(icon).width));
    await page.screenshot({ path: testInfo.outputPath('chat-ready-dark.png') });
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await expect(f.sending).toBeVisible();
    await expect(f.sending).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.send).toBeDisabled();
    const spinner = f.send.locator('[data-mar-icon="loading-action"]');
    const spinnerWidth = await spinner.evaluate((icon) => parseFloat(getComputedStyle(icon).width));
    expect(spinnerWidth / sendIconWidth).toBeCloseTo(0.8, 1);
    await expect(spinner).toHaveCSS('animation-name', 'none');
    await f.composer.screenshot({ path: testInfo.outputPath('chat-sending-dark.png') });
    await expect(f.input).toHaveValue(f.prompt);
    await expect(f.message).toHaveCount(0);
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.elapsed).toHaveCount(0);
    await f.composer.evaluate((form: HTMLFormElement) => form.requestSubmit());

    f.reply(true);
    const error = page.locator('.mar-message--error');
    await expect(error).toBeVisible();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue(f.prompt);
    await expect(f.message).toHaveCount(0);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);
    expect(f.requests).toHaveLength(1);
    await error.locator('.mar-ui-message__close').click();
    await expect(error).toHaveCount(0);

    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(2);
    expect(f.requests[1]?.clientMessageId).not.toBe(f.requests[0]?.clientMessageId);
    f.reply();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue('');
    await expect(f.message).toHaveCount(0);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun();
    await expect(f.message).toBeVisible();
    await expect(f.working).toBeVisible();
    await expect(f.working).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    const stop = page.locator('.mar-composer-stop-action');
    await expect(stop).toHaveCSS('color', 'rgb(255, 98, 107)');
    const stopColors = await stop.evaluate((button) => {
      const style = getComputedStyle(button);
      return [style.backgroundColor, style.borderTopColor];
    });
    expect(stopColors.map(resolvedColorToHex)).toEqual(['#582c31', '#582c31']);
    await expect(f.elapsed).toBeVisible();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath('chat-running-dark.png') });

    await f.emitRun('CANCELLING');
    await expect(f.working.getByRole('status')).toHaveText('Stopping');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.elapsed).toBeVisible();
  } finally {
    f.release();
  }
});
test('Hosted send shows Watch messages immediately but gives sending status priority over Run activity', async ({
  page
}) => {
  const f = await openHostedSend(page);
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    const ring = f.working.locator('.mar-busy-indicator');
    await f.emitRun();
    await expect(f.message).toBeVisible();
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(ring).toHaveCount(1);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun('CANCELLING');
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(ring).toHaveCount(1);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun('SUCCEEDED');
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(f.elapsed).toHaveCount(0);
    await expect(f.sending).toBeVisible();
    f.reply();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue('');
    await expect(f.message).toHaveCount(1);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);
  } finally {
    f.release();
  }
});
for (const theme of ['daylight', 'dark']) {
  test(`Restored conversation stays editable during background refresh in ${theme}`, async ({
    page
  }, testInfo) => {
    const cachedMessage = 'Retained message';
    const snapshot = conversationSnapshotSchema.parse({
      nodeAppVersion: '0.11.31',
      conversation: {
        id: 'conversation-1',
        nodeId: 'node-1',
        sessionId: 'session-1',
        templateId: template.id,
        templateName: template.name,
        activeVersionId: 'version-1',
        title: 'A retained conversation',
        titleSource: 'CUSTOM',
        pinnedAt: null,
        status: 'ACTIVE',
        modelId: 'model-1',
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1,
        projectId: null,
        directoryVersion: 1,
        activity: { status: 'IDLE', version: 0, updatedAt: 0 }
      },
      template,
      run: null,
      turns: [conversationHistoryTurn('session-1', cachedMessage)],
      historyNextCursor: null,
      files: [],
      models,
      error: null,
      snapshotSequence: 1
    });
    let initialWatches = 0;
    const sent: string[] = [];
    let releaseWatch!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseWatch = resolve;
    });
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/hosted-template-fixture/current') return route.fulfill({ json: snapshot });
      if (path === '/api/conversations')
        return route.fulfill({ json: makeConversationDirectoryPage([snapshot.conversation]) });
      if (path === '/api/conversation-projects')
        return route.fulfill({ json: { items: [], nextCursor: null } });
      if (path.endsWith('/messages')) {
        sent.push(route.request().postDataJSON().prompt);
        return route.fulfill({
          json: { conversation: snapshot.conversation, queueItemId: 'queued' }
        });
      }
      if (path.endsWith('/watch')) {
        if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
        const body = route.request().postDataJSON();
        if (body.mode === 'initial') initialWatches++;
        await pending;
        return route.fulfill({
          json: {
            accepted: true,
            watchId: body.watchId,
            nodeGeneration: 'fixture-generation',
            expiresAt: Date.now() + 30_000
          }
        });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-pending=1&theme=${theme}`
    );
    const message = page.locator('.conversation-scroll').getByText(cachedMessage, { exact: true });
    const shell = page.locator('.composer-shell');
    const input = page.locator('.composer-input');
    const activity = page.locator('.composer-working');
    const activityColor = theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(77, 163, 255)';
    const send = page.locator('.conversation-send-button');
    let before: { backgroundColor: string; borderColor: string };
    try {
      await expect(message).toBeInViewport();
      await expect(
        page.locator('.conversation-loading-initial, .conversation-reload, .readonly-alert')
      ).toHaveCount(0);
      await expect(input).toBeEditable();
      await expect(activity).toHaveCount(0);
      before = await shell.evaluate((element) => {
        const { backgroundColor, borderColor } = getComputedStyle(element);
        return { backgroundColor, borderColor };
      });
      await input.fill('Keep this draft');
      await expect(send).toBeDisabled();
      const clipboardReads = await page.evaluateHandle(() => {
        let count = 0;
        navigator.clipboard.readText = async () => {
          count++;
          return 'Do not upload while waiting';
        };
        return () => count;
      });
      await input.press('Control+Alt+KeyV');
      expect(await clipboardReads.evaluate((reads) => reads())).toBe(0);
      await page.locator('.conversation-file-input').setInputFiles({
        name: 'late.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('late picker result')
      });
      await expect(page.locator('.conversation-attachments')).toHaveCount(0);
      await input.press('Enter');
      await expect(input).toHaveValue('Keep this draft');
      expect(sent).toEqual([]);
      await expect(input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', activityColor);
      await page.locator('.composer').screenshot({
        path: testInfo.outputPath('composer-refresh.png'),
        animations: 'disabled'
      });
    } finally {
      releaseWatch();
    }
    await expect(send).toBeEnabled();
    await expect(message).toBeInViewport();
    expect(initialWatches).toBe(1);
    await expect(input).toHaveValue('Keep this draft');
    expect(sent).toEqual([]);
    await expect(input).not.toHaveAttribute('readonly', '');
    await expect(input).toBeFocused();
    await expect(shell).toHaveCSS('border-top-color', activityColor);
    await input.blur();
    await expect(shell).toHaveCSS('background-color', before.backgroundColor);
    await expect(shell).toHaveCSS('border-color', before.borderColor);
    await send.click();
    await expect(input).toHaveValue('');
    expect(sent).toEqual(['Keep this draft']);
  });
}
test('Hosted retry follows the Watch error even when inventory still reports an offline Node', async ({
  page
}) => {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/hosted-template-fixture/current')
      return route.fulfill({ json: { conversation: { id: 'conversation-1', nodeId: 'node-1' } } });
    if (path.endsWith('/watch') && route.request().method() === 'POST')
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'CONVERSATION_WATCH_FAILED',
            message: 'Watch failed.',
            requestId: 'watch-failure'
          }
        }
      });
    if (path === '/api/conversations')
      return route.fulfill({ json: makeConversationDirectoryPage([]) });
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.goto(
    `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-pending=1&initial-empty=1&node-offline=1`
  );
  const retry = page.locator('.conversation-reload');
  await expect(retry).toHaveAttribute('aria-description', /watch-failure/);
  await expect(retry).toHaveText('Failed to load. Retry');
});
