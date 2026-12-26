import { readFile } from 'node:fs/promises';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test, type Page } from '@playwright/test';
import type { ServerNotification } from '../../packages/protocol/src/index.js';
import {
  onePagePdf,
  onePixelPreview,
  recordWebm,
  silentWave
} from './support/file-preview-media.js';
import { json, mockConsoleApi, write } from './support/web-console-api.js';
// Git history, binary previews, uploads, notifications, and the resource tree

async function openNotifications(page: Page) {
  const trigger = page.getByRole('button', { name: '会话与通知', exact: true });
  await trigger.click();
  const activity = page.locator('.workbench-activity-panel:visible');
  const notificationsTab = activity.getByRole('tab', { name: '通知', exact: true });
  await notificationsTab.click();
  await expect(notificationsTab).toHaveAttribute('aria-selected', 'true');
  return activity.locator('.workbench-notification-content');
}
test('Supported binary files render in bounded preview windows and unknown types offer download only', async ({
  page
}) => {
  const fixtures = new Map([
    ['photo.png', onePixelPreview.body],
    ['manual.pdf', onePagePdf()],
    ['broken.pdf', Buffer.from('invalid')],
    ['letter.docx', await readFile(new URL('./support/fixtures/preview.docx', import.meta.url))],
    ['sheet.xlsx', await readFile(new URL('./support/fixtures/preview.xlsx', import.meta.url))],
    [
      'image.xlsx',
      await readFile(new URL('./support/fixtures/preview-image.xlsx', import.meta.url))
    ],
    ['broken.xlsx', Buffer.from('invalid')],
    ['truncated.xlsx', Buffer.from('504b0304', 'hex')],
    ['deck.pptx', await readFile(new URL('./support/fixtures/preview.pptx', import.meta.url))],
    [
      'chart.pptx',
      await readFile(new URL('./support/fixtures/preview-chart.pptx', import.meta.url))
    ],
    ['legacy.ppt', Buffer.from('d0cf11e0a1b11ae1', 'hex')],
    ['archive.bin', Buffer.alloc(8192)]
  ]);
  const externalRequests: string[] = [];
  await page.route('https://office-preview.example.invalid/**', (route) => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  const officeHttpReads: string[] = [];
  await page.route(/\/files\/content\?.*\bpath=[^&]*\.(docx|xlsx|pptx)(?:&|$)/, (route) => {
    officeHttpReads.push(route.request().url());
    return route.abort();
  });
  // The virtual grid paints cells on canvas; observe its actual text draw calls.
  await page.addInitScript(() => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth?) {
      const root = this.canvas.getRootNode();
      if (root instanceof ShadowRoot && root.host.classList.contains('file-spreadsheet-renderer')) {
        this.canvas.dataset.previewCellText = `${this.canvas.dataset.previewCellText ?? ''}|${text}`;
      }
      return original.call(this, text, x, y, maxWidth);
    };
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [...fixtures].map(([name, bytes]) => ({
          path: name,
          name,
          kind: 'FILE',
          size: bytes.byteLength,
          modifiedAt: 1
        })),
        nextCursor: null,
        truncated: false
      }
    })
  );
  const relay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    const bytes = fixtures.get(path);
    if (bytes === undefined) throw new Error(`Unexpected binary preview fixture: ${path}`);
    return bytes;
  });

  const photoRequests: URLSearchParams[] = [];
  await page.route(
    /\/api\/workspaces\/workspace-1\/files\/content\?.*\bpath=photo\.png(?:&|$)/,
    (route) => {
      photoRequests.push(new URL(route.request().url()).searchParams);
      return route.fulfill(onePixelPreview);
    }
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.getByRole('treeitem', { name: 'archive.bin' }).click();
  const archivePreview = page.getByRole('dialog', { name: 'archive.bin 文件预览' });
  await expect(archivePreview).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'photo.png' }).click();
  const photoPreview = page.getByRole('dialog', { name: 'photo.png 文件预览' });
  const photo = photoPreview.locator('img.file-binary-preview');
  await expect(photo).toBeVisible();
  await expect(photo).toHaveJSProperty('naturalWidth', 1);
  expect(photoRequests.map((params) => Object.fromEntries(params))).toEqual([
    { nodeId: 'node-1', path: 'photo.png', maxWidth: '2560', maxHeight: '2560' }
  ]);
  expect(relay().descriptors.filter(({ resource }) => resource.path === 'photo.png')).toEqual([]);
  expect(
    relay()
      .descriptors.filter(({ resource }) => resource.path === 'archive.bin')
      .map(({ range }) => range)
  ).toEqual([{ offset: 0, length: 4096 }]);
  await expect(photoPreview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(photoPreview).toBeHidden();
  await page.getByRole('treeitem', { name: 'archive.bin' }).click();
  await expect(archivePreview.getByRole('status')).toHaveText('此文件类型不支持预览');
  await expect(archivePreview.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'manual.pdf' }).click();
  const pdfPreview = page.getByRole('dialog', { name: 'manual.pdf 文件预览' });
  await expect(pdfPreview).toBeVisible();
  const originalViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.setViewportSize({ width: 980, height: 720 });
  const pdfCanvas = pdfPreview.locator('canvas.pdf-file-preview-page');
  await expect(pdfCanvas).toBeVisible();
  await expect(pdfPreview.getByText('无法预览此文件')).toHaveCount(0);
  await expect(pdfPreview.getByText('正在加载中…')).toHaveCount(0);
  await expect
    .poll(() =>
      pdfCanvas.evaluate(
        (canvas) =>
          (canvas as HTMLCanvasElement).width > 300 && (canvas as HTMLCanvasElement).height > 150
      )
    )
    .toBe(true);
  await expect(pdfPreview.locator('iframe')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.setViewportSize(originalViewport);
  await page.getByRole('treeitem', { name: 'broken.pdf' }).click();
  const brokenPreview = page.getByRole('dialog', { name: 'broken.pdf 文件预览' });
  await expect(brokenPreview.getByText('无法预览此文件', { exact: true })).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'letter.docx' }).click();
  const word = page.frameLocator('.file-document-renderer');
  await expect(word.getByText('MAR Word preview fixture')).toBeVisible();
  await expect(word.getByText('Read on without pagination')).toBeInViewport();
  await expect(word.locator('section.docx')).toHaveCount(1);
  await expect(word.getByText('Imported HTML must not render')).toHaveCount(0);
  await expect(word.locator('a[href]')).toHaveCount(0);
  await word.getByText('External reference').click();
  expect(externalRequests).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.file-document-renderer')).toHaveCount(0);
  for (const filename of ['broken.xlsx', 'truncated.xlsx']) {
    await page.getByRole('treeitem', { name: filename }).click();
    const badWorkbook = page.getByRole('dialog', { name: `${filename} 文件预览` });
    await expect(badWorkbook.getByText('无法预览此文件', { exact: true })).toBeVisible();
    await expect(badWorkbook.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
    await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  }
  await page.getByRole('treeitem', { name: 'image.xlsx' }).click();
  const workbookWithImage = page.getByRole('dialog', { name: 'image.xlsx 文件预览' });
  const lightbox = workbookWithImage.locator('.excel-image-lightbox');
  const focusedGrid = workbookWithImage.locator('.e-virt-table-container:focus-within');
  // Images are painted above the grid with pointer-events disabled; the grid
  // handles real double clicks at the image's location.
  const openImage = () =>
    workbookWithImage.locator('.excel-image').first().dblclick({ force: true });
  await openImage();
  await expect(lightbox).toBeVisible();
  const closeImage = lightbox.getByRole('button');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  await expect(workbookWithImage).toBeVisible();
  await expect(focusedGrid).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(workbookWithImage).toBeHidden();

  await page.getByRole('treeitem', { name: 'image.xlsx' }).click();
  const desktopState = await page.evaluate(() => history.state);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => history.state)).not.toEqual(desktopState);
  const workbookState = await page.evaluate(() => history.state);
  await openImage();
  await expect(lightbox).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state)).not.toEqual(workbookState);
  await page.evaluate(() => history.back());
  await expect(lightbox).toBeHidden();
  await expect(workbookWithImage).toBeVisible();
  await expect(focusedGrid).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(workbookState);
  await page.evaluate(() => history.back());
  await expect(workbookWithImage).toBeHidden();
  await page.setViewportSize(originalViewport);

  await page.getByRole('treeitem', { name: 'sheet.xlsx' }).click();
  const spreadsheetPreview = page.getByRole('dialog', { name: 'sheet.xlsx 文件预览' });
  await expect(spreadsheetPreview.locator('.excel-wrapper')).toHaveAttribute(
    'data-spreadsheet-theme',
    'light'
  );
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="MAR Excel fixture"]')
  ).toBeVisible();
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="|42|"]').first()
  ).toBeVisible();
  await spreadsheetPreview.getByRole('button', { name: 'Second Sheet' }).click();
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="Second sheet fixture"]')
  ).toBeVisible();
  const [contentHeight, officeHeight, excelHeight] = await Promise.all([
    spreadsheetPreview
      .locator('.mar-file-preview-content')
      .evaluate((element) => element.getBoundingClientRect().height),
    spreadsheetPreview
      .locator('.file-office-preview')
      .evaluate((element) => element.getBoundingClientRect().height),
    spreadsheetPreview
      .locator('.excel-wrapper')
      .evaluate((element) => element.getBoundingClientRect().height)
  ]);
  const spreadsheetLayout = { contentHeight, officeHeight, excelHeight };
  expect(spreadsheetLayout.officeHeight).toBeGreaterThan(spreadsheetLayout.contentHeight - 40);
  expect(spreadsheetLayout.excelHeight).toBeGreaterThan(spreadsheetLayout.officeHeight - 4);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.setViewportSize({ width: 1600, height: 600 });
  await page.getByRole('treeitem', { name: 'deck.pptx' }).click();
  const presentationPreview = page.getByRole('dialog', { name: 'deck.pptx 文件预览' });
  await expect(presentationPreview.getByText('MAR preview fixture', { exact: true })).toBeVisible();
  const presentationLayout = await presentationPreview
    .locator('.file-presentation-renderer')
    .evaluate((element) => {
      const renderer = element.getBoundingClientRect();
      const office = element.parentElement!.getBoundingClientRect();
      return {
        rendererWidth: renderer.width,
        rendererHeight: renderer.height,
        officeWidth: office.width,
        officeHeight: office.height
      };
    });
  expect(presentationLayout.rendererHeight).toBeGreaterThan(presentationLayout.officeHeight - 4);
  expect(presentationLayout.rendererWidth).toBeLessThanOrEqual(
    (presentationLayout.officeHeight * 16) / 9 + 2
  );
  expect(presentationLayout.rendererWidth).toBeLessThan(presentationLayout.officeWidth - 100);
  await presentationPreview.locator('.file-presentation-renderer').hover();
  await page.mouse.wheel(0, 10_000);
  await expect(presentationPreview.getByText('MAR slide 8', { exact: true })).toBeInViewport();
  await page.mouse.wheel(0, -10_000);
  await expect(
    presentationPreview.getByText('MAR preview fixture', { exact: true })
  ).toBeInViewport();
  await expect(presentationPreview.locator('.bb-bar')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'chart.pptx' }).click();
  const chartPreview = page.getByRole('dialog', { name: 'chart.pptx 文件预览' });
  await expect(chartPreview.getByText('Revenue by region', { exact: true })).toBeVisible();
  // Both data bars must be rendered, not just the chart frame and axes.
  await expect(chartPreview.locator('.bb-bar')).toHaveCount(2);
  // Preview does not create an HTML tooltip from document-provided labels.
  await chartPreview.locator('.bb-bar').first().hover({ force: true });
  await expect(chartPreview.locator('.bb-tooltip')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'legacy.ppt' }).click();
  const legacyPreview = page.getByRole('dialog', { name: 'legacy.ppt 文件预览' });
  await expect(legacyPreview.getByRole('status')).toHaveText('此文件类型不支持预览');
  await expect(legacyPreview.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
  for (const path of ['letter.docx', 'sheet.xlsx', 'image.xlsx', 'deck.pptx', 'chart.pptx']) {
    expect(relay().descriptors.some(({ resource }) => resource.path === path)).toBe(true);
  }
  expect(officeHttpReads).toEqual([]);
});
test('Audio and video previews use HTTP Range and support playback and audio seeking', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const audio = silentWave();
  const files = new Map<string, Buffer>([['sound.wav', audio]]);
  const ranges: { path: string; range: string | undefined }[] = [];
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [...files].map(([path, bytes]) => ({
          path,
          name: path,
          kind: 'FILE',
          size: bytes.length,
          modifiedAt: 1
        })),
        nextCursor: null,
        truncated: false
      }
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const bytes = files.get(path)!;
    const range = route.request().headers()['range'];
    ranges.push({ path, range });
    const match = /^bytes=(\d+)-(\d*)$/u.exec(range ?? '');
    const start = match === null ? 0 : Number(match[1]);
    const requestedEnd = match?.[2]
      ? Math.min(Number(match[2]), bytes.length - 1)
      : bytes.length - 1;
    const end = path.endsWith('.wav')
      ? Math.min(requestedEnd, start + 512 * 1024 - 1)
      : requestedEnd;
    return route.fulfill({
      status: match === null ? 200 : 206,
      contentType: path.endsWith('.wav') ? 'audio/wav' : 'video/webm',
      headers: {
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        ...(match === null ? {} : { 'content-range': `bytes ${start}-${end}/${bytes.length}` })
      },
      body: bytes.subarray(start, end + 1)
    });
  });
  await page.goto('/console');
  files.set('clip.webm', await recordWebm(page));
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  for (const [path, tag] of [
    ['sound.wav', 'audio'],
    ['clip.webm', 'video']
  ] as const) {
    await page.getByRole('treeitem', { name: path }).click();
    const preview = page.getByRole('dialog', { name: `${path} 文件预览` });
    const player = preview.locator(tag);
    await expect(player).toBeVisible();
    await expect(player).toHaveAttribute('src', /\/files\/content\?/u);
    await expect
      .poll(() => player.evaluate((element: HTMLMediaElement) => element.readyState))
      .toBeGreaterThanOrEqual(2);
    expect(
      ranges.some((request) => request.path === path && request.range?.startsWith('bytes='))
    ).toBe(true);
    await player.evaluate(async (element: HTMLMediaElement) => {
      element.muted = true;
      await element.play();
    });
    await expect
      .poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime))
      .toBeGreaterThan(0);
    await player.evaluate((element: HTMLMediaElement) => element.pause());
    if (tag === 'audio') {
      const requestsBeforeSeek = ranges.length;
      await player.evaluate((element: HTMLMediaElement) => {
        element.currentTime = 120;
      });
      await expect
        .poll(() =>
          ranges
            .slice(requestsBeforeSeek)
            .some(
              (request) =>
                request.path === path &&
                Number(/^bytes=(\d+)-/u.exec(request.range ?? '')?.[1]) > 100 * 88200
            )
        )
        .toBe(true);
      await expect
        .poll(() => player.evaluate((element: HTMLMediaElement) => element.seeking))
        .toBe(false);
      expect(await player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeCloseTo(
        120
      );
    }
    expect(await player.evaluate((element: HTMLMediaElement) => element.error)).toBeNull();
    await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  }
});
test('Reload marks uploads interrupted in notifications, permits resume or deletion, and collapses completed entries', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.addInitScript(() => {
    const now = Date.now();
    window.localStorage.setItem(
      'mar.workbench.notifications.v1.admin',
      JSON.stringify([
        {
          id: 'run:node-1:previous',
          kind: 'run',
          title: '历史通知',
          message: '不应出现在新通知预览中。',
          createdAt: now - 1_000,
          updatedAt: now - 1_000,
          expiresAt: now + 60_000,
          read: true
        }
      ])
    );
    window.sessionStorage.setItem(
      'mar.account.v1.1.mar.workspace-upload-tasks',
      JSON.stringify([
        {
          id: 'resume-task',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          directory: 'src',
          name: 'paused.txt',
          size: 2,
          overwrite: false,
          uploadId: 'upload-resume',
          receivedBytes: 1,
          status: 'UPLOADING'
        },
        {
          id: 'delete-task',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          directory: '',
          name: 'remove.txt',
          size: 1,
          overwrite: false,
          uploadId: 'upload-delete',
          receivedBytes: 0,
          status: 'UPLOADING'
        }
      ])
    );
  });
  await page.route('**/api/workspaces/workspace-1/uploads/upload-resume?nodeId=node-1', (route) =>
    json(route, {
      upload: { uploadId: 'upload-resume', path: 'src/paused.txt', receivedBytes: 1, size: 2 }
    })
  );
  await mockWorkspaceUploadRelay(page, {
    offset: () => 1,
    received: (upload, body) => {
      expect(upload.uploadId).toBe('upload-resume');
      expect(body).toEqual(Buffer.from('b'));
    }
  });
  await page.route('**/api/workspaces/workspace-1/uploads/upload-resume/complete', (route) =>
    json(route, { upload: { receivedBytes: 2 } })
  );
  await page.route('**/api/workspaces/workspace-1/uploads/upload-delete/cancel', (route) =>
    write(route, writes, { cancelled: true })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.workbench-activity-center')).not.toHaveClass(/mobile-mode/);
  const transfer = await openNotifications(page);
  const interruptedUploads = transfer.locator('.workbench-notification-upload');
  await expect(interruptedUploads).toHaveCount(2);
  await expect(interruptedUploads).toContainText(['已中断', '已中断']);
  await expect(transfer.getByRole('button', { name: '恢复', exact: true })).toHaveCount(2);
  await page.getByRole('heading', { name: '选择一个工作区' }).click();
  await expect(transfer).toBeHidden();
  await openNotifications(page);
  await transfer.getByRole('button', { name: '删除 remove.txt' }).click();
  await expect(transfer.getByText('remove.txt', { exact: true })).toHaveCount(0);

  const chooser = page.waitForEvent('filechooser');
  await transfer.getByRole('button', { name: '恢复', exact: true }).click();
  await (
    await chooser
  ).setFiles({ name: 'paused.txt', mimeType: 'text/plain', buffer: Buffer.from('ab') });
  await expect(transfer.getByText('文件上传完成', { exact: true })).toBeVisible();
  await expect(transfer.locator('.workbench-notification-list > li')).toHaveCount(1);
  await expect(transfer.getByText('历史通知', { exact: true })).toHaveCount(0);
  await expect(transfer.locator('time')).toHaveCount(1);
  await expect(transfer.locator('.workbench-notification-list > li')).not.toHaveClass(/unread/);
  await expect(transfer.getByRole('button', { name: '全部标记已读' })).toHaveCount(0);
  const completedDelete = transfer.getByRole('button', {
    name: '删除通知 文件上传完成',
    exact: true
  });
  await expect(completedDelete).toBeVisible();
  await expect(completedDelete).toBeEnabled();
  await expect(transfer).toBeVisible();
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ url: expect.stringContaining('/uploads/upload-delete/cancel') })
    ])
  );
});
test('An unread Work notification opens from Conversations despite a failed list refresh', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
  const now = Date.now();
  const row: ServerNotification = {
    id: 'work-run',
    kind: 'run',
    title: '工作区：对话模式',
    message: '运行已完成，点击查看相关会话。',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 60_000,
    read: false,
    target: {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1'
    }
  };
  let failRefresh = false;
  await page.route('**/api/notifications', (route) =>
    failRefresh ? route.fulfill({ status: 503 }) : json(route, { notifications: [row] })
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.activity-entry-count')).toHaveText('1');
  await expect(page).toHaveURL(/view=conversations/);
  failRefresh = true;
  const failed = page.waitForResponse(
    (r) => r.url().endsWith('/api/notifications') && r.status() === 503
  );
  const panel = await openNotifications(page);
  await failed;
  await panel.getByText(row.title).click();
  await expect(page).not.toHaveURL(/view=conversations/);
  await expect(page.getByText('正在同步对话', { exact: true })).toBeVisible();
});
test('Notifications use full timestamps even within the same calendar day', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const today = new Date();
  today.setHours(7, 43, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(19, 1, 0, 0);
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'run:node-1:today',
          kind: 'run',
          title: '今天通知',
          message: '今天的通知。',
          createdAt: today.valueOf(),
          updatedAt: today.valueOf(),
          expiresAt: Date.now() + 60_000,
          read: true,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'session-today'
          }
        },
        {
          id: 'run:node-1:yesterday',
          kind: 'run',
          title: '昨天通知',
          message: '昨天的通知。',
          createdAt: yesterday.valueOf(),
          updatedAt: yesterday.valueOf(),
          expiresAt: Date.now() + 60_000,
          read: true,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'session-yesterday'
          }
        }
      ],
      recentRuns: []
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const center = await openNotifications(page);
  const notificationItems = center.locator('.workbench-notification-list > li');
  const expectedTimes = await page.evaluate(
    (values) =>
      values.map((value) =>
        new Date(value - new Date(value).getTimezoneOffset() * 60_000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' ')
      ),
    [today.valueOf(), yesterday.valueOf()]
  );
  await expect(notificationItems.filter({ hasText: '今天通知' }).locator('time')).toHaveText(
    expectedTimes[0]!
  );
  await expect(notificationItems.filter({ hasText: '昨天通知' }).locator('time')).toHaveText(
    expectedTimes[1]!
  );
});
test('Recent runs show their own count, status tags and cumulative duration', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 740 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [],
      recentRuns: [
        {
          nodeId: 'node-1',
          runId: 'run-recent',
          workspaceId: 'workspace-1',
          workspaceName: 'my-agent-roam',
          sessionId: 'session-1',
          sessionTitle: '状态展示与长标题可读性覆盖',
          userMessage: '继续完成当前任务',
          runner: 'codex',
          status: 'RUNNING',
          createdAt: now - 2_000,
          startedAt: now - 3 * 60_000 - 1_000,
          completedAt: null,
          sortAt: now - 3 * 60_000 - 1_000,
          updatedAt: now,
          version: 1
        }
      ]
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const activity = page.getByRole('button', { name: '会话与通知', exact: true });
  await expect(activity.locator('.activity-entry-running')).toBeVisible();
  await expect(activity.locator('.activity-entry-count')).toHaveCount(0);
  await expect(activity).toHaveAccessibleDescription('活动任务：1, 0 条未读通知');
  const recentSessionsIcon = page
    .getByRole('button', { name: '会话与通知', exact: true })
    .locator('svg');
  await expect(recentSessionsIcon).toBeVisible();
  await expect(recentSessionsIcon).toHaveAttribute('aria-hidden', 'true');
  const task = page
    .getByRole('region', { name: '最近运行', exact: true })
    .locator('.recent-sessions-list > li');
  const rail = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button');
  for (const [index, label] of ['会话与通知', '工作', '对话', '自动化'].entries()) {
    await expect(rail.nth(index)).toHaveAccessibleName(label);
  }
  await activity.click();
  await task.locator('.recent-session-title').hover();
  await expect(page.getByRole('tooltip')).toHaveText('my-agent-roam: 状态展示与长标题可读性覆盖');
  await activity.click();
  await expect(task).toBeHidden();
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(page.locator('.workbench-activity-center')).toHaveClass(/mobile-mode/);
  await activity.click();
  await page
    .locator('.workbench-activity-panel:visible')
    .getByRole('tab', { name: '最近运行', exact: true })
    .click();
  await expect(task.locator('.recent-run-source')).toHaveText('工作');
  await expect(task.locator('.recent-session-title')).toHaveText('状态展示与长标题可读性覆盖');
  await expect(task.locator('.recent-run-workspace')).toHaveText('my-agent-roam');
  await expect(task).toContainText('继续完成当前任务');
  const textGeometry = await task.evaluate((element) => {
    const row = element.getBoundingClientRect();
    const title = element.querySelector('.recent-session-title')!.getBoundingClientRect();
    const status = element.querySelector('.mar-activity-tag')!.getBoundingClientRect();
    const summary = element.querySelector('small')!.getBoundingClientRect();
    return {
      rowWidth: row.width,
      titleWidth: title.width,
      titleRight: title.right,
      statusLeft: status.left,
      summaryWidth: summary.width
    };
  });
  expect(textGeometry.titleWidth).toBeGreaterThan(textGeometry.rowWidth / 2);
  expect(textGeometry.titleRight).toBeLessThanOrEqual(textGeometry.statusLeft);
  expect(textGeometry.summaryWidth).toBeGreaterThan(textGeometry.rowWidth * 0.75);
  await expect(task.locator('.mar-activity-tag')).toHaveText('运行中');
  await expect(task.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'success');
  const runningColors = await task.locator('.mar-activity-tag').evaluate((element) => {
    const reference = document.createElement('span');
    reference.style.color = 'var(--mar-color-success-text)';
    element.append(reference);
    const colors = {
      actual: getComputedStyle(element).color,
      expected: getComputedStyle(reference).color
    };
    reference.remove();
    return colors;
  });
  expect(runningColors.actual).toBe(runningColors.expected);
  await expect(task.locator('time')).toHaveText(
    /^已运行 3m · (?:[0-9]{4}-[0-9]{2}-[0-9]{2} )?[0-9]{2}:[0-9]{2}:[0-9]{2} 启动$/
  );
  await task.getByRole('button').click();
  await expect(page.getByRole('region', { name: '最近运行', exact: true })).toBeHidden();
  await page.getByRole('button', { name: '打开会话列表', exact: true }).click();
  await expect(page.locator('.session-link.selected')).toHaveCount(1);
});
for (const mobile of [false, true]) {
  for (const notificationCount of [0, 30]) {
    test(`Recent runs remain separate from notifications and fit the viewport: ${mobile ? 'mobile' : 'desktop'}-${notificationCount} notifications`, async ({
      page
    }, testInfo) => {
      const viewport = { width: mobile ? 390 : 1365, height: mobile ? 844 : 900 };
      await page.setViewportSize(viewport);
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      const now = Date.now();
      let taskCount = 30;
      let activeStatus = 'RUNNING';
      await page.route('**/api/notifications', (route) =>
        json(route, {
          notifications: Array.from({ length: notificationCount }, (_, index) => ({
            id: `notification-${index}`,
            kind: 'run',
            title: `Notification ${index}`,
            message: 'Open the related session.',
            target: {
              targetType: 'WORKSPACE_SESSION',
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              sessionId: `session-${index}`
            },
            read: true,
            createdAt: now,
            updatedAt: now,
            expiresAt: now + 60_000
          })),
          recentRuns: Array.from({ length: taskCount }, (_, index) => ({
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            workspaceName: 'Workspace',
            sessionId: `session-${index}`,
            sessionTitle: `Task ${index}`,
            userMessage: `Message ${index}`,
            runId: `run-${index}`,
            runner: 'codex',
            status: index === taskCount - 1 ? activeStatus : 'SUCCEEDED',
            createdAt: now - index * 1000,
            startedAt: now - index * 1000,
            sortAt: now - index * 1000,
            completedAt: index === taskCount - 1 ? null : now - (taskCount - index) * 100,
            updatedAt: now,
            version: 1
          }))
        })
      );
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      const trigger = page.getByRole('button', { name: '会话与通知', exact: true });
      await expect(trigger.locator('.activity-entry-running')).toBeVisible();
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      await expect(trigger).toHaveAccessibleDescription('活动任务：1, 0 条未读通知');
      await trigger.click();
      const panel = page.getByRole('region', { name: '最近运行', exact: true });
      const tasks = panel.locator('.recent-sessions-list > li');
      await expect(tasks).toHaveCount(30);
      await expect(tasks.first().locator('.mar-activity-tag')).toHaveAttribute(
        'data-type',
        'success'
      );
      await expect(tasks.nth(1).locator('.mar-activity-tag')).toHaveAttribute('data-type', 'info');
      if (mobile) await expect(page.locator('.workbench-activity-panel.mobile-mode')).toBeVisible();
      else
        await expect(page.locator('.workbench-activity-popover:visible')).toHaveCSS('opacity', '1');
      await expect(tasks.nth(0).locator('.recent-session-title')).toHaveText('Task 29');
      await expect(tasks.nth(0).locator('.recent-run-workspace')).toHaveText('Workspace');
      await expect(tasks.nth(1).locator('.recent-session-title')).toHaveText('Task 28');
      await expect(tasks.nth(1).locator('.recent-run-workspace')).toHaveText('Workspace');
      await expect(tasks.nth(29).locator('.recent-session-title')).toHaveText('Task 0');
      await expect(tasks.nth(29).locator('.recent-run-workspace')).toHaveText('Workspace');
      const checkBounds = async () => {
        await expect
          .poll(() =>
            panel.evaluate((element, isMobile) => {
              const bounds = element.getBoundingClientRect();
              if (isMobile) {
                const drawer = element.closest('.workspace-tree')?.getBoundingClientRect();
                return (
                  drawer !== undefined &&
                  bounds.top >= drawer.top &&
                  bounds.bottom <= drawer.bottom &&
                  bounds.left >= drawer.left &&
                  bounds.right <= drawer.right &&
                  bounds.top >= 0 &&
                  bounds.bottom <= window.innerHeight &&
                  bounds.left >= 0 &&
                  bounds.right <= window.innerWidth
                );
              }
              return (
                bounds.top >= 8 &&
                bounds.bottom <= window.innerHeight - 8 &&
                bounds.left >= 8 &&
                bounds.right <= window.innerWidth - 8
              );
            }, mobile)
          )
          .toBe(true);
      };
      await checkBounds();
      const list = panel.locator('.recent-sessions-list');
      expect(await list.evaluate((element) => element.clientHeight)).toBeGreaterThan(264);
      await tasks.last().scrollIntoViewIfNeeded();
      await expect(tasks.last()).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath('recent-sessions.png'),
        animations: 'disabled'
      });
      await page.setViewportSize({ ...viewport, height: 300 });
      await checkBounds();
      await tasks.first().scrollIntoViewIfNeeded();
      await expect(tasks.first()).toBeInViewport();
      await tasks.last().scrollIntoViewIfNeeded();
      await expect(tasks.last()).toBeInViewport();
      await trigger.click();
      const notificationsPanel = await openNotifications(page);
      const activityPanel = page.locator('.workbench-activity-panel:visible');
      await expect(activityPanel.locator('.activity-recent-content[role="tabpanel"]')).toBeHidden();
      await expect(activityPanel.locator('.recent-sessions-list')).toHaveCount(0);
      await expect(notificationsPanel.locator('.workbench-notification-list > li')).toHaveCount(
        notificationCount
      );
      if (notificationCount > 0) {
        const notifications = notificationsPanel.locator('.workbench-notification-list > li');
        await notifications.last().scrollIntoViewIfNeeded();
        await expect(notifications.last()).toBeInViewport();
      }
      await trigger.click();
      await expect(notificationsPanel).toBeHidden();
      await expect(panel).toBeHidden();
      taskCount = 1;
      await page.setViewportSize(viewport);
      await trigger.click();
      await expect(tasks).toHaveCount(1);
      await expect(trigger.locator('.activity-entry-running')).toBeVisible();
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      expect(
        await panel.evaluate((element) => element.getBoundingClientRect().bottom)
      ).toBeLessThan(viewport.height - 50);
      await trigger.click();
      await expect(panel).toBeHidden();
      for (const [status, label] of [
        ['RUNNING', '运行中'],
        ['CANCELLING', '停止中'],
        ['SUCCEEDED', '已完成'],
        ['FAILED', '失败'],
        ['CANCELLED', '已取消'],
        ['INTERRUPTED', '已中断']
      ] as const) {
        activeStatus = status;
        await trigger.click();
        await expect(tasks).toHaveCount(1);
        await expect(tasks.first().locator('.mar-activity-tag')).toHaveText(label);
        const active = status === 'RUNNING' || status === 'CANCELLING';
        await expect(trigger).toHaveAccessibleDescription(
          `活动任务：${active ? 1 : 0}, 0 条未读通知`
        );
        await expect(trigger.locator('.activity-entry-running')).toHaveCount(active ? 1 : 0);
        await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
        if (status === 'SUCCEEDED') {
          await expect(tasks.first().locator('.mar-activity-tag')).toHaveText('已完成');
          await expect(tasks.first().locator('.mar-activity-tag')).toHaveAttribute(
            'data-type',
            'info'
          );
        }
        await trigger.click();
        await expect(panel).toBeHidden();
      }
      taskCount = 0;
      await trigger.click();
      await expect(tasks).toHaveCount(0);
      await expect(panel).toContainText('暂无最近运行');
      await expect(trigger.locator('.activity-entry-running')).toHaveCount(0);
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    });
  }
}
test('Resource trees support expansion, Workspace drag ordering, Element icons, and safe unregistration', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.unroute('**/api/nodes');
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          workspaceCreatable: true,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' },
        { id: 'workspace-2', path: '/second', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-2\?nodeId=node-1$/, (route) =>
    write(route, writes, { workspace: { id: 'workspace-2' } })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  await expect(page.getByRole('button', { name: '收起工作区' })).toBeVisible();
  await expect(page.locator('.activity-rail .nav-menu-button').first()).toHaveCSS(
    'cursor',
    'pointer'
  );
  await expect(page.locator('.tree-node').first()).toHaveCSS('cursor', 'pointer');
  await expect(page.locator('.workspace-branch-button').first()).toHaveCSS('cursor', 'grab');
  await expect(page.locator('.node-tree-actions [data-mar-icon]')).toHaveCount(1);

  await page.getByRole('button', { name: 'project', exact: true }).click();
  const selectedWorkspace = page.locator('.workspace-branches > li.selected');
  await expect(selectedWorkspace).toBeVisible();
  await expect(selectedWorkspace).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  const workspaces = page.locator('.workspace-branches > li');
  const sourceWorkspace = workspaces.filter({ hasText: 'project' });
  const targetWorkspace = workspaces.filter({ hasText: 'second' });
  await sourceWorkspace.dragTo(targetWorkspace);
  await expect(
    page
      .locator('.workspace-branches > li')
      .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
  ).resolves.toEqual(['second', 'project']);

  const secondWorkspace = page.locator('.workspace-branches > li').filter({ hasText: 'second' });
  await secondWorkspace.hover();
  await secondWorkspace.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menu', { name: '工作区操作' }).getByRole('menuitem').last().click();
  await page.getByRole('button', { name: '移除工作区' }).click();
  await expect(page.locator('.workspace-branches > li').filter({ hasText: 'second' })).toHaveCount(
    0
  );
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: expect.stringContaining('/api/workspaces/workspace-2?nodeId=node-1'),
        csrf: 'csrf-1'
      })
    ])
  );
});
