import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { expect, test, type Locator } from '@playwright/test';
import { ImagePreviewService } from '../../mar-node/src/service/image-preview-service.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/file-preview/src/providers/ImagePreviewViewport.vue
// @test-covers packages/web-core/src/view/workspace/DecodedPreviewImage.vue
// @test-covers packages/web-core/src/view/conversation/ConversationImageThumbnail.vue
// @test-covers packages/web-core/src/view/conversation/conversation-thumbnail.css
// @test-covers packages/web-core/src/view/conversation/ImagePreviewDialogs.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
let images: Server;
let imageOrigin: string;
let full: Buffer;
let thumbnail: Buffer;
let detail: Buffer;
let small: Buffer;
let smallDetail: Buffer;
const variants = new Map<string, { full: Buffer; detail: Buffer; thumbnail: Buffer }>();
let requests: string[] = [];
let halfSent = false;
let finishTransfer = () => {};
let retries = 0;

test.beforeAll(async () => {
  const require = createRequire(new URL('../../mar-node/package.json', import.meta.url));
  const sharp = require('sharp');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="3600" height="2250"><rect width="3600" height="2250" fill="#dce8f5"/>${Array.from({ length: 75 }, (_, i) => `<text x="30" y="${30 + i * 28}" font-size="20">Image loading fixture line ${i}: Readable original text and symbols</text>`).join('')}</svg>`;
  full = await sharp(Buffer.from(svg)).png().toBuffer();
  const previews = new ImagePreviewService();
  thumbnail = Buffer.from(
    (await previews.create(full, { maxWidth: 320, maxHeight: 240 })).dataBase64,
    'base64'
  );
  detail = Buffer.from(
    (await previews.create(full, { maxWidth: 2560, maxHeight: 2560 })).dataBase64,
    'base64'
  );
  small = await sharp(full).resize({ width: 640 }).png().toBuffer();
  const smallPreview = await previews.create(small, { maxWidth: 2560, maxHeight: 2560 });
  expect(smallPreview.resized).toBe(false);
  expect(smallPreview.mime).toBe('image/png');
  smallDetail = Buffer.from(smallPreview.dataBase64, 'base64');
  expect(smallDetail.equals(small)).toBe(true);
  for (const [name, width, height] of [
    ['portrait', 1800, 3600],
    ['long', 1200, 12000]
  ] as const) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#dce8f5"/><circle cx="${width / 2}" cy="${height / 2}" r="${width / 4}" fill="#6694c5"/><text x="30" y="60" font-size="40">Top of ${name} image</text><text x="30" y="${height - 30}" font-size="40">Bottom of ${name} image</text></svg>`;
    const original = await sharp(Buffer.from(svg)).png().toBuffer();
    variants.set(name, {
      full: original,
      detail: Buffer.from(
        (await previews.create(original, { maxWidth: 2560, maxHeight: 2560 })).dataBase64,
        'base64'
      ),
      thumbnail: Buffer.from(
        (await previews.create(original, { maxWidth: 320, maxHeight: 240 })).dataBase64,
        'base64'
      )
    });
  }
  images = createServer((request, response) => {
    requests.push(request.url!);
    const url = new URL(request.url!, 'http://localhost');
    response.setHeader('cache-control', 'no-store');
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-expose-headers', 'x-mar-image-resized');
    const variant = variants.get(url.pathname.split('/').at(-1)!);
    if (url.searchParams.get('maxWidth') === '320') {
      response.writeHead(200, { 'content-type': 'image/webp', 'x-mar-image-resized': '1' });
      response.end(variant?.thumbnail ?? thumbnail);
    } else if (url.pathname.endsWith('/retry') && retries++ === 0) {
      response.writeHead(503).end();
    } else {
      const preview = url.searchParams.has('maxWidth');
      const isSmall = url.pathname.endsWith('/small');
      const bytes = isSmall
        ? preview
          ? smallDetail
          : small
        : preview
          ? (variant?.detail ?? detail)
          : (variant?.full ?? full);
      response.writeHead(200, {
        'content-type': 'image/png',
        'content-length': bytes.length,
        ...(preview ? { 'x-mar-image-resized': isSmall ? '0' : '1' } : {})
      });
      if (url.pathname.endsWith('/slow')) {
        const midpoint = Math.floor(bytes.length / 2);
        response.write(bytes.subarray(0, midpoint));
        finishTransfer = () => {
          finishTransfer = () => {};
          response.end(bytes.subarray(midpoint));
        };
        halfSent = true;
      } else response.end(bytes);
    }
  });
  await new Promise<void>((resolve) => images.listen(0, '127.0.0.1', resolve));
  const address = images.address();
  if (typeof address !== 'object' || address === null) throw new Error('Image fixture unavailable');
  imageOrigin = `http://127.0.0.1:${address.port}`;
  // Stream through the same-origin proxy: WebKit cannot fulfill a mocked redirect.
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-image-loading.html', {
    apiProxy: imageOrigin
  });
});

test.afterAll(async () => {
  images?.closeAllConnections();
  await Promise.all([
    fixture?.close(),
    images?.listening
      ? new Promise<void>((resolve, reject) =>
          images.close((error) => (error ? reject(error) : resolve()))
        )
      : undefined
  ]);
});

test.beforeEach(async ({ page }) => {
  requests = [];
  halfSent = false;
  retries = 0;
  finishTransfer = () => {};
  await page.addInitScript(() => {
    const original = HTMLImageElement.prototype.decode;
    const urls = new Set<string>();
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (object) => {
      const url = create(object);
      urls.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      urls.delete(url);
      revoke(url);
    };
    Object.assign(window, { previewObjectUrls: urls });
    const gates: Record<string, () => void> = {};
    const state = { block: true, gates };
    Object.assign(window, { imageDecodeGates: gates, imageDecodeState: state });
    HTMLImageElement.prototype.decode = async function () {
      await original.call(this);
      if (state.block && this.classList.contains('file-binary-preview')) {
        state.block = false;
        await new Promise<void>((resolve) => {
          gates.slow = () => {
            delete gates.slow;
            resolve();
          };
        });
      }
    };
  });
});

test.afterEach(() => finishTransfer());

test('a bound user image switches from temporary file to history for thumbnail, preview and original', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?history`);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  const row = page.locator('.conversation-file-attachments');
  const picture = row.locator('img.conversation-user-image');
  await expect(picture).toHaveAttribute('src', /temporary.*maxWidth=320/);
  await page.getByRole('button', { name: 'Apply history' }).click();
  await expect(row.locator('button')).toHaveCount(2);
  await expect(row.locator('button').first()).toHaveText('notes.txt');
  await expect(picture).toHaveAttribute('src', /reader%3Asnapshot.*maxWidth=320/);
  await expect(picture).toHaveAttribute('data-image-state', 'ready');
  await picture.click({ modifiers: ['Control'] });
  await expect(page.locator('body')).toHaveAttribute(
    'data-external',
    'mar-attachment://conversation/shot'
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await picture.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 2560);
  await dialog.getByRole('button', { name: 'View original' }).click();
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 3600);
  expect(
    requests
      .filter((url) => url.includes('reader%3Asnapshot'))
      .map((url) => new URL(url, imageOrigin).searchParams.get('maxWidth'))
  ).toEqual(['320', '2560', null]);
});

test('Chat keeps absolute MAR entry and Help links as web navigation', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
  const origin = new URL(page.url()).origin;
  const help = origin + '/docs/workbench/hosted-conversations';
  await page
    .getByLabel('Reply')
    .fill(
      `[MAR](${origin}) [Help](${help}) [Section](${help}#agent-collaboration) [Other](${origin}/projects/list) [Local](/docs/guide) [File](/docs/notes.md) [Source](/workspace/files/result.md)`
    );
  for (const [name, url] of [
    ['MAR', origin],
    ['Help', help],
    ['Other', origin + '/projects/list'],
    ['Section', help + '#agent-collaboration']
  ] as const) {
    const link = page.getByRole('link', { name, exact: true });
    await expect(link).toHaveAttribute('href', url);
    await expect(link).toHaveAttribute('target', '_blank');
  }
  await expect(page.getByText('Local', { exact: true })).toHaveAttribute(
    'data-workspace-file',
    '/docs/guide'
  );
  await expect(page.getByText('File', { exact: true })).toHaveAttribute(
    'data-workspace-file',
    '/docs/notes.md'
  );
  await expect(page.getByText('Source', { exact: true })).toHaveAttribute(
    'data-workspace-file',
    '/workspace/files/result.md'
  );
});

test('message images fade once after loading and keep a stable failure placeholder', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/images/broken*', (route) => route.fulfill({ status: 404 }));
  await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
  const input = page.getByLabel('Reply');
  const image = page.locator('.agent-markdown img');
  const attachment = page.locator('.conversation-user-image');
  for (const node of [image, attachment]) {
    await expect(node).toHaveAttribute('data-image-state', 'ready');
    await expect(node.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(node).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(node).toHaveCSS('border-top-width', '0px');
    await expect(node).toHaveCSS('transition-property', 'opacity');
    await expect(node).toHaveCSS('transition-duration', '0.36s');
    await expect(node).toHaveCSS('opacity', '1');
  }
  await input.fill('![Different label](picture.png) after loading');
  await expect(image).toHaveAttribute('alt', 'Different label');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  expect(await image.evaluate((el) => el.getAnimations().length)).toBe(0);
  for (const path of ['broken.png', 'broken.gif']) {
    await input.fill(`![Unavailable](${path})`);
    await expect(image).toHaveAttribute('data-image-state', 'failed');
    await expect(page.locator('[data-image-preview] svg')).toBeVisible();
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await input.fill('![Recovered](picture.png)');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  await expect(image).toHaveCSS('animation-name', 'none');
  await expect(image).toHaveCSS('transition-duration', '0s');
  await expect(image).toHaveCSS('opacity', '1');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const node of [image, attachment]) {
    expect(await node.evaluate((el) => el.getAnimations().length)).toBe(0);
  }
});

test('late attachment events cannot change the replacement thumbnail', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
  const image = page.locator('.conversation-user-image');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  const original = await image.elementHandle();
  await page.getByRole('button', { name: 'Replace attachment' }).click();
  await expect(image).toHaveAttribute('src', /\/fast\?/);
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  await original!.evaluate((el) => el.dispatchEvent(new Event('error')));
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  // Only the current image may enter the failure state. The fallback SVG is not an image load.
  await image.dispatchEvent('error');
  const fallback = page.locator('.conversation-user-image-button svg');
  await expect(fallback).toBeVisible();
  await fallback.dispatchEvent('load');
  await expect(fallback).toBeVisible();
});

test('a pending thumbnail survives streaming and fades only on its first load', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const gate = Promise.withResolvers<void>();
  let requests = 0;
  await page.route('**/images/pending.png?**', async (route) => {
    requests++;
    await gate.promise;
    await route.fulfill({ contentType: 'image/webp', body: thumbnail });
  });
  await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
  const input = page.getByLabel('Reply');
  const image = page.locator('.agent-markdown img');
  try {
    await input.fill('![Waiting](pending.png)');
    await expect.poll(() => requests).toBe(1);
    const pending = await image.evaluateHandle((el) => {
      const state = { element: el, fades: 0 };
      el.addEventListener('transitionend', (event) => {
        if (
          event instanceof TransitionEvent &&
          event.propertyName === 'opacity' &&
          event.elapsedTime > 0
        )
          state.fades++;
      });
      return state;
    });
    await input.fill('![Waiting](pending.png) more text');
    expect(await pending.evaluate(({ element }) => element.isConnected)).toBe(true);
    await expect(image).toHaveCSS('filter', 'opacity(0)');
    await expect(page.getByRole('img', { name: 'Waiting', exact: true })).toHaveCount(1);
    await expect(image).toHaveCSS('opacity', '0.2');
    const frame = image.locator('..');
    const reserved = await frame.boundingBox();
    expect(reserved).toMatchObject({ width: 160, height: 120 });
    await expect(frame).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    gate.resolve();
    await expect(image).toHaveCSS('opacity', '1');
    await expect(frame).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(await frame.boundingBox()).toMatchObject({ width: 160, height: 100 });
    expect(await image.boundingBox()).toEqual(await frame.boundingBox());
    await expect.poll(() => pending.evaluate(({ fades }) => fades)).toBe(1);
    await input.fill('![Waiting](pending.png) more text and another update');
    expect(await pending.evaluate(({ element, fades }) => [element.isConnected, fades])).toEqual([
      true,
      1
    ]);
    await input.fill('![Replacement](picture.png)');
    await expect(image).toHaveAttribute('data-image-state', 'ready');
    expect(await pending.evaluate(({ element }) => element.isConnected)).toBe(false);
  } finally {
    gate.resolve();
  }
  await expect(image).toHaveCSS('opacity', '1');
  await expect(image).toHaveAttribute('alt', 'Replacement');
  expect(requests).toBe(1);
});

test('a linked thumbnail shrinks to a tiny image without enlarging it', async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  await page.route('**/images/tiny.png?**', async (route) => {
    await gate.promise;
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="24"/>'
    });
  });
  try {
    await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
    await page.getByLabel('Reply').fill('[![Tiny](tiny.png)](https://example.org)');
    const image = page.locator('.agent-markdown a > img');
    await expect(image).toBeAttached();
    const pending = await image.boundingBox();
    gate.resolve();
    await expect(image).toHaveAttribute('data-image-state', 'ready');
    await expect(image.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(image).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(image).toHaveCSS('border-top-width', '0px');
    expect(await image.boundingBox()).toMatchObject({ width: 12, height: 24 });
    expect(await image.locator('..').boundingBox()).toEqual(await image.boundingBox());
    expect(pending).toMatchObject({ width: 160, height: 120 });
  } finally {
    gate.resolve();
  }
});

test('an attachment-only flex row takes only the displayed thumbnail width', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html`);
  const image = page.locator('.conversation-user-image');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  const row = page.locator('main');
  await row.evaluate((main) => {
    main.style.cssText = 'display: flex; flex-wrap: wrap; width: fit-content';
    for (const sibling of main.querySelectorAll<HTMLElement>(
      ':scope > :not(.conversation-user-image-button)'
    ))
      sibling.style.display = 'none';
  });
  expect(await row.boundingBox()).toEqual(await image.boundingBox());
  await row.evaluate((main) => (main.style.maxWidth = '80px'));
  expect(await image.boundingBox()).toMatchObject({ width: 80, height: 50 });
  expect(await row.boundingBox()).toEqual(await image.boundingBox());
});

test('extreme aspect ratios keep a nonzero preview target', async ({ page }) => {
  await page.route('**/images/strip*', (route) => {
    const [width, height] = route.request().url().includes('wide') ? [30000, 1] : [1, 30000];
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`
    });
  });
  await page.goto(`${fixture.url}conversation-image-loading.html?stream&first=strip`);
  await page
    .getByLabel('Reply')
    .fill('![Wide](strip-wide.png) [![Tall](strip.png)](https://example.org)');
  const images = page.locator('main img[data-image-state="ready"]');
  await expect(images).toHaveCount(3);
  for (const image of await images.all()) {
    const box = await image.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(1);
    expect(box!.height).toBeGreaterThanOrEqual(1);
    expect(await image.locator('..').boundingBox()).toEqual(box);
  }
});

test('mixed thumbnails fit their images and resize with a narrow message', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?stream&first=portrait`);
  await page
    .getByLabel('Reply')
    .fill('![Wide](picture.png) [![Tall](portrait)](https://example.org)');
  const images = page.locator('.agent-markdown img');
  await expect(page.locator('.agent-markdown img[data-image-state="ready"]')).toHaveCount(2);
  const attachment = page.locator('.conversation-user-image');
  await expect(attachment).toHaveAttribute('data-image-state', 'ready');
  for (const width of [260, 48, 160]) {
    await page.locator('main').evaluate((main, width) => {
      main.style.boxSizing = 'content-box';
      main.style.width = `${width}px`;
    }, width);
    for (const [node, w, h] of [
      [attachment, 60, 120],
      [images.first(), 160, 100],
      [images.last(), 60, 120]
    ] as const) {
      const box = await node.boundingBox();
      expect(box).toMatchObject({
        width: Math.min(width, w),
        height: (Math.min(width, w) * h) / w
      });
      expect(await node.locator('..').boundingBox()).toEqual(box);
    }
  }
});

test('streaming preserves duplicate pictures, linked images and live GIF bindings', async ({
  page
}) => {
  const gifs: string[] = [];
  await page.route('**/images/*.gif?**', (route) => {
    gifs.push(route.request().url());
    return route.fulfill({
      contentType: 'image/gif',
      body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    });
  });
  await page.goto(`${fixture.url}conversation-image-loading.html?stream`);
  const input = page.getByLabel('Reply');
  const text = '![A](picture.png) [![B](picture.png)](https://example.org) ![C](movie.gif)';
  await input.fill(text);
  const images = page.locator('.agent-markdown img');
  await expect(images).toHaveCount(3);
  await expect(images.last()).toHaveAttribute('src', /^blob:/);
  const original = await images.elementHandles();
  const blob = await images.last().getAttribute('src');
  for (const suffix of [' extra', '\n\n```js\nlet x', '\n\n```js\nlet x = 1;\n```']) {
    await input.fill(text + suffix);
    for (const node of original) expect(await node.evaluate((img) => img.isConnected)).toBe(true);
    await expect(images.last()).toHaveAttribute('src', blob!);
  }
  expect(gifs).toHaveLength(1);
  await input.fill(text.replace('movie.gif', 'other.gif'));
  await expect.poll(() => gifs.length).toBe(2);
  await expect(images.last()).toHaveAttribute('src', /^blob:/);
  expect(await images.last().getAttribute('src')).not.toBe(blob);
  await input.fill('Removed');
  expect(
    await page.evaluate(
      () => (window as unknown as { previewObjectUrls: Set<string> }).previewObjectUrls.size
    )
  ).toBe(0);
});

async function expectImageFits(image: Locator): Promise<void> {
  const metrics = await image.evaluate((element: HTMLImageElement) => {
    const area = element.closest('.decoded-preview-image')!;
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      height: bounds.height,
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
      availableWidth: area.clientWidth,
      availableHeight: area.clientHeight,
      areaHeight: area.clientHeight,
      centerOffset:
        bounds.x + bounds.width / 2 - (area.getBoundingClientRect().x + area.clientWidth / 2),
      scrollWidth: area.scrollWidth,
      scrollHeight: area.scrollHeight
    };
  });
  const scale = Math.min(
    1,
    metrics.availableWidth / metrics.naturalWidth,
    metrics.availableHeight / metrics.naturalHeight
  );
  expect(Math.abs(metrics.width - metrics.naturalWidth * scale)).toBeLessThan(1);
  expect(Math.abs(metrics.height - metrics.naturalHeight * scale)).toBeLessThan(1);
  expect(Math.abs(metrics.centerOffset)).toBeLessThan(1);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.availableWidth + 1);
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.areaHeight + 1);
}

async function expectOriginalActionPosition(action: Locator): Promise<void> {
  const bounds = await action.evaluate((button) => {
    const box = button.getBoundingClientRect();
    const mobile = innerWidth < 768;
    const group = button.closest(
      mobile ? '.workspace-file-mobile-actions' : '.file-preview-desktop-actions'
    )!;
    const zoom = group.querySelector('.mar-image-preview-controls')!.getBoundingClientRect();
    return {
      left: box.left,
      right: box.right,
      next: zoom.left,
      distance: mobile ? innerHeight - box.bottom : box.top,
      offset: box.y + box.height / 2 - zoom.y - zoom.height / 2
    };
  });
  expect(bounds.left).toBeGreaterThan(0);
  expect(bounds.right).toBeLessThanOrEqual(bounds.next);
  expect(bounds.distance).toBeGreaterThanOrEqual(0);
  expect(bounds.distance).toBeLessThan(32);
  expect(Math.abs(bounds.offset)).toBeLessThan(1);
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 }
]) {
  test(`real thumbnail and fully decoded preview at ${viewport.width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize(viewport);
    await page.goto(
      `${fixture.url}conversation-image-loading.html?theme=${viewport.width === 390 ? 'daylight' : 'dark'}`
    );
    const listImage = page.locator('.conversation-user-image');
    await expect
      .poll(() => listImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(320);
    expect(requests.every((url) => url.includes('maxWidth=320&maxHeight=240'))).toBe(true);
    expect(thumbnail.length).toBeLessThan(full.length / 2);
    await listImage.click();
    const dialog = page.getByRole('dialog', { name: 'Image preview', exact: true });
    const image = dialog.locator('img');
    const original = dialog.getByRole('button', { name: 'View original', exact: true });
    await expect.poll(() => halfSent).toBe(true);
    await expect(dialog.locator('.file-preview-surface .workspace-file-page-frame')).toHaveCount(1);
    if (viewport.width === 1440) {
      const panel = dialog.locator('.file-preview-surface');
      await page.evaluate(() =>
        document.body.style.setProperty('--mar-ui-dialog-inset-top', '40px')
      );
      const frame = await panel.evaluate((el) => el.getBoundingClientRect().toJSON());
      expect(frame.top).toBe(56);
      expect(frame.bottom).toBe(viewport.height - 16);
      await page.evaluate(() => document.body.style.removeProperty('--mar-ui-dialog-inset-top'));
      expect(await panel.evaluate((el) => el.getBoundingClientRect().top)).toBe(16);
    }
    await expect(image).toBeHidden();
    await expect(original).toHaveCount(0);
    await expect(dialog.getByRole('status')).toBeVisible();
    finishTransfer();
    await expect
      .poll(() =>
        page.evaluate(() =>
          Boolean(
            (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates
              .slow
          )
        )
      )
      .toBe(true);
    await expect(image).toBeHidden();
    await expect(dialog.getByRole('status')).toBeVisible();
    await page.screenshot({ path: info.outputPath('decoding.png'), animations: 'disabled' });
    await page.evaluate(() =>
      (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates
        .slow!()
    );
    await expect(image).toBeVisible();
    expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2560);
    expect(requests.some((url) => url.includes('maxWidth=2560&maxHeight=2560'))).toBe(true);
    await expect(original).toBeVisible();
    await expect(original).toHaveText(viewport.width < 768 ? '' : 'View original');
    await expect(original.locator('[data-mar-icon="image"]')).toBeVisible();
    await expect(
      dialog
        .getByRole('button', { name: 'Pan image', exact: true })
        .locator('[data-mar-icon="pan"]')
    ).toBeVisible();
    await expectOriginalActionPosition(original);
    const bounds = await image.boundingBox();
    expect(bounds!.width).toBeLessThan(viewport.width);
    expect(bounds!.height).toBeLessThan(viewport.height);
    await page.screenshot({ path: info.outputPath('ready.png'), animations: 'disabled' });

    const zoomIn = dialog.getByRole('button', { name: 'Zoom in', exact: true });
    const fit = dialog.getByRole('button', { name: 'Fit image', exact: true });
    await zoomIn.click();
    await expect(fit).toBeEnabled();
    expect((await image.boundingBox())!.height).toBeGreaterThan(bounds!.height);
    await expectOriginalActionPosition(original);
    await page.screenshot({ path: info.outputPath('zoomed.png'), animations: 'disabled' });
    await zoomIn.click();
    await dialog.getByRole('button', { name: 'Zoom out', exact: true }).click();
    await expectOriginalActionPosition(original);
    await fit.click();
    await expect(fit).toBeDisabled();
    await expectOriginalActionPosition(original);

    halfSent = false;
    await original.click();
    await expect.poll(() => halfSent).toBe(true);
    await expect(image).toBeVisible();
    await expect(image).toHaveJSProperty('naturalWidth', 2560);
    await expect(dialog.getByRole('status')).toBeVisible();
    finishTransfer();
    await expect(original).toHaveCount(0);
    await expect(image).toBeVisible();
    expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(3600);
    await expectImageFits(image);
    expect(new URL(requests.at(-1)!, imageOrigin).searchParams.has('maxWidth')).toBe(false);
    await expect(original).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('original.png'), animations: 'disabled' });
  });
}

for (const [name, width, height] of [
  ['portrait', 1800, 3600],
  ['long', 1200, 12000]
] as const) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 }
  ]) {
    test(`original ${name} image fits without scrolling at ${viewport.width}px`, async ({
      page
    }, info) => {
      await page.setViewportSize(viewport);
      await page.goto(
        `${fixture.url}conversation-image-loading.html?first=${name}&theme=${viewport.width === 390 ? 'daylight' : 'dark'}`
      );
      await page.evaluate(() => {
        (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block =
          false;
      });
      const thumbnailImage = page.locator('.conversation-user-image');
      await expect(thumbnailImage).toHaveAttribute('data-image-state', 'ready');
      const bounds = await thumbnailImage.boundingBox();
      expect(bounds).toMatchObject({ width: (120 * width) / height, height: 120 });
      expect(await thumbnailImage.locator('..').boundingBox()).toEqual(bounds);
      await thumbnailImage.click();
      const dialog = page.getByRole('dialog', { name: 'Image preview', exact: true });
      const image = dialog.locator('img');
      await expect(image).toBeVisible();
      const original = dialog.getByRole('button', { name: 'View original', exact: true });
      await expect(original).toBeVisible();
      await expectImageFits(image);
      await expectOriginalActionPosition(original);
      if (name === 'portrait' && viewport.width === 1440) {
        for (const blockSize of ['48px', '']) {
          await original.evaluate(
            (button, size) => button.style.setProperty('block-size', size),
            blockSize
          );
          // The image responds to layout first; the action follows on the resize observation.
          await expect(async () => {
            await expectImageFits(image);
            await expectOriginalActionPosition(original);
          }).toPass({ timeout: 3000 });
        }
      }
      const fit = dialog.getByRole('button', { name: 'Fit image', exact: true });
      await dialog.getByRole('button', { name: 'Zoom in', exact: true }).click();
      await expect(fit).toBeEnabled();
      await expectOriginalActionPosition(original);
      await original.click();
      await expect(original).toHaveCount(0);
      await expect(image).toBeVisible();
      await expect(fit).toBeDisabled();
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalHeight))
        .toBe(height);
      expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(width);
      await expectImageFits(image);
      expect(new URL(requests.at(-1)!, imageOrigin).searchParams.has('maxWidth')).toBe(false);
      await page.screenshot({ path: info.outputPath('original-fit.png'), animations: 'disabled' });
    });
  }
}

test('late decode cannot replace a different image or a closed dialog', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html`);
  await page.locator('.conversation-user-image').click();
  await expect.poll(() => halfSent).toBe(true);
  finishTransfer();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(
          (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates
            .slow
        )
      )
    )
    .toBe(true);
  await page.getByRole('button', { name: 'Second image', exact: true }).dispatchEvent('click');
  const image = page.getByRole('dialog').locator('img');
  await expect(image).toBeVisible();
  const fastSource = await image.getAttribute('src');
  expect(
    requests.some((value) => {
      const url = new URL(value, imageOrigin);
      return url.pathname.endsWith('/fast') && url.searchParams.get('maxWidth') === '2560';
    })
  ).toBe(true);
  await page.evaluate(() =>
    (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates.slow!()
  );
  await expect(image).toHaveAttribute('src', fastSource!);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { previewObjectUrls: Set<string> }).previewObjectUrls.size
    )
  ).toBe(0);
  halfSent = false;
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = true;
  });
  await page.locator('.conversation-user-image').click();
  await expect.poll(() => halfSent).toBe(true);
  finishTransfer();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(
          (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates
            .slow
        )
      )
    )
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.evaluate(() =>
    (window as unknown as { imageDecodeGates: Record<string, () => void> }).imageDecodeGates.slow!()
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('[data-image-preview]').click();
  await expect(page.getByRole('dialog').locator('img')).toBeVisible();
  const last = new URL(requests.at(-1)!, imageOrigin);
  expect(last.pathname).toContain('/fast');
  expect(last.searchParams.get('maxWidth')).toBe('2560');
  expect(last.searchParams.get('maxHeight')).toBe('2560');
});

test('failed full-image loading offers retry without changing the original URL', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?first=retry`);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.locator('.conversation-user-image').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(dialog.locator('img')).toBeVisible();
  expect(retries).toBe(2);
});

test('A failed original keeps the validated attachment preview and retries only the original', async ({
  page
}) => {
  let checks = 0;
  let attempts = 0;
  await page.route('**/preview-fixture-check', (route) =>
    route.fulfill({ status: ++checks === 1 ? 200 : 404 })
  );
  await page.route(/\/images\/fast\?nodeId=node&ts=\d+$/u, (route) =>
    ++attempts === 1 ? route.fulfill({ status: 503 }) : route.continue()
  );
  await page.goto(
    `${fixture.url}conversation-image-loading.html?first=fast&attachment=1&attachment-check`
  );
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.locator('.conversation-user-image').click();
  const dialog = page.getByRole('dialog');
  const image = dialog.getByRole('img');
  await expect(image).toHaveJSProperty('naturalWidth', 2560);
  await dialog.getByRole('button', { name: 'View original' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(image).toHaveJSProperty('naturalWidth', 2560);
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(image).toHaveJSProperty('naturalWidth', 3600);
  expect(attempts).toBe(2);
  expect(checks).toBe(1);
});

test('Download uses the original image without switching the preview', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?first=fast&name=full.png`);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.locator('.conversation-user-image').click();
  const dialog = page.getByRole('dialog');
  const original = dialog.getByRole('button', { name: 'View original' });
  await expect(original).toBeVisible();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download file' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('full.png');
  expect(new URL(requests.at(-1)!, imageOrigin).searchParams.has('maxWidth')).toBe(false);
  expect(await readFile(await saved.path())).toEqual(full);
  await expect(original).toBeVisible();
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 2560);
});

test('a preview that was not resized has no original action', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html?first=small`);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.locator('.conversation-user-image').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('img')).toBeVisible();
  expect(
    await dialog.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)
  ).toBe(640);
  await expect(dialog.getByRole('button', { name: 'View original', exact: true })).toHaveCount(0);
});

test('Mobile image preview restores focus and history after Close and Back on reopen', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}conversation-image-loading.html?first=small`);
  const trigger = page.locator('.conversation-user-image-button');
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: 'Close this dialog' });
  const layer = () => page.evaluate(() => history.state?.__marTemporaryLayer);
  const initial = await layer();
  for (const action of ['close', 'back']) {
    await trigger.press('Enter');
    await expect(close).toBeFocused();
    await expect.poll(layer).not.toBe(initial);
    if (action === 'close') await close.click();
    else await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect.poll(layer).toBe(initial);
    await expect(trigger).toBeFocused();
  }
});

test('a valid Workspace attachment keeps its failed preview open for retry', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}conversation-image-loading.html?first=retry&attachment=1`);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.locator('.conversation-user-image').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(dialog.locator('img')).toBeVisible();
  expect(retries).toBe(2);
});

for (const closeEarly of [false, true]) {
  test(`Workspace attachment validation runs inside the open preview (${closeEarly ? 'early close' : 'inline retry'})`, async ({
    page
  }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const retryGate = Promise.withResolvers<void>();
    let validationRequests = 0;
    const validation = page.waitForResponse('**/preview-fixture-check');
    await page.route('**/preview-fixture-check', async (route) => {
      if (++validationRequests === 1) {
        await gate;
        return route.fulfill({ status: closeEarly ? 200 : 404 });
      }
      await retryGate.promise;
      return route.fulfill({ status: 200 });
    });
    await page.goto(
      `${fixture.url}conversation-image-loading.html?first=small&attachment=1&attachment-check`
    );
    await page.evaluate(() => {
      (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block =
        false;
    });
    const trigger = page.locator('.conversation-user-image-button');
    const dialog = page.getByRole('dialog');
    const close = dialog.getByRole('button', { name: 'Close this dialog' });
    if (closeEarly)
      await page.addStyleTag({
        content: 'dialog[data-closing="true"] { animation-play-state: paused !important; }'
      });
    await trigger.press('Enter');
    try {
      await expect(dialog.locator('.file-preview-loading')).toBeVisible();
      await expect(dialog.locator('img')).toHaveCount(0);
      await expect(close).toBeFocused();
      expect(requests.every((url) => url.includes('maxWidth=320&'))).toBe(true);
      if (closeEarly) {
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveAttribute('data-closing', 'true');
      }
    } finally {
      release();
    }
    await validation;
    if (closeEarly) {
      await dialog.evaluate(async (element) => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        element.getAnimations().forEach((animation) => animation.finish());
      });
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      expect(requests.every((url) => url.includes('maxWidth=320&'))).toBe(true);
    } else {
      await expect(dialog.getByText('File not found.')).toBeVisible();
      await expect(dialog.locator('img')).toHaveCount(0);
      await expect(close).toBeFocused();
      await dialog.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      try {
        const busy = dialog.getByRole('button', { name: 'Loading…' });
        await expect(busy).toHaveAttribute('aria-busy', 'true');
        await expect(busy).toBeFocused();
        await expect.poll(() => validationRequests).toBe(2);
        await page.keyboard.press('Enter');
      } finally {
        retryGate.resolve();
      }
      await expect(dialog.locator('img')).toBeVisible();
      await expect(close).toBeFocused();
      expect(validationRequests).toBe(2);
    }
  });
}

for (const width of [1440, 390]) {
  test(`localized original-image action uses the standard file toolbar at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const name = '项目运行记录与图片预览样式检查_'.repeat(8) + '.png';
    await page.goto(
      `${fixture.url}conversation-image-loading.html?first=fast&locale=zh-CN&theme=${width === 390 ? 'daylight' : 'dark'}&name=${encodeURIComponent(name)}`
    );
    await page.evaluate(() => {
      (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block =
        false;
    });
    await page.locator('.conversation-user-image').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('img')).toBeVisible();
    const original = dialog.getByRole('button', { name: '查看原图', exact: true });
    await expect(original.locator('[data-mar-icon="image"]')).toBeVisible();
    if (width < 768) await expect(original).toHaveClass(/mar-ui-button--circle/);
    else {
      await expect(original).toHaveText('查看原图');
      await expect(original).toHaveClass(/file-toolbar-control/);
    }
    const controlHeight = width === 390 ? '36px' : '30px';
    await expect(original).toHaveCSS('height', controlHeight);
    await expect(dialog.getByRole('button', { name: '放大', exact: true })).toHaveCSS(
      'height',
      controlHeight
    );
    await expect(original).toHaveCSS('border-top-width', '0px');
    await expect(dialog.locator('.file-preview-header').getByRole('button')).toHaveCount(
      width === 390 ? 0 : 6
    );
    await expectOriginalActionPosition(original);
    const download = dialog.getByRole('button', { name: '下载文件' });
    const close = dialog.getByRole('button', { name: '关闭此对话框' });
    await expect(close).toHaveClass(/mar-ui-dialog__close/);
    await expect(close).toHaveText('');
    await expect(dialog.getByRole('heading', { name, exact: true })).toHaveCount(1);
    if (width >= 768) {
      const action = (await download.boundingBox())!;
      expect(action.x + action.width).toBeLessThan((await close.boundingBox())!.x);
    }
    await expect(dialog.locator('[data-file-close]')).toHaveCount(0);
    if (width === 390) {
      await dialog.getByRole('button', { name: '更多文件操作' }).click();
      await expect(dialog.getByRole('menuitem', { name: '下载文件' })).toBeVisible();
      await page.keyboard.press('Escape');
    } else await expect(download).toBeVisible();
    const title = dialog.locator('.file-preview-header h2');
    await expect(title).toHaveText(name);
    const titleBounds = (await title.boundingBox())!;
    const icon = close.locator('[data-mar-icon="close"]');
    const iconBounds = (await icon.boundingBox())!;
    expect(titleBounds.y + titleBounds.height / 2).toBeCloseTo(
      iconBounds.y + iconBounds.height / 2,
      0
    );
    expect(titleBounds.x + titleBounds.width).toBeLessThan(
      (await (width === 390 ? close : original).boundingBox())!.x
    );
    await expect(dialog.locator('.file-preview-surface')).toBeVisible();
    const size = '18px';
    await expect(icon).toHaveCSS('width', size);
    await expect(icon).toHaveCSS('height', size);
    await page.mouse.move(0, 0);
    await dialog.screenshot({
      path: info.outputPath('original-button.png'),
      animations: 'disabled'
    });
    if (width < 768) {
      await close.focus();
      await page.keyboard.press('Tab');
    } else {
      await dialog.getByRole('button', { name: '放大', exact: true }).focus();
      await page.keyboard.press('Shift+Tab');
    }
    await expect(original).toBeFocused();
    await expect(original).toHaveCSS('outline-style', 'solid');
    await original.press('Enter');
    await expect(original).toHaveCount(0);
    await expect(dialog.locator('img')).toBeVisible();
    expect(
      await dialog.locator('img').evaluate((element: HTMLImageElement) => element.naturalWidth)
    ).toBe(3600);
    await page.keyboard.press('Tab');
    await close.focus();
    await expect(close).toBeFocused();
    await expect(close).toHaveCSS('outline-style', 'solid');
    await close.press('Enter');
    await expect(dialog).toHaveCount(0);
  });
}

test('closing during transfer cannot allocate or restore a late preview', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-image-loading.html`);
  await page.locator('.conversation-user-image').click();
  await expect.poll(() => halfSent).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  finishTransfer();
  expect(
    await page.evaluate(
      () => (window as unknown as { previewObjectUrls: Set<string> }).previewObjectUrls.size
    )
  ).toBe(0);
  await page.evaluate(() => {
    (window as unknown as { imageDecodeState: { block: boolean } }).imageDecodeState.block = false;
  });
  await page.getByRole('button', { name: 'Second image', exact: true }).click();
  await expect(page.getByRole('dialog').locator('img')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { previewObjectUrls: Set<string> }).previewObjectUrls.size
      )
    )
    .toBe(0);
});
