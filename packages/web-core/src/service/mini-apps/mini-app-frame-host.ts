import { watch } from 'vue';
import { paletteRevision } from '../theme-preference-service.js';
import themeCss from '@myagentroam/mar-ui/theme.css?inline';
import { miniAppTheme } from './mini-app-theme.js';
import { ApiError } from '../../util/api-error.js';
import type { createMiniAppLocalStorage } from './mini-app-local-storage.js';
interface MiniAppFrameOptions {
  onReady?: (() => void) | undefined;
  remote?: (method: string, key: string, value: Record<string, unknown>) => Promise<unknown>;
  dismiss?: (() => void) | undefined;
  feedback?: (kind: string, value: unknown, signal: AbortSignal) => Promise<unknown>;
  open?: (value: unknown) => { status: string };
  context?: { surface: string; mode: string; apiRevision: number };
  entry: string;
  bridgeId: string;
  title: string;
  local: ReturnType<ReturnType<typeof createMiniAppLocalStorage>['open']>;
  onFailure: (code: string) => void;
}

/** Owns one admitted document and the sole port it may use. Close drains the
 * ordered port; revocation instead invalidates the handle synchronously. */
export function mountMiniAppFrame(container: HTMLElement, options: MiniAppFrameOptions) {
  const lifetime = new AbortController();
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.title = options.title;
  // Keep the host surface visible until the sandbox has applied its initial palette.
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  // A theme acknowledgement can arrive before the entry module has even loaded.
  let loaded = false;
  let themed = false;
  function reveal() {
    if (lifetime.signal.aborted || frame.style.visibility !== 'hidden') return;
    clearTimeout(revealTimer);
    frame.style.removeProperty('visibility');
    options.onReady?.();
  }
  frame.style.visibility = 'hidden';
  frame.addEventListener(
    'load',
    () => {
      loaded = true;
      if (themed) reveal();
      // Older SDKs may never acknowledge appearance.
      else if (frame.style.visibility === 'hidden') revealTimer = setTimeout(reveal, 1000);
    },
    { once: true, signal: lifetime.signal }
  );
  let port: MessagePort | undefined,
    closed = false,
    closing = false,
    leaveMounted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = Promise.withResolvers<void>();
  const observer = new MutationObserver(() =>
    port?.postMessage({ type: 'appearance', ...miniAppTheme() })
  );
  const stopColors = watch(paletteRevision, () =>
    port?.postMessage({ type: 'appearance', ...miniAppTheme() })
  );
  function dispose() {
    stopColors();
    observer.disconnect();
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearTimeout(revealTimer);
    clearTimeout(timer);
    window.removeEventListener('message', connect);
    port?.close();
    options.local.close();
    // A fading widget owns removal of its inert DOM, never the lifetime of its port.
    if (!leaveMounted) frame.remove();
    finished.resolve();
  }
  function connect(event: MessageEvent) {
    if (
      event.source !== frame.contentWindow ||
      event.origin !== 'null' ||
      event.data?.type !== 'mini-app-ready' ||
      event.data.bridgeId !== options.bridgeId ||
      event.ports.length !== 1
    )
      return;
    window.removeEventListener('message', connect);
    port = event.ports[0]!;
    // Install the shared stylesheet once, including for plain HTML without mar:ui.
    port.postMessage({ type: 'appearance', themeCss, ...miniAppTheme() });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang']
    });
    port.onmessage = ({ data }) => {
      if (closed || !data) return;
      if (data.type === 'appearance-applied') {
        if (themed || closing) return;
        themed = true;
        if (loaded || !options.onReady) reveal();
        // Prefer load for entry modules, but a pending image must not block a themed widget.
        else revealTimer = setTimeout(reveal, 1000);
        return;
      }
      if (closing && data.type === 'closed') {
        dispose();
        return;
      }
      if (data.type === 'dismiss') {
        if (!closing && document.activeElement === frame) options.dismiss?.();
        return;
      }
      const { id, method, key, value } = data;
      if (!Number.isSafeInteger(id)) return;
      try {
        if (!closing && method === 'open' && options.open) {
          port?.postMessage({ id, result: options.open(value) });
          return;
        }
        if (
          !closing &&
          method === 'ui' &&
          options.context?.surface === 'widget' &&
          options.feedback
        ) {
          void options.feedback(key, value, lifetime.signal).then(
            (result) => port?.postMessage({ id, result }),
            (error) =>
              port?.postMessage({
                id,
                code: ['UI_BUSY', 'UI_INVALID_OPTIONS'].includes(error.message)
                  ? error.message
                  : 'UI_UNAVAILABLE'
              })
          );
          return;
        }
        if (
          !closing &&
          options.remote &&
          typeof method === 'string' &&
          (method.startsWith('store.') ||
            method === 'agent.send' ||
            method === 'agent.get' ||
            method === 'config.get')
        ) {
          void options.remote(method, key, value).then(
            (result) => {
              if (!closed) port?.postMessage({ id, result });
            },
            (error) => {
              if (!closed)
                port?.postMessage(
                  error instanceof ApiError
                    ? {
                        id,
                        code: error.code,
                        message: error.message,
                        parameters: error.parameters,
                        requestId: error.requestId
                      }
                    : { id, code: 'REQUEST_FAILED' }
                );
            }
          );
          return;
        }
        let result: unknown;
        switch (method) {
          case 'context.get': {
            const { theme, locale } = miniAppTheme();
            result = { ...options.context, theme, locale };
            break;
          }
          case 'local.get':
            result = options.local.get(key);
            break;
          case 'local.set':
            options.local.set(key, value);
            break;
          case 'local.delete':
            options.local.delete(key);
            break;
          default:
            throw Error('UNSUPPORTED_OPERATION');
        }
        port?.postMessage({ id, result });
      } catch (error) {
        const code = error instanceof Error ? error.message : 'LOCAL_WRITE_FAILED';
        port?.postMessage({ id, code });
        if (code === 'LOCAL_WRITE_FAILED') options.onFailure(code);
      }
    };
    if (closing) port.postMessage({ type: 'close' });
  }
  window.addEventListener('message', connect);
  frame.src = options.entry;
  container.append(frame);
  return {
    revoke() {
      leaveMounted = false;
      dispose();
    },
    navigate(path: string) {
      if (!closed && !closing) port?.postMessage({ type: 'navigate', path });
    },
    notify(event: unknown) {
      if (!closed && !closing) port?.postMessage({ type: 'store', event });
    },
    close({ retainForExit = false } = {}) {
      if (!closed && !closing) {
        closing = true;
        leaveMounted = retainForExit;
        if (leaveMounted) frame.inert = true;
        else frame.hidden = true;
        // An unopened widget has no interactive editor or connected SDK to flush.
        if (options.onReady && !port && frame.style.visibility === 'hidden') {
          dispose();
          return finished.promise;
        }
        lifetime.abort();
        clearTimeout(revealTimer);
        port?.postMessage({ type: 'close' });
        timer = setTimeout(() => {
          dispose();
          options.onFailure('HANDOFF_UNCONFIRMED');
        }, 2000);
      }
      return finished.promise;
    }
  };
}
