import { ipcRenderer } from 'electron';
import type { Palette } from '../main/policy.ts';
import type { Command, ZoomView } from '../main/popup.ts';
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
    dark: boolean,
    zoom?: ZoomView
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

    function addZoom({ labels, state }: ZoomView) {
      const row = document.createElement('div');
      row.className = 'zoom';
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', labels.zoom);
      const controls = document.createElement('div');
      row.append(icon('search'), labels.zoom, controls);
      const [out, reset, plus] = (['out', 'reset', 'in'] as const).map((action) => {
        const button = document.createElement('button');
        button.setAttribute('role', 'menuitem');
        button.setAttribute('aria-label', labels[action]);
        button.tabIndex = -1;
        if (action !== 'reset') button.append(icon(action === 'out' ? 'subtract' : 'plus'));
        button.onclick = () => ipcRenderer.send('popup:zoom', id, action);
        controls.append(button);
        buttons.push(button);
        return button;
      });
      function update({ percent, limit, canReset }: ZoomView['state']) {
        reset.textContent = percent + '%';
        reset.setAttribute('aria-label', labels.reset + ' · ' + percent + '%');
        out.disabled = percent <= 80;
        plus.disabled = percent >= limit;
        reset.disabled = !canReset;
      }
      update(state);
      const changed = (_: unknown, token: number, next: ZoomView['state']) => {
        if (token === id) update(next);
      };
      ipcRenderer.on('popup:zoom', changed);
      session!.signal.addEventListener('abort', () => ipcRenderer.off('popup:zoom', changed));
      menu.append(row);
    }
    items.forEach((item, i) => {
      if (!item) {
        if (zoom) {
          addZoom(zoom);
          zoom = undefined;
        }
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
        const enabled = buttons.filter((button) => !button.disabled);
        const n = enabled.length,
          i = enabled.findIndex((b) => b === document.activeElement);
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
          enabled[next]?.focus();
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
