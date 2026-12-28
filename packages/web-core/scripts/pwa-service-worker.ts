import { PrecacheController } from 'workbox-precaching';
import 'mar-legacy-worker-handlers';

declare const __MAR_BUILD_ID__: string;
declare const __MAR_BUILD_VERSION__: string;
declare const __MAR_PRECACHE_MANIFEST__: Array<{ url: string; revision: string | null }>;

const worker = self as unknown as ServiceWorkerGlobalScope;
const cacheName = 'mar-static-precache';
const controller = new PrecacheController({ cacheName });
const manifest = __MAR_PRECACHE_MANIFEST__;
controller.addToCacheList(manifest);
const updateSourceIds = new Set<string>();
let activationRequest: Promise<void> | undefined;

// Chromium can leave the worker waiting if skipWaiting races with the reload
// that requested it. Give that navigation a short handoff window in the new
// worker, so this also works when the requesting page runs the previous build.
const ACTIVATION_HANDOFF_MS = 100;

async function hasEntry(): Promise<boolean> {
  const key = controller.getCacheKeyForURL(new URL('/index.html', worker.location.origin).href);
  return key !== undefined && Boolean(await (await caches.open(cacheName)).match(key));
}

worker.addEventListener('install', (event) => {
  event.waitUntil(controller.install(event));
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await controller.activate(event);
      await worker.clients.claim();
      if (updateSourceIds.size === 0) return;
      const clients = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        const url = new URL(client.url);
        if (
          !updateSourceIds.has(client.id) &&
          url.origin === worker.location.origin &&
          (['/', '/index.html', '/console'].includes(url.pathname) ||
            url.pathname.startsWith('/console/'))
        ) {
          // Navigation fetches must not wait on their own activation event.
          void client.navigate(client.url).catch(() => undefined);
        }
      }
    })()
  );
});

function currentUrl(request: Request): string | undefined {
  const url = new URL(request.url);
  if (url.origin !== worker.location.origin || request.method !== 'GET') return undefined;
  if (url.pathname.startsWith('/__mar_direct_download__/')) return undefined;
  if (url.pathname === '/docs' || url.pathname.startsWith('/docs/')) return undefined;
  if (url.pathname.startsWith('/api/')) return undefined;
  if (request.mode === 'navigate') {
    if (
      url.pathname === '/' ||
      url.pathname === '/index.html' ||
      url.pathname === '/console' ||
      (url.pathname.startsWith('/console/') && !url.pathname.split('/').at(-1)?.includes('.'))
    )
      return new URL('/index.html', url.origin).href;
    const exact = new URL(url.pathname, url.origin).href;
    return url.search === '' && controller.getCacheKeyForURL(exact) !== undefined
      ? exact
      : undefined;
  }
  if (
    url.search !== '' &&
    !(
      ['/favicon.ico', '/icons/app-icon-192.png', '/icons/app-icon-512.png'].includes(
        url.pathname
      ) && /^\?v=[^&]+$/.test(url.search)
    )
  )
    return undefined;
  url.search = '';
  url.hash = '';
  return url.href;
}

worker.addEventListener('fetch', (event) => {
  const url = currentUrl(event.request);
  if (url === undefined || controller.getCacheKeyForURL(url) === undefined) return;
  event.respondWith(
    (async () => {
      return (await controller.matchPrecache(url)) ?? fetch(event.request);
    })()
  );
});

worker.addEventListener('message', (event) => {
  const data: unknown = event.data;
  const port = event.ports[0];
  if (port === undefined || typeof data !== 'object' || data === null) return;
  const message = data as Record<string, unknown>;
  if (message.type !== 'MAR_PWA_STATUS' && message.type !== 'MAR_PWA_APPLY') return;
  event.waitUntil(
    (async () => {
      const sourceId = event.source && 'id' in event.source ? event.source.id : undefined;
      const source = sourceId === undefined ? undefined : await worker.clients.get(sourceId);
      if (source === undefined || new URL(source.url).origin !== worker.location.origin) return;
      if (message.type === 'MAR_PWA_STATUS') {
        port.postMessage({
          buildId: __MAR_BUILD_ID__,
          version: __MAR_BUILD_VERSION__,
          // An already-open Console can still expect the previous status shape.
          supported: true,
          degraded: false,
          entry: await hasEntry()
        });
        return;
      }
      if (!(await hasEntry())) {
        port.postMessage({ applied: false, reason: 'UNAVAILABLE' });
      } else {
        // Requesting pages reload themselves after controllerchange. Coalesce
        // requests during the handoff without navigating those pages twice.
        // A prior attempt may have timed out in another window. Only callers
        // sharing this handoff can still be expected to reload themselves.
        if (!activationRequest) updateSourceIds.clear();
        updateSourceIds.add(source.id);
        activationRequest ??= new Promise<void>((resolve) =>
          setTimeout(resolve, ACTIVATION_HANDOFF_MS)
        )
          .then(() => worker.skipWaiting())
          .finally(() => {
            // Coalesce only in-flight requests. A completed attempt may leave us waiting.
            activationRequest = undefined;
          });
        port.postMessage({ applied: true });
        await activationRequest;
      }
    })()
  );
});
