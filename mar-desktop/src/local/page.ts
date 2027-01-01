import type { ShortcutApproval } from '../main/app-shortcuts.ts';
import { renderHostActions } from './host-actions.ts';
import { tooltips } from './tooltips.ts';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarButton } from '@myagentroam/mar-ui/button';
import { createApp, h, nextTick, shallowRef, type VNode } from 'vue';
import { MarTooltip } from '@myagentroam/mar-ui/tooltip';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import en from '@myagentroam/mar-ui/locale/en';
import zh from '@myagentroam/mar-ui/locale/zh-cn';
import { serverHistory } from './history.ts';
import type { NodeConfirmation } from '../local-node.ts';
import { nodeLabels } from '../node-labels.ts';
import { renderNodes, type NodeHost } from './nodes.ts';
import type { Messages } from '../messages.ts';
import { localColorProperties, type Palette } from '../main/policy.ts';
import type { Entry } from '../download-entry.ts';
declare const CLOSE_ICON: string;
declare const FOLDER_ICON: string;
declare const DOCUMENT_ICON: string;
export interface LocalState {
  locale: keyof typeof nodeLabels;
  version?: string;
  t: Messages;
  address: string;
  failed: boolean;
  colors?: Palette;
  recent?: string[];
  useDownloadsFolder?: boolean;
  entries: Entry[];
  keyDetails?: ShortcutApproval;
}
const host = (
  window as Window & {
    localDesktop?: NodeHost & {
      onPalette(fn: (colors?: Palette) => void): void;
      showNodes?(): void;
      whenAttached(): Promise<void>;
      historyHeight(height: number): void;
      forget(value: string): Promise<string[]>;
      init(): Promise<LocalState>;
      connect(value: string): Promise<keyof Messages | undefined>;
      allowPermission(): void;
      dismiss(): void;
      useDownloadsFolder(value: boolean): void;
      hideDownloads(): void;
      onVisibility(change: (visible: boolean, limit?: number) => void): void;
      height(value: number): void;
      icon(id: number): Promise<string | undefined>;
      action(id: number, action: string): Promise<boolean>;
      listen(fn: (s: LocalState) => void): void;
    };
  }
).localDesktop!;
const status = document.querySelector<HTMLElement>(
  location.hash === '#downloads' ? '#status' : '#connection-status'
)!;
function size(bytes: number) {
  const power = Math.min(3, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)));
  return (bytes / 1024 ** power).toFixed(power ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB'][power];
}
const system = matchMedia('(prefers-color-scheme: dark)');
function applyTheme(colors?: Palette) {
  const root = document.documentElement;
  root.toggleAttribute('data-host-palette', !!colors);
  // Clear overrides missing from the next palette, including on legacy hosts and disconnect.
  for (const key of localColorProperties) root.style.setProperty(key, colors?.ui?.[key] ?? '');
  root.dataset.theme = (colors?.dark ?? system.matches) ? 'dark' : '';
  for (const [key, value] of Object.entries({
    'bg-page': colors?.page,
    'bg-panel': colors?.panel,
    'overlay-surface': colors?.panel,
    'text-primary': colors?.text,
    'control-primary-bg': colors?.accent
  }))
    root.style.setProperty('--mar-ui-' + key, value ?? '');
}
async function start() {
  // Subscribe before requesting the snapshot so a fast completion cannot be lost.
  let pending: LocalState | undefined;
  let onUpdate = (value: LocalState) => {
    pending = value;
  };
  if (location.hash === '#downloads') {
    host.listen((value) => onUpdate(value));
    const panel = document.querySelector('main')!;
    document.body.classList.add('download-layer');
    async function hide() {
      if (panel.inert) return;
      tooltips.close();
      panel.inert = true;
      panel.classList.add('leaving');
      // No animation exists under reduced motion. Cancellation also releases the view.
      await Promise.allSettled(panel.getAnimations().map((animation) => animation.finished));
      host.dismiss();
    }
    host.onVisibility((visible, limit) => {
      if (!visible) return void hide();
      panel.style.maxHeight = limit + 'px';
      panel.classList.add('shown');
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') host.hideDownloads();
    });
  }
  let palette: Palette | undefined;
  let received = false;
  host.onPalette((colors) => {
    received = true;
    palette = colors;
    applyTheme(colors);
  });
  const state = await host.init();
  const { t, address, failed } = state;
  document.documentElement.lang = state.locale;
  if (!received) palette = state.colors;
  applyTheme(palette);
  system.addEventListener('change', () => applyTheme(palette));
  const embedded = location.search === '?embedded';
  const main = document.querySelector('main')!;
  const open = shallowRef(false);
  function cancel() {
    if (embedded) open.value = false;
    else window.close();
  }
  const title = shallowRef(location.hash === '#nodes' ? nodeLabels[state.locale].title : t.change);
  const submitText = shallowRef(failed ? t.retry : t.connect);
  const submitting = shallowRef(false);
  const footer = shallowRef<() => VNode[]>(() => []);
  function connectionActions() {
    return [
      h(MarButton, { id: 'cancel', onClick: cancel }, () => t.cancel),
      h(
        MarButton,
        { nativeType: 'submit', form: 'setup', type: 'primary', disabled: submitting.value },
        () => submitText.value
      )
    ];
  }
  if (embedded && location.hash !== '#downloads') {
    const nodes = location.hash === '#nodes';
    main.querySelector('footer')!.remove();
    main.querySelector('h1')!.remove();
    if (location.hash === '#permission') {
      title.value = state.keyDetails ? t.confirmKey : t.notify;
      if (state.keyDetails) {
        main.className = 'shortcut-approval';
        main.replaceChildren();
        for (const [field, caption] of [
          ['server', t.server],
          ['account', t.keyAccount],
          ['name', t.keyApp],
          ['id', t.keyAppId],
          ['key', t.keyLabel]
        ] as const) {
          const label = document.createElement('span');
          label.textContent = caption;
          const value = document.createElement('bdi');
          value.textContent = state.keyDetails[field];
          main.append(label, value);
        }
      } else main.textContent = address;
      footer.value = () => [
        h(MarButton, { autofocus: !!state.keyDetails, onClick: cancel }, () => t.deny),
        h(
          MarButton,
          {
            type: 'primary',
            onClick: () => {
              host.allowPermission();
              cancel();
            }
          },
          () => t.allow
        )
      ];
    } else if (!nodes) footer.value = connectionActions;
    const root = document.createElement('div');
    document.body.append(root);
    const uiLocale = { 'zh-CN': zh, 'en-US': en }[state.locale];
    const cancelAction = shallowRef<{ focus(options?: FocusOptions): void }>();
    const question = shallowRef<NodeConfirmation>();
    let answer: ((value: boolean) => void) | undefined;
    if (nodes)
      host.onNodeConfirm(
        (request) =>
          new Promise<boolean>((resolve) => {
            if (!open.value || question.value) return resolve(false);
            answer = resolve;
            question.value = request;
          })
      );
    function settle(value: boolean) {
      question.value = undefined;
      answer?.(value);
      answer = undefined;
    }
    function confirmation(q: NodeConfirmation) {
      return h(
        MarDialog,
        {
          modelValue: true,
          title: q.title,
          alignCenter: true,
          blockExternalDismiss: true,
          width: 'min(420px, calc(100vw - 32px))',
          'aria-describedby': 'node-confirm-detail',
          onFocus: (options: FocusOptions) => {
            if (q.danger) cancelAction.value?.focus(options);
          },
          'onUpdate:modelValue': (value: boolean) => {
            if (!value) settle(false);
          }
        },
        {
          default: () =>
            h(
              'div',
              { id: 'node-confirm-detail' },
              q.detail.split('\n').map((line) => h('div', line))
            ),
          footer: () => [
            h(
              MarButton,
              { ref: cancelAction, onClick: () => settle(false) },
              () => uiLocale.messageBox.cancel
            ),
            h(
              MarButton,
              { type: q.danger ? 'danger' : 'primary', onClick: () => settle(true) },
              () => q.button
            )
          ]
        }
      );
    }
    const app = createApp(() => [
      h(
        MarDialog,
        {
          modelValue: open.value,
          title: title.value,
          alignCenter: true,
          width: nodes ? 660 : 440,
          'onUpdate:modelValue': (value: boolean) => {
            if (!value) settle(false);
            open.value = value;
          },
          onClosed: () => host.dismiss()
        },
        {
          footer: () => footer.value(),
          default: () =>
            h('div', {
              ref: (el) => {
                if (el instanceof HTMLElement && main.parentElement !== el) el.append(main);
              }
            })
        }
      ),
      question.value ? confirmation(question.value) : null
    ]);
    app.provide(marUiLocaleKey, shallowRef(uiLocale));
    app.mount(root);
    await host.whenAttached();
    // Present the transparent view before MarDialog starts its top-layer animation.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    open.value = true;
    await nextTick();
  }
  main.hidden = false;
  if (location.hash === '#permission') return;
  if (location.hash === '#nodes') {
    return renderNodes(
      host,
      nodeLabels[state.locale],
      { 'zh-CN': zh, 'en-US': en }[state.locale],
      (value) => {
        title.value = value;
      },
      (render) => {
        footer.value = render;
      }
    );
  }
  if (location.hash === '#downloads') {
    const heading = main.querySelector('h1')!;
    heading.textContent = t.downloads;
    const hasHistory = shallowRef(false);
    const actions = document.createElement('span');
    heading.append(actions);
    createApp(() =>
      hasHistory.value
        ? h(
            MarButton,
            {
              text: true,
              class: 'mar-text-action',
              onClick: async () => {
                status.textContent = (await host.action(0, 'clearHistory')) ? '' : t.error;
              }
            },
            () => t.clearHistory
          )
        : null
    ).mount(actions);
    document.title = t.downloads;
    main.classList.add('downloads');
    const section = document.querySelector('section')!;
    section.hidden = false;
    const preference = document.createElement('footer');
    main.append(preference);
    const automatic = shallowRef(state.useDownloadsFolder);
    createApp(() =>
      h(MarCheckbox, {
        label: t.useDownloadsFolder,
        modelValue: automatic.value,
        'onUpdate:modelValue': (value: boolean) => {
          automatic.value = value;
          host.useDownloadsFolder(value);
        }
      })
    ).mount(preference);
    function render({ entries }: LocalState) {
      hasHistory.value = entries.some((entry) => entry.state !== 'progressing');
      const visible = new Set(entries.map((entry) => 'task-' + entry.id));
      for (const row of section.querySelectorAll('article')) if (!visible.has(row.id)) row.remove();
      if (!entries.length) section.textContent = t.empty;
      else if (!section.childElementCount) section.textContent = '';
      for (const entry of entries) {
        const id = 'task-' + entry.id;
        let row = document.getElementById(id);
        if (!row) {
          row = document.createElement('article');
          row.id = id;
          section.prepend(row);
        }
        if (row.dataset.state !== entry.state) {
          row.dataset.state = entry.state;
          const icon = document.createElement('i');
          icon.setAttribute('aria-hidden', 'true');
          icon.style.maskImage = 'url("' + DOCUMENT_ICON + '")';
          void host.icon(entry.id).then(async (src) => {
            if (!src || !icon.isConnected) return;
            const image = new Image(32, 32);
            image.alt = '';
            image.src = src;
            try {
              await image.decode();
              icon.replaceWith(image);
            } catch {
              // Keep the theme-aware fallback on decode failure.
            }
          });
          const text = document.createElement('div');
          const name = document.createElement('strong');
          name.textContent = entry.name;
          tooltips.update(name, { content: entry.name, overflowOnly: true });
          text.append(name, document.createElement('small'));
          row.replaceChildren(icon, text);
          if (entry.state === 'progressing') text.append(document.createElement('progress'));
          const actions: ('cancel' | 'reveal' | 'removeRecord')[] =
            entry.state === 'progressing'
              ? ['cancel']
              : entry.state === 'completed'
                ? ['reveal', 'removeRecord']
                : ['removeRecord'];
          for (const action of actions) {
            const button = document.createElement('button');
            button.className = 'mar-icon-button mar-icon-action';
            tooltips.update(button, { content: t[action], placement: 'top' });
            button.setAttribute('aria-label', t[action] + ' · ' + entry.name);
            const glyph = action === 'reveal' ? FOLDER_ICON : CLOSE_ICON;
            button.style.setProperty('--action-icon', 'url("' + glyph + '")');
            button.onclick = async () => {
              status.textContent = (await host.action(entry.id, action))
                ? ''
                : action === 'reveal'
                  ? t.missing
                  : t.error;
            };
            row.append(button);
          }
        }
        const running = entry.state === 'progressing';
        const stats =
          running && entry.total > 0
            ? size(entry.received) +
              ' / ' +
              size(entry.total) +
              ' · ' +
              Math.floor((100 * entry.received) / entry.total) +
              '%'
            : size(entry.received);
        row.querySelector('small')!.textContent = t[entry.state] + ' · ' + stats;
        const bar = row.querySelector('progress');
        if (bar) {
          bar.setAttribute('aria-label', entry.name);
          if (entry.total > 0) {
            bar.max = entry.total;
            bar.value = entry.received;
          }
        }
      }
    }
    onUpdate = render;
    render(pending ?? state);
    pending = undefined;
    // A detached view may not run ResizeObserver until its first visible frame.
    let height = 0;
    function resize() {
      const next = Math.ceil(main.getBoundingClientRect().height);
      if (height === next) return;
      height = next;
      host.height(height);
    }
    resize();
    new ResizeObserver(resize).observe(main);
    return;
  }
  const form = document.querySelector('form')!;
  if (!embedded) {
    document.getElementById('version')!.textContent = 'v' + state.version;
    createApp(() => [
      h(
        MarButton,
        { text: true, class: 'setup-nodes mar-text-action', onClick: () => host.showNodes?.() },
        () => nodeLabels[state.locale].title
      ),
      ...connectionActions()
    ]).mount(form.querySelector('footer')!);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.isComposing) window.close();
    });
  }
  const intro = document.getElementById('setup-intro')!;
  intro.textContent = t.setupIntro;
  form.hidden = false;
  form.querySelector('label')!.textContent = t.server;
  const hint = address && !failed ? t.switching : '';
  function feedback(message: string, error = false) {
    intro.hidden = !!message;
    input.setAttribute('aria-describedby', message ? status.id : intro.id);
    status.textContent = message;
    status.classList.toggle('error', error);
  }
  const input = serverHistory(form, state, host.forget, host.historyHeight);
  input.focus();
  feedback(failed ? t.failed : hint, failed);
  input.oninput = () => {
    input.setAttribute('aria-invalid', 'false');
    feedback(hint);
    submitText.value = t.connect;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    submitting.value = true;
    feedback(t.busy);
    try {
      const error = await host.connect(input.value);
      feedback(error ? t[error] : hint, !!error);
      if (error === 'invalid') {
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      }
    } catch {
      feedback(t.error, true);
    } finally {
      submitting.value = false;
    }
  };
}
if (location.hash === '#actions') renderHostActions(applyTheme);
else if (location.hash === '#hint') {
  document.body.className = 'host-actions';
  const hint = shallowRef<{ text: string; center: number }>();
  const bridge = window as Window & {
    onCaptionHint?: (fn: (text: string, center: number, colors?: Palette) => void) => void;
  };
  bridge.onCaptionHint!((text, center, colors) => {
    applyTheme(colors);
    hint.value = text ? { text, center } : undefined;
  });
  createApp(() => {
    const value = hint.value;
    return (
      value &&
      h(
        MarTooltip,
        {
          placement: 'bottom',
          anchor: { getBoundingClientRect: () => new DOMRect(value.center - 1, -1, 2, 1) }
        },
        () => value.text
      )
    );
  }).mount(document.body.appendChild(document.createElement('div')));
} else if (location.hash === '#permission') void start().catch(() => host.dismiss());
else void start();
