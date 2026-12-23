import { createApp, shallowRef } from 'vue';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import en from '@myagentroam/mar-ui/locale/en';
import zh from '@myagentroam/mar-ui/locale/zh-cn';
import MiniAppFeedback from './MiniAppFeedback.vue';
export interface MiniAppFeedbackOptions {
  title?: string;
  message?: string;
  actions?: { id: string; label: string; tone?: string }[];
  value?: string;
  placeholder?: string;
  maxLength?: number;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  tone?: 'info' | 'warning' | 'success' | 'error';
}
let modal = false;
/** Only plain data crosses the frame. The caller supplies the trusted source and lifetime. */
export async function presentMiniAppFeedback(
  kind: string,
  options: MiniAppFeedbackOptions,
  source: string,
  signal: AbortSignal,
  owner: HTMLElement = document.body
) {
  const toast = kind === 'toast';
  const actions = options?.actions;
  if (
    !['confirm', 'prompt', 'dialog', 'actionSheet', 'toast'].includes(kind) ||
    !options ||
    typeof options !== 'object' ||
    ['title', 'message', 'value', 'placeholder', 'confirmText', 'cancelText'].some(
      (k) => Object.hasOwn(options, k) && typeof Reflect.get(options, k) !== 'string'
    ) ||
    (kind !== 'actionSheet' && !toast && !options.title) ||
    (kind !== 'actionSheet' && kind !== 'prompt' && !options.message) ||
    (options.tone !== undefined &&
      !['info', 'warning', 'success', 'error'].includes(options.tone)) ||
    (options.maxLength !== undefined &&
      (!Number.isSafeInteger(options.maxLength) || options.maxLength < 1)) ||
    ((kind === 'actionSheet' || actions !== undefined) &&
      (!Array.isArray(actions) ||
        !actions.length ||
        actions.length > (kind === 'actionSheet' ? 20 : 3) ||
        actions.some(
          (a) => typeof a?.id !== 'string' || !a.id || typeof a.label !== 'string' || !a.label
        ) ||
        new Set(actions.map((a) => a.id)).size !== actions.length))
  )
    throw Error('UI_INVALID_OPTIONS');
  const cancel = kind === 'confirm' ? false : null;
  if (signal.aborted || document.hidden) return cancel;
  if (!toast && modal) throw Error('UI_BUSY');
  if (!toast) modal = true;
  const host = document.createElement('div');
  (toast ? document.body : owner).append(host);
  // Keep the native dialog cancellation, but do not dismiss its owning popover.
  if (!toast)
    host.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') event.stopPropagation();
    });
  const done = Promise.withResolvers<unknown>();
  const abort = () => done.resolve(cancel);
  const app = createApp(MiniAppFeedback, { kind, options, source, onFinish: done.resolve });
  app.provide(marUiLocaleKey, shallowRef(document.documentElement.lang.startsWith('zh') ? zh : en));
  signal.addEventListener('abort', abort, { once: true });
  try {
    app.mount(host);
    return await done.promise;
  } finally {
    signal.removeEventListener('abort', abort);
    app.unmount();
    host.remove();
    if (!toast) modal = false;
  }
}
