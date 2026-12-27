import { nodeLabels } from '../node-labels.ts';
import { renderNodes, type NodeHost } from './nodes.ts';
import type { Messages } from '../messages.ts';
import type { Palette } from '../main/policy.ts';
import type { Entry } from '../download-entry.ts';
declare const DOCUMENT_ICON: string;
export interface LocalState {
  locale: keyof typeof nodeLabels;
  t: Messages;
  address: string;
  failed: boolean;
  colors?: Palette;
  entries: Entry[];
}
const host = (
  window as Window & {
    localDesktop?: NodeHost & {
      showNodes(): void;
      init(): Promise<LocalState>;
      connect(value: string): Promise<keyof Messages | undefined>;
      icon(id: number): Promise<string | undefined>;
      action(id: number, action: string): Promise<boolean>;
      listen(fn: (s: LocalState) => void): void;
    };
  }
).localDesktop!;
const status = document.querySelector<HTMLElement>('#status')!;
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
    'text-primary': colors?.text,
    'control-primary-bg': colors?.accent
  }))
    root.style.setProperty('--mar-ui-' + key, value ?? '');
}
async function start() {
  const state = await host.init();
  const { t, address, failed } = state;
  document.documentElement.lang = state.locale;
  const palette = state.colors;
  system.addEventListener('change', () => applyTheme(palette));
  if (location.hash === '#nodes') {
    applyTheme(palette);
    return renderNodes(host, nodeLabels[state.locale]);
  }
  if (location.hash === '#downloads') {
    document.querySelector('h1')!.textContent = document.title = t.downloads;
    const section = document.querySelector('section')!;
    section.hidden = false;
    function render({ entries, colors }: LocalState) {
      const root = document.documentElement;
      root.dataset.theme = colors?.dark ? 'dark' : '';
      for (const [key, value] of Object.entries({
        'bg-page': colors?.page,
        'bg-panel': colors?.panel,
        'text-primary': colors?.text,
        'control-primary-bg': colors?.accent
      }))
        root.style.setProperty('--mar-ui-' + key, value ?? '');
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
            button.textContent = t[action];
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
    host.listen(render);
    render(state);
    return;
  }
  const form = document.querySelector('form')!,
    input = document.querySelector('input')!,
    button = form.querySelector('button')!;
  const nodes = document.createElement('button');
  nodes.type = 'button';
  nodes.className = 'setup-nodes';
  nodes.textContent = nodeLabels[state.locale].title;
  nodes.onclick = () => host.showNodes();
  form.querySelector('footer')!.prepend(nodes);
  form.hidden = false;
  form.querySelector('label')!.textContent = t.server;
  document.getElementById('help')!.textContent = t.trust;
  input.value = address;
  input.focus();
  button.textContent = failed ? t.retry : t.connect;
  if (failed) status.textContent = t.failed;
  input.oninput = () => {
    input.setAttribute('aria-invalid', 'false');
    input.removeAttribute('aria-describedby');
    status.textContent = '';
    button.textContent = t.connect;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    status.textContent = t.busy;
    try {
      const error = await host.connect(input.value);
      status.textContent = error ? t[error] : '';
      if (error === 'invalid') {
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', 'status');
        input.focus();
      }
    } catch {
      status.textContent = t.error;
    } finally {
      button.disabled = false;
    }
  };
}
void start();
