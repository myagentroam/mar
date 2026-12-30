import type { createMiniAppLiveClient, MiniAppStoreChange } from './mini-app-live-client.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import type { ExtensionTarget } from './extension-host.js';

type Options = Record<string, unknown>;
// Only the transport differs between the sandbox bridge and an extension instance.
export function createStoreClient(
  request: (suffix: string, init?: RequestInit) => Promise<unknown>
) {
  function keyPath(key: string) {
    if (typeof key !== 'string') throw Error('INVALID_KEY');
    return '?key=' + encodeURIComponent(key);
  }
  function post(action: string, input?: unknown) {
    return request('', { method: 'POST', body: JSON.stringify({ action, input }) });
  }
  return {
    collection: (name: string) => ({
      define: (spec: Options) => post('define', { ...spec, name }),
      query: (query: Options) => post('query', { ...query, name })
    }),
    usage: () => post('usage'),
    changes: (query: unknown) => post('changes', query),
    getMany: (keys: unknown) => post('getMany', keys),
    batch: (ops: unknown) => post('batch', ops),
    get: (key: string) => request(keyPath(key)),
    list(prefix = '', options: Options = {}) {
      const params = new URLSearchParams({ prefix });
      for (const name of ['order', 'limit', 'cursor', 'includeValues', 'projection'])
        if (options[name] != null) params.set(name, String(options[name]));
      return request('?' + params);
    },
    set: (key: string, value: unknown, { ifRevision }: Options) =>
      request(keyPath(key), { method: 'PUT', body: JSON.stringify({ ifRevision, value }) }),
    delete: (key: string, { ifRevision }: Options) =>
      request(keyPath(key), { method: 'DELETE', body: JSON.stringify({ ifRevision }) })
  };
}

export function extensionStore(
  http: Pick<WorkbenchHttpService, 'request'>,
  live: ReturnType<typeof createMiniAppLiveClient>,
  base: string,
  target: ExtensionTarget,
  signal: AbortSignal
) {
  const store = createStoreClient((suffix, init) => {
    signal.throwIfAborted();
    return http.request(base + suffix, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])
    });
  });
  return {
    ...store,
    watch(
      prefix: string,
      listener: (event: Exclude<MiniAppStoreChange, { type: 'receipt' }>) => void
    ) {
      signal.throwIfAborted();
      let active = true;
      const receive = (event: MiniAppStoreChange) => {
        if (
          active &&
          (event.type === 'resync' || (event.type === 'change' && event.key.startsWith(prefix)))
        ) {
          try {
            listener(event);
          } catch (error) {
            console.error(error);
          }
        }
      };
      const off = live.subscribe(target.appId, receive);
      function stop() {
        if (!active) return;
        active = false;
        off();
        signal.removeEventListener('abort', stop);
      }
      signal.addEventListener('abort', stop, { once: true });
      queueMicrotask(() => receive({ type: 'resync' }));
      return stop;
    }
  };
}
