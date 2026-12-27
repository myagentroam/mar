import { test, expect } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
// @test-covers packages/web-core/src/service/preview-link.ts
// @test-covers packages/web-core/src/view/workspace/StandaloneFilePreviewPage.vue
for (const mode of ['browser', 'standalone'])
  test(
    mode +
      ': copied HTML and Markdown link renders without credentials and fails closed after expiry',
    async ({ page, browser }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/standalone-preview.html');
      const recipient = await browser.newContext();
      try {
        const base =
          fixture.url +
          'standalone-preview.html?standaloneFile=1&markdownPreview=1&nodeId=n&workspaceId=w&path=note.md';
        let ticket = 'a'.repeat(64);
        if (mode === 'standalone')
          await page.addInitScript(() => {
            const original = window.matchMedia.bind(window);
            window.matchMedia = (query) =>
              query === '(display-mode: standalone)' ? original('all') : original(query);
          });
        await page.goto(fixture.url + 'standalone-preview.html');
        await page.route('**/api/nodes/n/workspaces/w/preview-links', (r) =>
          r.fulfill({ json: { ticket } })
        );
        await page.evaluate(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture'));
        await page.context().route('**/api/nodes/n/workspaces/w/markdown-preview/note.md?*', (r) =>
          r.fulfill({
            body:
              '# ' +
              (new URL(r.request().url()).searchParams.get('__mar_preview')?.startsWith('a')
                ? 'First'
                : 'Second')
          })
        );
        const opening = page.waitForEvent('popup', { timeout: 5000 });
        await page.evaluate(async (url) => {
          const src = '/packages/web-core/src/service/standalone-file-window-service.ts';
          const api = await import(src);
          const files = api.createStandaloneFileWindowService();
          Object.assign(window, {
            openTemporary: () =>
              files.open(url + '&source=conversation&conversationId=w&fileId=attachment'),
            openAgain: () => files.open(url)
          });
          files.open(url);
        }, base);
        const popup = await opening;
        await popup.waitForURL((url) => url.hash === '#preview=' + ticket, { timeout: 5000 });
        const copy = await recipient.newPage();
        let expired = false;
        await copy.route('**/api/nodes/n/workspaces/w/markdown-preview/note.md?*', (r) =>
          r.fulfill(expired ? { status: 403 } : { body: '# Saved version' })
        );
        await copy.goto(popup.url());
        await expect(copy.getByRole('heading', { name: 'Saved version' })).toBeVisible();
        await expect(popup.getByRole('heading', { name: 'First' })).toBeVisible();
        ticket = 'b'.repeat(64);
        await page.evaluate(() => {
          (window as Window & { openAgain?: () => void }).openAgain?.();
        });
        await expect(popup.getByRole('heading', { name: 'Second' })).toBeVisible({ timeout: 3500 });
        const temporaryOpened = page.waitForEvent('popup', { timeout: 3000 });
        await page.evaluate(() =>
          (window as Window & { openTemporary?: () => void }).openTemporary?.()
        );
        const temporary = await temporaryOpened;
        await temporary.waitForURL((url) => url.searchParams.has('fileId'));
        expect(popup.url()).toContain('#preview=' + ticket);
        const openingSite = page.waitForEvent('popup');
        await page.evaluate(
          async (url) => {
            const src = '/packages/web-core/src/service/standalone-file-window-service.ts';
            const api = await import(src);
            api.createStandaloneFileWindowService().openNew(url);
          },
          base.replace('markdownPreview', 'htmlPreview').replace('note.md', 'index.html')
        );
        const site = await openingSite;
        await site.waitForURL((url) => url.hash === '#preview=' + ticket, { timeout: 5000 });
        const other = await recipient.newPage();
        await other.route('**/api/nodes/n/workspaces/w/html-preview/index.html?*', (route) => {
          expect(new URL(route.request().url()).searchParams.get('__mar_preview')).toBe(ticket);
          return route.fulfill({
            contentType: 'text/html',
            body: '<iframe srcdoc="<h1>Published</h1>"></iframe>'
          });
        });
        await other.goto(site.url());
        await expect(
          other
            .frameLocator('iframe')
            .frameLocator('iframe')
            .getByRole('heading', { name: 'Published' })
        ).toBeVisible();
        const chat = await recipient.newPage();
        await chat.route('**/api/nodes/n/conversations/w/markdown-preview/docs/note.md?*', (r) =>
          r.fulfill({ body: '![Chart](chart.png)' })
        );
        await chat.route('**/api/nodes/n/conversations/w/markdown-preview/**/chart.png?*', (r) =>
          r.fulfill({ status: 204 })
        );
        const image = chat.waitForRequest((req) => req.url().includes('/chart.png?'), {
          timeout: 4000
        });
        await chat.goto(
          base.replace(
            'path=note.md',
            'path=/workspace/output/docs/note.md&source=conversation&conversationId=w&logicalPath=/workspace/files/docs/note.md'
          ) +
            '#preview=' +
            ticket
        );
        expect(new URL((await image).url()).pathname).toBe(
          '/api/nodes/n/conversations/w/markdown-preview/docs/chart.png'
        );
        expired = true;
        await copy.reload();
        await expect(copy.locator('.standalone-error')).toBeVisible();
      } finally {
        await recipient.close();
        await fixture.close();
      }
    }
  );
