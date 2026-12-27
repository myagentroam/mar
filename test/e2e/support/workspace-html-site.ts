import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
export async function mockWorkspaceSite(page: Page) {
  const grants: string[] = [];
  await page
    .context()
    .route('**/workspaces/*/preview-links', (route) =>
      route.fulfill({ json: { ticket: 'a'.repeat(64) } })
    );
  const bridge = await readFile(
    'packages/web-core/src/view/workspace/html-frame-bridge.js',
    'utf8'
  );
  const pattern = '**/workspaces/*/html-preview/**';
  await page.route(pattern, async (route) => {
    grants.push(
      new URL(route.request().url()).pathname.split('/html-preview/')[0]!.split('/').at(-1)!
    );
    await route.fallback();
  });
  await page.context().route(pattern, async (route) => {
    const { pathname } = new URL(route.request().url());
    const [base, path] = pathname.split('/html-preview/');
    const workspaceId = base!.split('/').at(-1)!;
    const url = new URL('/workspace-site/' + workspaceId + '/' + path, route.request().url());
    await page.context().route(
      url.href,
      (r) =>
        r.fulfill({
          contentType: 'text/html',
          body: `<script>${bridge}</script><title>${path}</title><h1>saved ${workspaceId}</h1><a href="details.html">Details</a>`
        }),
      { times: 1 }
    );
    return route.fulfill({
      contentType: 'text/html',
      body: `<iframe title="preview" sandbox="allow-scripts" src="${url.href}"></iframe>`
    });
  });
  return grants;
}

/** Serve the same two frame levels as a real path navigation. */
export async function mockSiteShell(
  page: Page,
  resource: string | ((path: string) => string),
  context = false
) {
  const bridge = await readFile(
    'packages/web-core/src/view/workspace/html-frame-bridge.js',
    'utf8'
  );
  const owner = context ? page.context() : page;
  await owner.route('**/workspaces/*/html-preview/**', async (route) => {
    const path = decodeURIComponent(
      new URL(route.request().url()).pathname.split('/html-preview/')[1]!
    );
    const src =
      typeof resource === 'string' ? new URL(resource, route.request().url()).href : resource(path);
    return route.fulfill({
      contentType: 'text/html',
      body: `<style>body{margin:0}iframe{width:100vw;height:100vh;border:none}</style><iframe sandbox="allow-scripts" src="${src}"></iframe>`
    });
  });
  return bridge;
}
