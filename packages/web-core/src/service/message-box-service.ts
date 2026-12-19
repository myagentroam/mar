import { createApp, type VNode } from 'vue';
import MarMessageBoxView from '../view/overlays/MarMessageBoxView.vue';

export { useMessageBoxSignal } from './message-box-lifetime.js';

export interface MarMessageBoxOptions {
  confirmButtonText?: string;
  cancelButtonText?: string;
  customClass?: string;
  inputType?: 'text' | 'password';
  inputValue?: string;
  inputPlaceholder?: string;
  inputAriaLabel?: string;
  inputPattern?: RegExp;
  inputErrorMessage?: string;
  inputValidator?: (value: string) => boolean | string | undefined;
  signal?: AbortSignal;
  /** Confirm stays open until the write resolves. A rejection leaves the action retryable. */
  submit?: (deadline: AbortSignal) => Promise<void>;
  submitError?: (cause: unknown) => string;
  /** Keep a child modal inside its overlay owner for outside-dismiss and focus ancestry. */
  mountTarget?: HTMLElement | undefined;
}

export interface MarConfirmOptions extends MarMessageBoxOptions {
  type?: 'danger';
}

export interface MarAlertOptions extends MarMessageBoxOptions {
  type?: 'info' | 'success' | 'warning' | 'error';
}

export type MarMessageBoxVariant = 'alert' | 'confirm' | 'prompt';
export type MarMessageBoxAction = 'confirm' | 'cancel' | 'close';
type Message = string | VNode;
const dismissals = new Set<() => void>();
let sequence = 0;

/** Mounts each independent request once and settles it exactly once after its UI is removed. */
function open(
  variant: MarMessageBoxVariant,
  message: Message,
  title: string,
  options: MarConfirmOptions | MarAlertOptions = {}
) {
  return new Promise<{ value: string; action: 'confirm' }>((resolve, reject) => {
    if (options.signal?.aborted) return reject('cancel');
    const host = document.createElement('div');
    (options.mountTarget ?? document.body).append(host);
    let finished = false;

    function finish(action: MarMessageBoxAction, value = '') {
      if (finished) return;
      finished = true;
      dismissals.delete(dismiss);
      options.signal?.removeEventListener('abort', dismiss);
      queueMicrotask(() => {
        app.unmount();
        host.remove();
        if (action === 'confirm') resolve({ value, action });
        else reject('cancel');
      });
    }

    function dismiss() {
      finish('close');
    }

    dismissals.add(dismiss);
    const app = createApp(MarMessageBoxView, {
      message,
      title,
      options,
      variant,
      onFinish: finish
    });
    app.config.idPrefix = `mar-message-box-${++sequence}`;
    try {
      app.mount(host);
      options.signal?.addEventListener('abort', dismiss, { once: true });
    } catch (error) {
      dismissals.delete(dismiss);
      host.remove();
      reject(error);
    }
  });
}

export const MarMessageBox = {
  async alert(message: Message, title: string, options?: MarAlertOptions) {
    await open('alert', message, title, options);
    return 'confirm' as const;
  },
  async confirm(message: Message, title: string, options?: MarConfirmOptions) {
    await open('confirm', message, title, options);
    return 'confirm' as const;
  },
  prompt(message: Message, title: string, options?: MarMessageBoxOptions) {
    return open('prompt', message, title, options);
  },
  close() {
    for (const dismiss of [...dismissals].reverse()) dismiss();
  }
};
