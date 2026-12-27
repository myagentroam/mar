import { serverHistory } from './history.ts';
import { nodeLabels } from '../node-labels.ts';
import { renderNodes, type NodeHost } from './nodes.ts';
import type { Messages } from '../messages.ts';
import type { Palette } from '../main/policy.ts';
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
  entries: Entry[];
}
const host = (
  window as Window & {
    localDesktop?: NodeHost & {
      onPalette(fn: (colors?: Palette) => void): void;
      showNodes(): void;
      historyHeight(height: number): void;
      forget(value: string): Promise<string[]>;
      init(): Promise<LocalState>;
      connect(value: string): Promise<keyof Messages | undefined>;
      painted(): void;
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
  if (location.hash === '#downloads') host.listen((value) => onUpdate(value));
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
  if (location.hash === '#nodes') {
    return renderNodes(host, nodeLabels[state.locale]);
  }
  if (location.hash === '#downloads') {
    document.querySelector('h1')!.remove();
    document.title = t.downloads;
    document.querySelector('main')!.className = 'downloads';
    const section = document.querySelector('section')!;
    section.hidden = false;
    function render({ entries }: LocalState) {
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
          name.title = entry.name;
          text.append(name, document.createElement('small'));
          row.replaceChildren(icon, text);
          if (entry.state === 'progressing') text.append(document.createElement('progress'));
          if (entry.state === 'progressing' || entry.state === 'completed') {
            const action = entry.state === 'completed' ? 'reveal' : 'cancel';
            const button = document.createElement('button');
            button.className = 'mar-icon-button mar-icon-action';
            button.title = t[action];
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
    requestAnimationFrame(() => requestAnimationFrame(() => host.painted()));
    return;
  }
  const form = document.querySelector('form')!,
    button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  document.getElementById('version')!.textContent = 'v' + state.version;
  const cancel = document.getElementById('cancel')!;
  cancel.textContent = t.cancel;
  cancel.onclick = () => window.close();
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) window.close();
  });
  const nodes = document.createElement('button');
  nodes.type = 'button';
  nodes.className = 'setup-nodes mar-text-action';
  nodes.textContent = nodeLabels[state.locale].title;
  nodes.onclick = () => host.showNodes();
  form.querySelector('footer')!.prepend(nodes);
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
  button.textContent = failed ? t.retry : t.connect;
  feedback(failed ? t.failed : hint, failed);
  input.oninput = () => {
    input.setAttribute('aria-invalid', 'false');
    feedback(hint);
    button.textContent = t.connect;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    button.disabled = true;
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
      button.disabled = false;
    }
  };
}
void start();
