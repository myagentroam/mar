import { startLiveReply, watchedConversation } from './support/web-conversation-fixture.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { expect, test, type Locator } from '@playwright/test';
import {
  serializeComposerTag,
  COMPOSER_SKILL_INSTRUCTION
} from '../../packages/protocol/src/composer-tags.js';
import { themeColor, verifyConversationThemes } from './support/conversation-visual.js';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  json
} from './support/web-console-api.js';

test('Assistant Markdown images use compact thumbnails and the conversation image preview', async ({
  page
}, testInfo) => {
  test.setTimeout(60_000);
  const longImageName = `External screenshot ${'long filename 中文 with spaces '.repeat(8)}.png`;
  const imageSizes = [
    { width: 1200, height: 900 },
    { width: 600, height: 1800 },
    { width: 2400, height: 200 }
  ];
  const imageSvg = ({ width, height }: { width: number; height: number }) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#4b80bd"/></svg>`;
  // A 12×10 GIF whose first frame is transparent and whose second frame is red.
  const animation = Buffer.from(
    'R0lGODlhDAAKAIAAAExpcQAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAADAAKAAACCYSPqcvtD6OcBQAh+QQFWgAAACwAAAAADAAKAIBMaXHrAAACCYyPqcvtD6OcBQA7',
    'base64'
  );
  animation.writeUInt16LE(1, 35); // Set a finite source loop count.
  animation.writeUInt16LE(35, 42); // Give the screenshot poll time to observe the transparent frame.
  async function expectVisibleGifFrame(image: Locator, visible = true): Promise<void> {
    await expect
      .poll(async () => {
        // Canvas drawImage on the GIF itself can read its first frame. Sample the rendered pixels.
        const screenshot = await image.screenshot({ scale: 'css', timeout: 2_000 });
        return page.evaluate(async (png) => {
          const bitmap = await createImageBitmap(new Blob([Uint8Array.from(png)]));
          try {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const context = canvas.getContext('2d')!;
            context.drawImage(bitmap, bitmap.width >> 1, bitmap.height >> 1, 1, 1, 0, 0, 1, 1);
            const [red = 0, green = 255, blue = 255] = context.getImageData(0, 0, 1, 1).data;
            return red > 180 && green < 40 && blue < 40;
          } finally {
            bitmap.close();
          }
        }, Array.from(screenshot));
      })
      .toBe(visible);
  }
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'markdown-images:segment:0',
          turnId: 'markdown-images',
          index: 0,
          runId: null,
          status: 'SUCCEEDED',
          items: [
            {
              id: 'markdown-images-answer',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: {
                text: `**Desktop**\n\n![Desktop screenshot](/tmp/desktop.png)\n\n**Mobile**\n\n![Mobile screenshot](output/mobile.png)\n\n![${longImageName}](https://images.example/screenshot.png)\n\n![Animation](output/animation.gif)`
              }
            }
          ]
        }
      ])
    )
  );
  await page.route('**/api/workspaces/workspace-1/files/content?**', (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('path') === 'output/animation.gif') {
      return query.get('originalGif') !== '1' || query.has('maxWidth') || query.has('maxHeight')
        ? route.fulfill({ status: 422 })
        : route.fulfill({ contentType: 'image/gif', body: animation });
    }
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': '0' },
      body: imageSvg(query.get('path')?.endsWith('mobile.png') ? imageSizes[1]! : imageSizes[0]!)
    });
  });
  await page.route('https://images.example/screenshot.png', (route) =>
    route.fulfill({ contentType: 'image/svg+xml', body: imageSvg(imageSizes[2]!) })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  for (const { width, height, theme } of [
    { width: 1440, height: 1000, theme: 'dark' },
    { width: 390, height: 844, theme: 'dark' },
    { width: 320, height: 568, theme: 'daylight' },
    { width: 667, height: 375, theme: 'daylight' }
  ]) {
    await page.evaluate((value) => localStorage.setItem('mar.theme', value), theme);
    await page.setViewportSize({ width, height });
    await page.reload();
    const thumbnails = page.locator('.agent-markdown [data-image-preview]');
    await expect(thumbnails).toHaveCount(4);
    for (let index = 0; index < imageSizes.length; index += 1) {
      const thumbnail = thumbnails.nth(index);
      const img = thumbnail.locator('img');
      await expect
        .poll(
          () =>
            img.evaluate((element: HTMLImageElement) => {
              if (!element.naturalWidth)
                element.scrollIntoView({ block: 'center', inline: 'nearest' });
              return element.naturalWidth;
            }),
          { message: `Load Markdown image ${index + 1} at ${width}×${height}` }
        )
        .toBe(imageSizes[index]!.width);
      const bounds = await img.boundingBox();
      // DOM rectangles can differ by a floating-point rounding step in Firefox.
      expect(bounds!.width).toBeLessThanOrEqual(160.01);
      expect(bounds!.height).toBeLessThanOrEqual(120.01);
      const source = await img.getAttribute('data-image-source');
      const name = await img.getAttribute('alt');
      const historyLayer = await page.evaluate(() => history.state?.__marTemporaryLayer);
      const previewResponse = source?.startsWith('/api/')
        ? page.waitForResponse((response) => {
            const previewUrl = new URL(source, page.url());
            previewUrl.searchParams.set('maxWidth', '2560');
            previewUrl.searchParams.set('maxHeight', '2560');
            const actual = new URL(response.url());
            if (!/^\d+$/u.test(actual.searchParams.get('ts') ?? '')) return false;
            actual.searchParams.delete('ts');
            return actual.href === previewUrl.href && response.ok();
          })
        : undefined;
      if (index === 1) {
        await thumbnail.focus();
        await page.keyboard.press('Enter');
      } else await thumbnail.click();
      const dialog = page.getByRole('dialog', { name: name!, exact: true });
      await expect(dialog).toBeVisible();
      await previewResponse;
      const previewImage = dialog.locator('img');
      await expect(previewImage).toHaveAttribute('src', previewResponse ? /^blob:/u : source!);
      await expect
        .poll(() => previewImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(imageSizes[index]!.width);
      const frame = dialog.locator('.file-preview-surface');
      const expectedWidth = width < 768 ? width : Math.min(1440, width - 32);
      const expectedHeight = width < 768 ? height : Math.min(960, height - 32);
      await expect
        .poll(() => frame.boundingBox())
        .toEqual({
          x: (width - expectedWidth) / 2,
          y: (height - expectedHeight) / 2,
          width: expectedWidth,
          height: expectedHeight
        });
      const title = dialog.locator('.file-preview-header h2');
      await expect(title).toHaveCSS(
        'font-size',
        await title.evaluate((element) => {
          const sample = document.createElement('span');
          sample.style.fontSize = 'var(--mar-font-size-title)';
          element.append(sample);
          const size = getComputedStyle(sample).fontSize;
          sample.remove();
          return size;
        })
      );
      await expect(title).toHaveText(name!);
      if (index === 2) {
        await title.hover();
        const tooltip = page.getByRole('tooltip').filter({ visible: true });
        await expect(tooltip).toHaveText(name!);
        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);
        await expect(dialog).toBeVisible();
      }
      await expect(title).toHaveCSS('text-overflow', 'ellipsis');
      await expect(previewImage).toBeVisible();
      const layout = await frame.evaluate((element) => {
        const body = element
          .querySelector('.workspace-file-page-frame-content')!
          .getBoundingClientRect();
        const viewport = element
          .querySelector('.mar-image-preview-viewport')!
          .getBoundingClientRect();
        const displayedImage = element.querySelector('img')!;
        const image = displayedImage.getBoundingClientRect();
        const close = element.querySelector('.mar-ui-dialog__close')!.getBoundingClientRect();
        const header = element.querySelector('.file-preview-header')!.getBoundingClientRect();
        return {
          imageFitsBody:
            image.left >= body.left &&
            image.top >= body.top &&
            image.right <= body.right &&
            image.bottom <= body.bottom,
          imagePreservesAspectRatio:
            Math.abs(
              image.height -
                (image.width * displayedImage.naturalHeight) / displayedImage.naturalWidth
            ) < 1,
          imageCenteredInViewport:
            Math.abs(image.left + image.width / 2 - (viewport.left + viewport.width / 2)) < 1 &&
            Math.abs(image.top + image.height / 2 - (viewport.top + viewport.height / 2)) < 1,
          imageNotUpscaled:
            image.width <= displayedImage.naturalWidth &&
            image.height <= displayedImage.naturalHeight,
          closeVisible:
            close.left >= 0 &&
            close.right <= innerWidth &&
            close.top >= 0 &&
            close.bottom <= innerHeight,
          headerAboveImage: header.bottom <= body.top,
          noOverflow: element.scrollHeight <= element.clientHeight
        };
      });
      expect(layout).toEqual({
        imageFitsBody: true,
        imagePreservesAspectRatio: true,
        imageCenteredInViewport: true,
        imageNotUpscaled: true,
        closeVisible: true,
        headerAboveImage: true,
        noOverflow: true
      });
      if (index === 1)
        await page.screenshot({ path: testInfo.outputPath(`image-preview-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      // On mobile, closing the dialog also releases its temporary browser-history entry.
      await expect
        .poll(() => page.evaluate(() => history.state?.__marTemporaryLayer))
        .toBe(historyLayer);
      await expect(thumbnail).toBeFocused();
    }
    await testInfo.attach(`markdown-images-${width}`, {
      body: await page.screenshot(),
      contentType: 'image/png'
    });
  }
  const gifThumbnail = page.getByRole('button', { name: /Animation/ }).getByRole('img');
  await gifThumbnail.scrollIntoViewIfNeeded();
  await expect
    .poll(() => gifThumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(12);
  await expect(gifThumbnail).toHaveAttribute('src', /^blob:/u);
  await expectVisibleGifFrame(gifThumbnail);
  await gifThumbnail.click();
  const gifDialog = page.getByRole('dialog', { name: 'Animation', exact: true });
  const gifPreview = gifDialog.getByRole('img');
  await expect(gifPreview).toBeVisible();
  await expect(gifPreview).toHaveAttribute('src', /^blob:/u);
  await expectVisibleGifFrame(gifPreview);
  for (let loop = 0; loop < 2; loop += 1) {
    await expectVisibleGifFrame(gifPreview, false);
    await expectVisibleGifFrame(gifPreview);
  }
  await expect(gifDialog.getByRole('button', { name: '查看原图' })).toHaveCount(0);
});
test('Live handoff follows the tail from idle through command and final reply', async ({
  page
}, testInfo) => {
  const { scroll, gap, run, session, user, publish, finish } = await startLiveReply(
    page,
    '检查文件树的交互测试结果。'
  );
  const reasoning = {
    id: 'plan-read',
    kind: 'reasoning',
    status: 'COMPLETED',
    startedAt: run.startedAt,
    processGroup: { id: 'check', isStart: true },
    payload: {
      representation: 'summary',
      sections: [{ index: 0, text: '正在核对目录展开和选中状态' }]
    }
  };
  const command = {
    id: 'test',
    kind: 'command_execution',
    processGroup: { id: 'check' },
    payload: { command: 'pnpm test', exitCode: 0 },
    startedAt: Date.now(),
    status: 'IN_PROGRESS'
  };
  await publish([user]);
  await expect(scroll.locator('.user_message')).toBeVisible();
  await publish([user, reasoning, command]);
  const label = scroll.locator('.process-activity-label');
  await expect(label).toContainText('命令');
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: session.id,
    performance: { runId: run.id, latencyMs: 3070, tokensPerSecond: 27.3 }
  });
  await expect(scroll.locator('.process-performance')).toContainText('27.3');
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(scroll.locator('.process-activity-indicator')).toBeVisible();
  const activityStart = (await scroll.locator('.process-activity').boundingBox())!.x;
  await expect(scroll.locator('.process-heading')).toHaveCSS('opacity', '1');
  await expect(scroll.locator('.command_execution')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('handoff-live.png'), animations: 'allow' });
  await publish([
    user,
    reasoning,
    { ...command, status: 'COMPLETED', completedAt: Date.now() },
    {
      id: 'final',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: '检查完成。展开目录时，原来的选中项保持不变。' }
    }
  ]);
  await expect(label).toHaveText('已完成');
  await finish();
  await expect(scroll.locator('.process-content')).toHaveCount(0);
  await expect(page.locator('.composer-working')).toHaveCount(0);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(scroll.locator('[data-quote-message-id="final"] p')).toBeInViewport();
  expect((await label.boundingBox())!.x).toBeCloseTo(activityStart, 1);
  await page.screenshot({ path: testInfo.outputPath('handoff-done.png') });
});
test('Sending an image in an idle session follows the latest message after its thumbnail loads', async ({
  page
}) => {
  const capabilities = ['history.read', 'turn.start'];
  await mockConsoleApi(
    page,
    'MANAGED',
    capabilities,
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  const session = {
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'codex',
    activity: 'IDLE',
    customTitle: 'Image upload conversation',
    control: { level: 'MANAGED', capabilities }
  };
  const history = watchedConversation([
    {
      id: 'history:segment:0',
      turnId: 'history',
      index: 0,
      status: 'SUCCEEDED',
      items: [
        {
          id: 'history-reply',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Earlier reply.\n\n'.repeat(60) }
        }
      ]
    }
  ]);
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(page, route, session, { ...history, session })
  );
  await page.route('**/api/workspaces/workspace-1/watch', (route) =>
    fulfillMockWorkspaceWatch(page, route, session, 'DIRECTORY')
  );

  const name = 'diagram.png';
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=',
    'base64'
  );
  await mockWorkspaceUploadRelay(page, {
    received: (_upload, body) => expect(body).toEqual(image)
  });
  const path = `mar-attachment://00000000-0000-4000-8000-000000000001/${name}`;
  const thumbnailPending = Promise.withResolvers<void>();
  await page.route('**/api/workspaces/workspace-1/files/content?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('path') !== path) return route.fallback();
    await thumbnailPending.promise;
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#4b80bd"/></svg>'
    });
  });
  const run = {
    id: 'image-run',
    sessionId: session.id,
    workspaceId: session.workspaceId,
    status: 'RUNNING',
    recoveryState: 'ACTIVE'
  };
  await page.route('**/api/agent-sessions/session-1/messages', (route) => {
    const body = route.request().postDataJSON();
    expect(body.attachmentIds).toHaveLength(1);
    return json(route, {
      session: { ...session, activity: 'RUNNING' },
      run: { ...run, clientMessageId: body.clientMessageId },
      delivery: 'STARTED'
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  const region = page.locator('.conversation-scroll');
  const bottomGap = () =>
    region.evaluate((el) => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight));
  await expect(region).toContainText('Earlier reply.');
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('Analyze this image');
  await page
    .locator('.attachment-file-input')
    .setInputFiles({ name, mimeType: 'image/png', buffer: image });
  await expect(page.getByText('已上传', { exact: true })).toBeVisible();
  await region.hover();
  await page.mouse.wheel(0, -240);
  await expect.poll(bottomGap).toBeGreaterThan(100);

  const sent = page.waitForResponse((response) => response.url().endsWith('/session-1/messages'));
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const request = (await sent).request().postDataJSON();
  await expect.poll(bottomGap).toBeLessThanOrEqual(1);
  const turn = {
    id: 'image-turn',
    sessionId: session.id,
    runId: run.id,
    status: 'RUNNING',
    items: []
  };
  const projected = watchedConversation([
    {
      id: 'image-turn:segment:0',
      turnId: turn.id,
      runId: run.id,
      index: 0,
      status: 'RUNNING',
      items: [
        {
          id: 'sent-image',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: {
            clientMessageId: request.clientMessageId,
            text: `${request.content}\n\n${serializeComposerTag('mar_attachments', {
              files: [{ name, mime: 'image/png', path }]
            })}`
          }
        }
      ]
    }
  ]);
  try {
    await emitMockSessionEvent(page, 'conversation', {
      sessionId: session.id,
      turn,
      segments: projected.conversation.segments
    });
    const thumbnail = region.getByRole('img', { name: '图片附件', exact: true });
    await expect(thumbnail).toHaveCount(1);
    await expect(thumbnail).toHaveCSS('filter', 'opacity(0)');
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    const frame = thumbnail.locator('..');
    await expect(frame).toHaveCSS('height', '120px');
    const height = await region.evaluate((el) => el.scrollHeight);
    thumbnailPending.resolve();
    await expect
      .poll(() => thumbnail.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBe(320);
    await expect(frame).toHaveCSS('height', '120px');
    await expect.poll(() => region.evaluate((el) => el.scrollHeight)).toBe(height);
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    await expect(thumbnail).toBeInViewport();
    await expect(thumbnail).toHaveCSS('filter', 'none');
    await expect(thumbnail).toHaveCSS('transition-duration', '0.36s');
  } finally {
    thumbnailPending.resolve();
  }
});
test('Ctrl-click attachment previews do not navigate Workspace directories or show spurious errors', async ({
  page
}) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  const path = 'mar-attachment://00000000-0000-4000-8000-000000000001/image.png';
  const invalidDirectoryRequests: string[] = [];
  let contentReads = 0;
  const context = page.context();
  await context.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'attachment:segment:0',
          turnId: 'attachment',
          index: 0,
          runId: null,
          status: 'SUCCEEDED',
          items: [
            {
              id: 'attachment-user',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: {
                text: serializeComposerTag('mar_attachments', {
                  files: [{ name: 'image.png', mime: 'image/png', path }]
                })
              }
            }
          ]
        }
      ])
    )
  );
  await context.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) => {
    const directory = new URL(route.request().url()).searchParams.get('path') ?? '.';
    if (!directory.startsWith('mar-attachment:')) return route.fallback();
    invalidDirectoryRequests.push(directory);
    return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File was not found.' } }, 404);
  });
  await context.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    if (new URL(route.request().url()).searchParams.get('path') !== path) return route.fallback();
    return json(route, {
      file: { path, encoding: 'base64', size: 68, content: '', truncated: true, nextOffset: 1 }
    });
  });
  await context.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) => {
    if (new URL(route.request().url()).searchParams.get('path') !== path) return route.fallback();
    contentReads += 1;
    return route.fulfill({
      contentType: 'image/png',
      headers: { 'cache-control': 'private, no-store', 'x-mar-image-resized': '0' },
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=',
        'base64'
      )
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  const card = page.locator('.conversation-file-attachment');
  await expect(card.locator('img')).toBeVisible();
  await expect(card).toHaveText('');
  await expect(card).not.toHaveAttribute('title');
  for (const modifier of ['Control', 'Meta'] as const) {
    const popupPromise = page.waitForEvent('popup');
    await card.click({ modifiers: [modifier] });
    const popup = await popupPromise;
    await expect(popup).toHaveURL(/standaloneFile=1/);
    expect(new URL(popup.url()).searchParams.get('path')).toBe(path);
    const preview = popup.getByRole('region', { name: `${path} 文件预览`, exact: true });
    await expect(preview).toBeVisible();
    await expect
      .poll(() => preview.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(1);
    await expect(popup.locator('.mar-message').filter({ hasText: /FILE_NOT_FOUND/ })).toHaveCount(
      0
    );
    await expect(page.locator('.file-preview-surface')).toHaveCount(0);
    await popup.close();
  }
  expect(contentReads).toBeGreaterThan(0);
  expect(invalidDirectoryRequests).toEqual([]);
});
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Unified user tags show references, preview attachments, and revalidate expired data ${locale}`, async ({
    page
  }, testInfo) => {
    const english = locale === 'en-US';
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const fileName = 'Reference_20261010_185346_com.microsoft.emmx_笔记 with spaces.txt';
    const path = `mar-attachment://00000000-0000-4000-8000-000000000001/${fileName}`;
    const attachmentContent = 'Retained attachment';
    const relay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (resourcePath) => {
      expect(resourcePath).toBe(path);
      return Buffer.from(attachmentContent);
    });
    const imageName = 'Screenshot_20261010_185346_com.microsoft.emmx_原图 with spaces.jpg';
    const skills = serializeComposerTag('mar_skills', {
      action: 'use',
      instruction: COMPOSER_SKILL_INSTRUCTION,
      skills: [
        {
          name: 'hidden-skill',
          source: 'WORKSPACE',
          path: '.agents/skills/hidden-skill/SKILL.md'
        }
      ]
    });
    const references = serializeComposerTag('mar_references', {
      references: [{ type: 'file', path: 'reference.ts', label: 'reference.ts' }]
    });
    const files = serializeComposerTag('mar_attachments', {
      files: [
        { name: fileName, mime: 'text/plain', path },
        {
          name: imageName,
          mime: 'image/jpeg',
          path: `mar-attachment://00000000-0000-4000-8000-000000000001/${imageName}`
        }
      ]
    });
    const items = [
      {
        id: 'goal-user',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: {
          text: [
            serializeComposerTag('mar_goal_start', { objective: '检查目标' }),
            skills,
            references,
            files
          ].join('\n')
        }
      },
      {
        id: 'skill-only-user',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: { text: skills }
      },
      {
        id: 'reference-only-user',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: { text: references }
      },
      {
        id: 'continue-user',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: { text: serializeComposerTag('mar_goal_continue', {}) }
      },
      { id: 'reply', kind: 'assistant_message', status: 'COMPLETED', payload: { text: '完成检查' } }
    ];
    await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
      fulfillMockSessionWatch(
        page,
        route,
        { id: 'session-1', workspaceId: 'workspace-1' },
        watchedConversation([
          {
            id: 'tags:segment:0',
            turnId: 'tags',
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            items
          }
        ])
      )
    );
    let expired = false;
    let imageExpired = false;
    let imageVanishesDuringLoad = false;
    let thumbnailUnavailable = false;
    let imageReads = 0;
    let imageValidation: Promise<void> | undefined;
    const imagePath = `mar-attachment://00000000-0000-4000-8000-000000000001/${imageName}`;
    let reads = 0;
    await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'UNAVAILABLE' } })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, async (route) => {
      if (new URL(route.request().url()).searchParams.get('path') === imagePath) {
        imageReads += 1;
        await imageValidation;
        if (imageExpired)
          return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404);
        return json(route, {
          file: {
            path: imagePath,
            encoding: 'base64',
            size: 68,
            content: '',
            truncated: true,
            nextOffset: 1
          }
        });
      }
      if (new URL(route.request().url()).searchParams.get('path') !== path) return route.fallback();
      reads += 1;
      if (expired)
        return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404);
      return json(route, {
        file: {
          path,
          encoding: 'utf-8',
          size: attachmentContent.length,
          content: attachmentContent,
          truncated: false,
          nextOffset: null
        }
      });
    });
    await page.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) => {
      if (new URL(route.request().url()).searchParams.get('path') !== imagePath)
        return route.fallback();
      if (thumbnailUnavailable)
        return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404);
      if (imageVanishesDuringLoad) {
        imageExpired = true;
        return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404);
      }
      return route.fulfill({
        contentType: 'image/svg+xml',
        headers: { 'cache-control': 'private, no-store', 'x-mar-image-resized': '0' },
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#59758d" /></svg>'
      });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: english ? 'Open console' : '进入控制台' }).click();
    await page.getByRole('button', { name: english ? 'Work' : '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.locator('.session-list .session-link').first().click();
    const userMessages = page.locator('.conversation-item.user_message');
    await expect(userMessages).toHaveCount(3);
    await expect(userMessages.first()).toContainText(english ? 'Goal started' : '目标开始');
    await expect(userMessages.nth(1).locator('.message-reference-tag')).toHaveText('reference.ts');
    await expect(userMessages.nth(1).locator('.conversation-message')).toHaveCount(0);
    await expect(userMessages.last()).toContainText(english ? 'Goal continued' : '目标继续');
    await expect(page.locator('.conversation-file-attachment')).toHaveCount(2);
    const imageFile = page.locator('.conversation-file-attachment').last();
    await expect(imageFile).toHaveText('');
    await expect(imageFile).not.toHaveAttribute('title');
    await expect(imageFile.locator('.conversation-file-name')).toHaveCount(0);
    await expect(imageFile.locator('img')).toHaveAttribute(
      'alt',
      english ? 'Image attachment' : '图片附件'
    );
    await expect
      .poll(() =>
        imageFile.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)
      )
      .toBe(320);
    await page.setViewportSize({ width: 390, height: 844 });
    const thumbnail = await imageFile.locator('img').boundingBox();
    expect(thumbnail).not.toBeNull();
    expect(thumbnail!.width).toBeLessThanOrEqual(160);
    expect(thumbnail!.height).toBeLessThanOrEqual(120);
    expect(thumbnail!.width / thumbnail!.height).toBeCloseTo(320 / 180, 1);
    const filename = page
      .locator('.conversation-file-attachment')
      .first()
      .locator('.conversation-file-name');
    await expect(filename).toHaveCSS('white-space', 'nowrap');
    await expect(filename).toHaveCSS('text-overflow', 'ellipsis');
    await expect(filename).toHaveCSS('overflow', 'hidden');
    const layout = await filename.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const button = element.closest('button')!;
      return {
        lines: new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size,
        clipped: element.scrollWidth > element.clientWidth,
        buttonWidth: button.getBoundingClientRect().width,
        buttonHeight: button.getBoundingClientRect().height,
        containerWidth: button.parentElement!.getBoundingClientRect().width,
        iconWidth: button.querySelector('.file-type-icon')?.getBoundingClientRect().width
      };
    });
    expect(layout.lines).toBe(1);
    expect(layout.clipped).toBe(true);
    expect(layout.buttonWidth).toBeLessThanOrEqual(layout.containerWidth + 1);
    expect(layout.buttonHeight).toBeLessThan(48);
    expect(layout.iconWidth).toBeGreaterThanOrEqual(14);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await expect(page.locator('.conversation-user-image-attachments')).toHaveCount(0);
    await expect(page.locator('.conversation-timeline')).not.toContainText('hidden-skill');
    await expect(page.locator('.conversation-timeline')).not.toContainText('mar_references');
    for (const dark of [false, true]) {
      await page.evaluate((enabled) => {
        document.documentElement.classList.toggle('dark', enabled);
        if (enabled) document.documentElement.dataset.theme = 'dark';
        else delete document.documentElement.dataset.theme;
      }, dark);
      const card = userMessages.first();
      const colors = await card.evaluate((element) => {
        const style = getComputedStyle(element);
        const sample = document.createElement('canvas').getContext('2d')!;
        const rgb = (color: string) => {
          sample.clearRect(0, 0, 1, 1);
          sample.fillStyle = color;
          sample.fillRect(0, 0, 1, 1);
          return Array.from(sample.getImageData(0, 0, 1, 1).data).slice(0, 3);
        };
        const distance = (left: number[], right: number[]) =>
          Math.hypot(...left.map((value, index) => value - right[index]!));
        const border = rgb(style.borderTopColor);
        const neutral = rgb(style.getPropertyValue('--mar-conversation-border'));
        return {
          border,
          neutral,
          surfaceDistance: distance(
            rgb(style.backgroundColor),
            rgb(style.getPropertyValue('--mar-conversation-surface'))
          ),
          titleColor: rgb(getComputedStyle(element.querySelector('strong')!).color),
          secondaryColor: rgb(style.getPropertyValue('--mar-text-secondary').trim())
        };
      });
      expect(colors.border).toEqual(colors.neutral);
      expect(colors.surfaceDistance).toBeLessThan(30);
      expect(colors.titleColor).toEqual(colors.secondaryColor);
      await page.screenshot({
        path: testInfo.outputPath(`attachment-${dark ? 'dark' : 'light'}.png`)
      });
    }
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark');
      delete document.documentElement.dataset.theme;
    });
    thumbnailUnavailable = true;
    await imageFile.locator('img').evaluate((image: HTMLImageElement) => {
      image.src += '&thumbnailFailure=1';
    });
    await expect(imageFile.locator('.conversation-image-fallback')).toBeVisible();
    await expect(imageFile).toHaveText('');
    await expect(imageFile).not.toHaveAttribute('title');
    await expect(page.locator('.mar-message')).toHaveCount(0);
    expect(imageReads).toBe(0);
    thumbnailUnavailable = false;
    let validateImage!: () => void;
    imageValidation = new Promise<void>((resolve) => (validateImage = resolve));
    await imageFile.click();
    const dialog = page.locator('dialog[open] .file-preview-surface');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.file-preview-loading')).toBeVisible();
    await expect(dialog.locator('img')).toHaveCount(0);
    validateImage();
    await expect(dialog.locator('img')).toHaveAttribute('alt', imageName);
    await expect
      .poll(() => dialog.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);
    expect(imageReads).toBe(1);
    await dialog.locator('.mar-ui-dialog__close').click();
    await expect(dialog).not.toBeVisible();
    imageExpired = true;
    await imageFile.click();
    const expiredCopy = english ? 'File has expired' : '文件已过期';
    await expect(dialog.getByText(expiredCopy, { exact: true })).toBeVisible();
    await expect(dialog.locator('img')).toHaveCount(0);
    await dialog.locator('.mar-ui-dialog__close').click();
    await expect(dialog).not.toBeVisible();
    expect(imageReads).toBe(2);
    imageExpired = false;
    imageVanishesDuringLoad = true;
    await imageFile.click();
    await expect.poll(() => imageReads).toBe(4);
    await expect(dialog.getByText(expiredCopy, { exact: true })).toBeVisible();
    await expect(dialog.locator('img')).toHaveCount(0);
    await dialog.locator('.mar-ui-dialog__close').click();
    await expect(dialog).not.toBeVisible();
    await emitMockSessionEvent(page, 'queue', {
      sessionId: 'session-1',
      queue: {
        version: 1,
        paused: false,
        items: [
          {
            queueItemId: 'queued-text-files',
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            runner: 'codex',
            clientMessageId: 'queue-files-message',
            content: `Queued body\n${files}`,
            createdAt: 1
          },
          {
            queueItemId: 'queued-files-only',
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            runner: 'codex',
            clientMessageId: 'queue-only-message',
            content: files,
            createdAt: 2
          }
        ]
      }
    });
    const queue = page.locator('.composer-queue');
    await expect(queue.locator('.queue-item')).toHaveCount(2);
    await expect(queue).toContainText('Queued body');
    await expect(queue.locator('.conversation-file-attachment')).toHaveCount(0);
    await expect(queue.locator('.queue-summary')).toHaveCount(2);
    await expect(queue.locator('.queue-summary').last().locator('.queue-count')).toHaveText([
      '1',
      '1'
    ]);
    await expect(queue).not.toContainText(imageName);
    await expect(queue).not.toContainText('mar_attachments');
    const file = page.getByRole('button', {
      name: english ? `Preview file: ${fileName}` : `预览文件：${fileName}`
    });
    await file.click();
    await expect(page.locator('.cm-content').filter({ hasText: attachmentContent })).toBeVisible();
    expect(relay().descriptors).toHaveLength(1);
    const before = reads;
    expired = true;
    // Keep the preview tab mounted to exercise the cached-tab revalidation boundary.
    await file.dispatchEvent('click');
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(
      page.locator('.file-preview-surface').getByText(expiredCopy, { exact: true })
    ).toBeVisible();
    await expect(page.locator('.cm-content').filter({ hasText: attachmentContent })).toHaveCount(0);
    expect(relay().descriptors).toHaveLength(1);
    await expect(page.locator('.mar-message').filter({ hasText: expiredCopy })).toHaveCount(0);
    await expect(page.locator('.conversation-file-attachment')).toHaveCount(2);
  });
}
for (const language of ['zh-CN', 'en-US'] as const) {
  test(`ChatGPT quota errors show the usage settings URL as plain text and preserve diagnostics ${language}`, async ({
    page
  }) => {
    await page.addInitScript((locale) => localStorage.setItem('mar.locale.v2', locale), language);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const codes = ['subscription_sharing_usage_limit_exceeded', 'rate_limit_error'];
    await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
      fulfillMockSessionWatch(
        page,
        route,
        { id: 'session-1', workspaceId: 'workspace-1' },
        watchedConversation([
          {
            id: 'usage-errors:segment:0',
            turnId: 'usage-errors',
            index: 0,
            runId: 'run-usage-errors',
            status: 'FAILED',
            items: codes.map((code, index) => ({
              id: `usage-error-${index}`,
              kind: 'error',
              status: 'FAILED',
              payload: { code, httpStatus: 429, message: 'Original upstream diagnostic.' }
            }))
          }
        ])
      )
    );
    const english = language === 'en-US';
    await page.goto('/console');
    await page.getByRole('button', { name: english ? 'Open console' : '进入控制台' }).click();
    await page.getByRole('button', { name: english ? 'Work' : '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.locator('.session-list .session-link').first().click();
    const cards = page.locator('.conversation-error-card');
    await expect(cards).toHaveCount(2);
    const limited = cards.first();
    await expect(limited).toContainText(
      english
        ? 'Your ChatGPT plan or this app has reached a usage limit.'
        : 'ChatGPT 套餐或本应用的用量已达限制。'
    );
    await expect(limited).toContainText(codes[0]!);
    await expect(limited).toContainText('HTTP 429');
    await expect(limited).toContainText('Original upstream diagnostic.');
    await expect(limited.locator('.conversation-error-message')).toContainText(
      english
        ? 'Open https://chatgpt.com/settings/usage'
        : '请打开 https://chatgpt.com/settings/usage'
    );
    await expect(cards.locator('a, button')).toHaveCount(0);
    await expect(cards.last()).not.toContainText('https://chatgpt.com/settings/usage');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(limited.locator('.conversation-error-message')).toBeVisible();
  });
}
test('History loading failures keep multiline errors readable with diagnostics', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    json(
      route,
      {
        error: {
          code: 'NODE_OFFLINE',
          message: 'The Node is offline. Confirm that the Node service is running.',
          requestId: 'req-multiline-message'
        }
      },
      503
    )
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();

  // History errors belong to the retry control rather than a transient notification.
  const retry = page.getByRole('button', { name: '节点离线，点击重试', exact: true });
  await expect(retry).toHaveAttribute(
    'aria-description',
    /NODE_OFFLINE[\s\S]*req-multiline-message/
  );
  await retry.hover();
  const content = page.getByRole('tooltip').filter({ hasText: 'req-multiline-message' });
  await expect(content).toContainText('NODE_OFFLINE');
  await expect(content).toContainText('req-multiline-message');
  const layout = await content.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      lineHeightRatio: Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize),
      lineCount: element.clientHeight / Number.parseFloat(style.lineHeight),
      whiteSpace: style.whiteSpace
    };
  });
  expect(layout.whiteSpace).toBe('pre-line');
  expect(layout.lineHeightRatio).toBeCloseTo(1.5);
  expect(layout.lineCount).toBeGreaterThanOrEqual(3);
});
test('Approval cards emphasize pending states and use neutral terminal states in both themes', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const states = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'approval-visual:segment:0',
          turnId: 'approval-visual',
          index: 0,
          runId: 'run-approval-visual',
          status: 'RUNNING',
          items: states.map((status) => ({
            id: `approval-${status}`,
            kind: 'approval_request',
            status: status === 'PENDING' ? 'PENDING' : 'COMPLETED',
            payload: {
              approvalId: `approval-${status}`,
              approvalStatus: status,
              approval: {
                toolName: 'Bash',
                reason: 'Confirm the captured target.',
                input: { command: 'pwd', cwd: '/fixture' }
              },
              expiresAt: 0
            }
          }))
        }
      ])
    )
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  const cards = page.locator('.conversation-item.approval_request');
  await expect(cards).toHaveCount(states.length);
  await expect(cards.first()).toContainText('Confirm the captured target.');
  await expect(cards.first()).toContainText('/fixture');
  const warningColors = new Set<string>();
  const neutralColors = new Set<string>();
  for (const dark of [false, true]) {
    await page.evaluate((enabled) => {
      document.documentElement.classList.toggle('dark', enabled);
      if (enabled) document.documentElement.dataset.theme = 'dark';
      else delete document.documentElement.dataset.theme;
    }, dark);
    const warning = await themeColor(page, '--mar-color-warning-accent');
    const neutral = await themeColor(page, '--mar-conversation-process-border');
    warningColors.add(warning);
    neutralColors.add(neutral);
    expect(warning).not.toBe(neutral);
    await expect(cards.first()).toHaveCSS('border-left-color', warning);
    await expect(cards.first()).toHaveCSS('border-top-color', neutral);
    await expect(cards.first().locator('.approval-title')).toHaveCSS(
      'color',
      await themeColor(page, '--mar-text-primary')
    );
    for (let index = 1; index < states.length; index += 1) {
      await expect(cards.nth(index)).toHaveCSS('border-left-color', neutral);
      await expect(cards.nth(index).locator('.approval-actions')).toHaveCount(0);
      await expect(cards.nth(index).getByRole('button')).toHaveCount(0);
    }
  }
  expect(warningColors.size).toBe(2);
  expect(neutralColors.size).toBe(2);
  let submitted: unknown;
  await page.route(
    '**/api/agent-runs/run-approval-visual/approvals/approval-PENDING/decision',
    async (route) => {
      submitted = route.request().postDataJSON();
      await json(route, {});
    }
  );
  const response = page.waitForResponse((entry) =>
    entry.url().endsWith('/approval-PENDING/decision')
  );
  await cards.first().getByRole('button', { name: '允许', exact: true }).click();
  await response;
  expect(submitted).toEqual({ nodeId: 'node-1', decision: 'APPROVED' });
});
for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? 'Touch disclosures' : 'Pointer disclosures', () => {
    test.use({ hasTouch });
    test('Conversation cards preserve text hierarchy, monospace process cards, and mobile actions across themes', async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
        fulfillMockSessionWatch(
          page,
          route,
          { id: 'session-1', workspaceId: 'workspace-1' },
          watchedConversation([
            {
              id: 'visual:segment:0',
              turnId: 'visual',
              index: 0,
              runId: null,
              status: 'SUCCEEDED',
              items: [
                {
                  id: 'visual-user',
                  kind: 'user_message',
                  status: 'COMPLETED',
                  startedAt: Date.parse('2026-12-11T06:30:00Z'),
                  payload: { text: '检查会话卡片 / Review conversation cards' }
                },
                {
                  id: 'visual-reasoning',
                  kind: 'reasoning',
                  processGroup: { id: 'visual-process', isStart: true },
                  status: 'COMPLETED',
                  payload: {
                    representation: 'summary',
                    sections: [{ index: 0, text: '检查正文、过程和操作层级。' }]
                  }
                },
                {
                  id: 'visual-command',
                  processGroup: { id: 'visual-process' },
                  kind: 'command_execution',
                  status: 'COMPLETED',
                  payload: { command: 'git status', exitCode: 0 }
                },
                {
                  id: 'visual-tool',
                  processGroup: { id: 'visual-process' },
                  kind: 'tool_call',
                  status: 'COMPLETED',
                  payload: { toolName: 'read', input: { path: 'src/main.ts' } }
                },
                {
                  id: 'visual-file-change',
                  processGroup: { id: 'visual-process' },
                  kind: 'file_change',
                  status: 'COMPLETED',
                  payload: {
                    changes: [
                      {
                        path: 'my-agent-roam/packages/web-core/src/view/workspace/WorkspaceFileTree.vue',
                        change: 'MODIFIED',
                        additions: 6,
                        deletions: 1
                      }
                    ]
                  }
                },
                {
                  id: 'visual-answer',
                  kind: 'assistant_message',
                  status: 'COMPLETED',
                  payload: {
                    text: '## 检查结果 / Review results\n\n已完成 `theme tokens` 检查。正文优先，过程保持紧凑。\n\n- 浅色与深色使用一致布局\n- Links remain interactive: [Documentation](https://example.com)\n\n```ts\nconst theme = "daylight";\n```'
                  }
                }
              ]
            }
          ])
        )
      );
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      await page.getByRole('button', { name: '工作', exact: true }).click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
      await page.locator('.session-list .session-link').first().click();
      await expect(page.locator('.conversation-item.user_message time')).toHaveAttribute(
        'datetime',
        '2026-12-11T06:30:00.000Z'
      );
      await expect(page.locator('.conversation-process.is-group .process-content')).toHaveCount(0);
      await page.locator('.conversation-process.is-group .process-heading').first().click();
      const reasoning = page.locator('.conversation-item.reasoning-group details');
      await expect(reasoning).not.toHaveAttribute('open', '');
      await expect(reasoning.locator('summary > strong')).toHaveText('思考');
      await reasoning.locator('summary').click();
      await expect(reasoning).toHaveAttribute('open', '');
      await expect(reasoning.locator('p')).toContainText('检查正文、过程和操作层级。');
      await reasoning.locator('summary').click();
      await expect(reasoning).not.toHaveAttribute('open', '');
      const process = page.locator('.conversation-process.is-group').first();
      const verifyProcessSpacing = async (mobile: boolean) => {
        await expect(page.locator('.conversation-item.user_message').first()).toHaveCSS(
          'padding-top',
          '12px'
        );
        await expect(page.locator('.conversation-item.user_message').first()).toHaveCSS(
          'padding-left',
          '14px'
        );
        await expect(process.locator('.process-content')).toHaveCSS('gap', '4px');
        await expect(process.locator('.process-content')).toHaveCSS(
          'padding-left',
          mobile ? '4px' : '8px'
        );
        await expect(process.locator('.process-heading')).toHaveCSS('padding-top', '4px');
        await expect(process.locator('.process-heading-row')).toHaveCSS(
          'padding-left',
          mobile ? '8px' : '12px'
        );
        const row = reasoning.locator('summary');
        await expect(row).toHaveCSS('padding-top', '4px');
        await expect(row).toHaveCSS('padding-bottom', '4px');
        await expect(row).toHaveCSS('padding-left', mobile ? '8px' : '12px');
        await expect(row).toHaveCSS('min-height', '0px');
        await process.locator('.process-heading').click();
        await expect(process.locator('.process-heading')).toHaveAttribute('aria-expanded', 'false');
        await expect
          .poll(() =>
            process
              .locator('.process-body')
              .evaluate((element) => element.getBoundingClientRect().height)
          )
          .toBe(0);
        await expect(process.locator('.process-content')).toHaveCount(0);
        await process.locator('.process-heading').click();
        await expect(process.locator('.process-heading')).toHaveAttribute('aria-expanded', 'true');
      };
      await verifyProcessSpacing(false);
      await verifyConversationThemes(page, testInfo, 'workspace-desktop');
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyProcessSpacing(true);
      await verifyConversationThemes(page, testInfo, 'workspace-mobile');
      await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'en-US'));
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
      await page.locator('.conversation-process.is-group .process-heading').first().click();
      await expect(page.locator('.conversation-item.reasoning-group summary')).toContainText(
        'Reasoning'
      );
      await expect(page.locator('.conversation-item.reasoning-group details')).not.toHaveAttribute(
        'open',
        ''
      );
      await verifyConversationThemes(page, testInfo, 'workspace-mobile-en');
    });
  });
}
