import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Download, type Locator, type Request } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { onePagePdf, silentWave } from './support/file-preview-media.js';

const localImage = {
  name: 'local.svg',
  mimeType: 'image/svg+xml',
  buffer: Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="24"><rect width="50" height="24" fill="green"/></svg>'
  )
};

const packageName = '@myagentroam/file-preview';
const requireFromConsumer = createRequire(
  new URL('../../packages/web-core/package.json', import.meta.url)
);

const test = base.extend<{ preview: { surface: Locator; requestedPaths: ReadonlySet<string> } }>({
  preview: async ({ page, context }, use) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-preview-package.html', {
      aliases: [{ find: packageName, replacement: requireFromConsumer.resolve(packageName) }]
    });
    const { origin } = new URL(fixture.url);
    const requestedPaths = new Set<string>();
    const unexpectedRequests: string[] = [];
    const downloads: string[] = [];
    const onRequest = (request: Request) => {
      const url = new URL(request.url());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      if (url.origin === origin) requestedPaths.add(url.pathname);
      if (
        url.origin !== origin ||
        /^\/(api|console)(\/|$)/u.test(url.pathname) ||
        /\.(docx|xlsx|pptx)$/iu.test(url.pathname)
      ) {
        unexpectedRequests.push(request.url());
      }
    };
    const onDownload = (download: Download) => downloads.push(download.suggestedFilename());
    context.on('request', onRequest);
    page.on('download', onDownload);
    try {
      await page.goto(`${fixture.url}file-preview-package.html`);
      await use({ surface: page.locator('#preview'), requestedPaths });
      expect(unexpectedRequests).toEqual([]);
      expect(downloads).toEqual([]);
    } finally {
      context.off('request', onRequest);
      page.off('download', onDownload);
      await fixture.close();
    }
  }
});

// @test-covers packages/file-preview/src/providers/ImagePreview.vue
test('File image waits for decode and clears loading on success or failure', async ({
  page,
  preview: { surface }
}) => {
  const input = page.getByLabel('Local file');
  const status = page.locator('#preview-status');
  const progress = surface.getByRole('status', { name: 'Loading preview' });
  await page.evaluate(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      await new Promise<void>((resolve, reject) => {
        this.addEventListener('finish-decode', () => resolve(), { once: true });
        this.addEventListener('fail-decode', () => reject(new Error('decode failed')), {
          once: true
        });
        this.dataset.decoding = 'true';
      });
    };
  });
  for (const success of [true, false]) {
    await input.setInputFiles(localImage);
    const image = surface.locator('img[data-decoding]');
    await expect(image).toBeAttached();
    await expect(image).toBeHidden();
    await expect(status).toHaveText('loading');
    await expect(progress).toBeVisible();
    await expect(surface.getByRole('button')).toHaveCount(0);
    await image.dispatchEvent(success ? 'finish-decode' : 'fail-decode');
    await expect(status).toHaveText(success ? 'ready' : 'error');
    await expect(progress).toHaveCount(0);
    if (success) await expect(image).toBeVisible();
    else
      await expect(
        surface.getByText('This file could not be previewed', { exact: true })
      ).toBeVisible();
  }
});

// @test-covers packages/file-preview/src/FilePreviewView.vue
test('Local files preview without a MAR app, authentication or download handler', async ({
  page,
  preview: { surface: content }
}) => {
  const input = page.getByLabel('Local file');
  const status = page.locator('#preview-status');
  await input.setInputFiles(localImage);
  await expect(content.getByRole('img', { name: 'local.svg' })).toBeVisible();
  await expect(status).toHaveText('ready');
  const previousUrl = await content.getByRole('img').getAttribute('src');
  expect(previousUrl).toMatch(/^blob:/u);
  await input.setInputFiles({
    name: 'local.pdf',
    mimeType: 'application/pdf',
    buffer: onePagePdf()
  });
  await expect(content.locator('canvas')).toBeVisible();
  await expect(status).toHaveText('ready');
  expect(
    await page.evaluate(
      async (url) =>
        fetch(url!).then(
          () => true,
          () => false
        ),
      previousUrl
    )
  ).toBe(false);
  await input.setInputFiles({
    name: 'invalid.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('not a PDF')
  });
  await expect(
    content.getByText('This file could not be previewed', { exact: true })
  ).toBeVisible();
  await expect(status).toHaveText('error');
  await expect(content.locator('canvas')).toHaveCount(0);
  await input.setInputFiles({
    name: 'local.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Local Markdown')
  });
  await expect(content.getByRole('heading', { name: 'Local Markdown' })).toBeVisible();
  await expect(status).toHaveText('ready');
  await input.setInputFiles({
    name: 'not-a-preview.html',
    mimeType: 'text/html',
    buffer: Buffer.from('<h1>Do not render</h1>')
  });
  await expect(
    content.getByText('This file type cannot be previewed', { exact: true })
  ).toBeVisible();
  await expect(content.getByRole('heading')).toHaveCount(0);
  await expect(content.getByRole('button', { name: /download/i })).toHaveCount(0);
  await input.setInputFiles(localImage);
  const image = content.getByRole('img', { name: 'local.svg' });
  await expect(image).toBeVisible();
  await expect(status).toHaveText('ready');
  const unmountedUrl = await image.getAttribute('src');
  expect(unmountedUrl).toMatch(/^blob:/u);
  await page.getByRole('button', { name: 'Unmount' }).click();
  await expect(image).toHaveCount(0);
  expect(
    await page.evaluate(
      async (url) =>
        fetch(url!).then(
          () => true,
          () => false
        ),
      unmountedUrl
    )
  ).toBe(false);
});

test('Local Office files render document text, spreadsheet images, and slides with charts', async ({
  page,
  preview: { surface: preview, requestedPaths }
}) => {
  const input = page.getByLabel('Local file');
  const status = page.locator('#preview-status');
  const select = (filename: string) =>
    input.setInputFiles(fileURLToPath(new URL(`./support/fixtures/${filename}`, import.meta.url)));
  const wordFrame = preview.locator('iframe[title="preview.docx"]');
  const workbook = preview.locator('.excel-wrapper');
  const requestedProviders = () =>
    Array.from(requestedPaths).flatMap((path) => {
      const match = /\/(Docx|Xlsx|Pptx)Preview\.vue$/u.exec(path);
      return match ? [match[1]] : [];
    });

  expect(requestedProviders()).toEqual([]);
  await test.step('Word renders readable text in its document frame', async () => {
    await select('preview.docx');
    const word = wordFrame.contentFrame();
    await expect(word.getByText('MAR Word preview fixture', { exact: true })).toBeVisible();
    await expect(word.getByText('Read on without pagination', { exact: true })).toBeVisible();
    await expect(status).toHaveText('ready');
    expect(requestedProviders()).toEqual(['Docx']);
    const frame = await wordFrame.elementHandle();
    await page.getByRole('button', { name: 'Recreate metadata' }).click();
    expect(await frame.evaluate((element) => element.isConnected)).toBe(true);
  });

  await test.step('Excel decodes an embedded image and opens it locally', async () => {
    await select('preview-image.xlsx');
    const image = workbook.locator('.excel-image').first();
    await expect(image).toBeVisible();
    await expect(wordFrame).toHaveCount(0);
    await image.dblclick({ force: true });
    const enlarged = workbook.locator('.excel-image-lightbox img');
    await expect(enlarged).toBeVisible();
    await expect
      .poll(() => enlarged.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
    await expect(status).toHaveText('ready');
    expect(requestedProviders()).toEqual(['Docx', 'Xlsx']);
  });

  await test.step('PowerPoint renders chart data and releases the workbook worker', async () => {
    const hasWorkbookWorker = () =>
      page.workers().some((worker) => new URL(worker.url()).pathname.endsWith('/sheet.worker.js'));
    expect(hasWorkbookWorker()).toBe(true);
    await select('preview-chart.pptx');
    await expect(preview.getByText('Revenue by region', { exact: true })).toBeVisible();
    await expect(preview.locator('.bb-bar')).toHaveCount(2);
    await expect(workbook).toHaveCount(0);
    await expect(preview.getByRole('button', { name: /download/i })).toHaveCount(0);
    await expect(status).toHaveText('ready');
    expect(requestedProviders()).toEqual(['Docx', 'Xlsx', 'Pptx']);
    await expect.poll(hasWorkbookWorker).toBe(false);
  });
});

test('Replacing a playing file releases its media source', async ({
  page,
  preview: { surface: preview }
}) => {
  const input = page.getByLabel('Local file');
  const status = page.locator('#preview-status');
  await input.setInputFiles({
    name: 'local.wav',
    mimeType: 'audio/wav',
    buffer: silentWave(882000)
  });
  await expect(status).toHaveText('ready');
  const audio = await preview.locator('audio').elementHandle();
  await audio.evaluate((element: HTMLAudioElement) => element.play());
  expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);

  await input.setInputFiles(localImage);
  await expect(preview.getByRole('img', { name: 'local.svg' })).toBeVisible();
  await expect(preview.locator('audio')).toHaveCount(0);
  await expect
    .poll(() =>
      audio.evaluate((element: HTMLAudioElement) => ({
        paused: element.paused,
        hasResource: element.networkState !== HTMLMediaElement.NETWORK_EMPTY,
        hasMetadata: element.readyState >= HTMLMediaElement.HAVE_METADATA
      }))
    )
    .toEqual({ paused: true, hasResource: false, hasMetadata: false });
  await expect(status).toHaveText('ready');
});
