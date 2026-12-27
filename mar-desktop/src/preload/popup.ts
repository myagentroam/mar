import { ipcRenderer } from 'electron';
import type { Palette } from '../main/policy.ts';
import type { Command } from '../main/popup.ts';
declare const MENU_ICONS: Record<string, string>;
function icon(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    'aria-hidden': 'true',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round'
  }))
    svg.setAttribute(k, v);
  svg.innerHTML = MENU_ICONS[name]!;
  if (name === 'redo') svg.style.transform = 'scaleX(-1)';
  return svg;
}
let session: AbortController | undefined;
let active = 0;
ipcRenderer.on('popup:show', (_, id: number) => {
  if (active === id) document.querySelector('[role=menu]')!.classList.add('shown');
});
ipcRenderer.on('popup:hide', async (_, id: number) => {
  if (id !== active) return;
  session?.abort();
  const menu = document.querySelector<HTMLElement>('[role=menu]')!;
  menu.inert = true;
  menu.classList.remove('shown');
  await Promise.allSettled(menu.getAnimations().map((animation) => animation.finished));
  ipcRenderer.send('popup:hidden', id);
});
ipcRenderer.on(
  'popup:open',
  (
    _,
    id: number,
    keyboard: boolean,
    items: Command[],
    colors: Palette | undefined,
    dark: boolean
  ) => {
    const root = document.documentElement;
    session?.abort();
    session = new AbortController();
    root.removeAttribute('style');
    root.dataset.theme = (colors?.dark ?? dark) ? 'dark' : '';
    if (colors) {
      root.style.setProperty('--mar-ui-overlay-surface', colors.panel);
      root.style.setProperty('--mar-ui-text-primary', colors.text);
      root.style.setProperty('--mar-ui-control-primary-bg', colors.accent);
      root.style.setProperty(
        '--mar-ui-overlay-row-hover',
        'color-mix(in srgb, var(--mar-ui-text-primary) 9%, transparent)'
      );
      root.style.setProperty(
        '--mar-ui-border-subtle',
        'color-mix(in srgb, var(--mar-ui-text-primary) 12%, transparent)'
      );
    }
    const menu = document.querySelector<HTMLElement>('[role=menu]')!;
    menu.classList.remove('shown');
    menu.inert = false;
    menu.replaceChildren();
    const select = (i: number) => ipcRenderer.send('popup:select', id, i);
    const buttons: HTMLButtonElement[] = [];
    items.forEach((item, i) => {
      if (!item) {
        menu.append(document.createElement('hr'));
        return;
      }
      const b = document.createElement('button');
      b.setAttribute('role', 'menuitem');
      b.disabled = item.enabled === false;
      b.tabIndex = -1;
      b.append(icon(item.icon), item.label);
      b.onclick = () => select(i);
      menu.append(b);
      if (!b.disabled) buttons.push(b);
    });
    document.addEventListener(
      'keydown',
      (e) => {
        const n = buttons.length,
          i = buttons.findIndex((b) => b === document.activeElement);
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault();
          select(-1);
          return;
        }
        const next = (
          {
            Home: 0,
            End: n - 1,
            ArrowDown: (i + 1) % n,
            ArrowUp: (i < 0 ? n - 1 : i + n - 1) % n
          } as Record<string, number>
        )[e.key];
        if (next !== undefined) {
          e.preventDefault();
          buttons[next]?.focus();
        }
      },
      { signal: session.signal }
    );
    document.addEventListener(
      'pointermove',
      () => {
        if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
      },
      { signal: session.signal }
    );
    if (keyboard) buttons[0]?.focus();
    ipcRenderer.send(
      'popup:size',
      id,
      window.innerWidth,
      Math.ceil(menu.getBoundingClientRect().height) + 20
    );
    active = id;
  }
);
