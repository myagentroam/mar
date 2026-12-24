import { readFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { json } from './web-console-api.js';

/** UI journeys mock only the grant and site HTTP responses. The real Node
 * journey covers resource resolution, Watch events and ticket invalidation. */
export async function mockWorkspaceSite(page: Page) {
  const grants: string[] = [];
  const bridge = await readFile(
    'packages/web-core/src/view/workspace/html-frame-bridge.js',
    'utf8'
  );
  await page.route('**/workspaces/*/html-preview', async (route) => {
    const request = route.request();
    const { action, path, watchId, workbenchConnectionId, previewId } = request.postDataJSON();
    if (action === 'close') return route.fulfill({ status: 204 });
    expect(watchId).toBeTruthy();
    expect(workbenchConnectionId).toBeTruthy();
    const workspaceId = new URL(request.url()).pathname.split('/').at(-2)!;
    grants.push(workspaceId);
    const url = new URL(`/workspace-site/${previewId}/frame`, page.url());
    await page.context().route(url.href, (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: '<iframe sandbox="allow-scripts" src="page"></iframe>'
      })
    );
    await page.context().route(new URL('page', url).href, (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: `<script>${bridge}</script><title>${path}</title><h1>saved ${workspaceId}</h1><a href="details.html">Details</a>`
      })
    );
    return json(route, { url: url.href });
  });
  return grants;
}
