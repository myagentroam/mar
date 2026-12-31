import { styleLike } from './scoped-style.ts';

const labels = {
  'zh-CN': {
    start: '键盘直通',
    full: '全屏直通',
    stop: '退出直通',
    exit: 'Ctrl+Alt+Shift 退出',
    failed: '直通不可用，请使用特殊按键。'
  },
  'en-US': {
    start: 'Keyboard passthrough',
    full: 'Full-screen passthrough',
    stop: 'Stop passthrough',
    exit: 'Ctrl+Alt+Shift to exit',
    failed: 'Passthrough unavailable. Use Special keys.'
  }
};

// Only the isolated preload owns the switches. Physical key events still belong to noVNC.
export function installRemoteKeyboard(
  allowed: () => boolean,
  setActive: (active: boolean, full: boolean) => Promise<boolean>,
  onNavigation: (listener: () => void) => void
) {
  const keyboard = (
    navigator as Navigator & { keyboard?: { lock(): Promise<void>; unlock(): void } }
  ).keyboard;
  const group = document.createElement('div');
  group.className = 'remote-desktop-input-actions';
  group.dataset.marKeyboard = '';
  group.style.cssText =
    'flex-wrap:wrap;font-size:var(--mar-font-size-detail);color:var(--mar-text-secondary)';
  const button = (id: string) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'mar-ui-button mar-ui-button--default';
    el.dataset.testid = id;
    el.style.marginLeft = '0';
    const label = document.createElement('span');
    label.className = 'mar-ui-button__label';
    el.append(label);
    group.append(el);
    return { el, label };
  };
  const toggle = button('desktop-passthrough');
  const full = button('desktop-fullscreen-keys');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  group.append(status);
  let session:
    { canvas: HTMLCanvasElement; full: boolean; ready: boolean; timer: number } | undefined;
  let failed = false;
  function draw() {
    const words = document.documentElement.lang.startsWith('zh')
      ? labels['zh-CN']
      : labels['en-US'];
    const text = (el: HTMLElement, value: string) => {
      if (el.textContent !== value) el.textContent = value;
    };
    text(toggle.label, session ? words.stop : words.start);
    text(full.label, words.full);
    toggle.el.setAttribute('aria-pressed', String(!!session?.ready));
    full.el.style.display = session || !keyboard?.lock || !document.fullscreenEnabled ? 'none' : '';
    text(status, session ? words.exit : failed ? words.failed : '');
    status.hidden = !status.textContent;
  }
  function stop(error = false) {
    const old = session;
    if (!old) return;
    session = undefined;
    clearTimeout(old.timer);
    failed = error;
    old.canvas.removeEventListener('blur', onBlur);
    void setActive(false, false).catch(() => {});
    if (old.full) {
      keyboard?.unlock();
      if (document.fullscreenElement === document.documentElement)
        void document.exitFullscreen().catch(() => {});
    }
    // Focus loss also drains any keys held by the current RFB client.
    if (document.activeElement === old.canvas) old.canvas.blur();
    draw();
  }
  function onBlur() {
    stop();
  }
  function control() {
    if (!allowed() || document.hidden) return;
    const page = document.querySelector('.remote-desktop-page');
    const actions = page?.querySelector(
      '.remote-desktop-toolbar .remote-desktop-input-actions:not([data-mar-keyboard])'
    );
    const canvas = page?.querySelector<HTMLCanvasElement>(
      '.remote-desktop-target.is-interactive canvas'
    );
    if (canvas && actions?.parentElement && actions.querySelector('button:not(:disabled)'))
      return { actions, canvas };
  }
  function sync() {
    const current = control();
    if (session && current?.canvas !== session.canvas) stop();
    if (!current) {
      group.remove();
      failed = false;
      return;
    }
    if (group.nextElementSibling !== current.actions) {
      // Match the loaded Console version without copying button state or event handlers.
      styleLike(group, current.actions);
      const template = current.actions.querySelector('button.mar-ui-button--default');
      const label = template?.querySelector('.mar-ui-button__label') ?? null;
      for (const action of [toggle, full]) {
        styleLike(action.el, template);
        styleLike(action.label, label);
      }
      current.actions.before(group);
    }
    draw();
  }
  async function start(event: MouseEvent, fullscreen: boolean) {
    if (!event.isTrusted || !document.hasFocus()) return;
    if (session) {
      stop();
      return;
    }
    const canvas = control()?.canvas;
    if (!canvas || !group.isConnected || document.fullscreenElement) return;
    canvas.focus({ preventScroll: true });
    if (document.activeElement !== canvas) return;
    const attempt = {
      canvas,
      full: fullscreen,
      ready: false,
      timer: window.setTimeout(() => stop(true), 5000)
    };
    session = attempt;
    canvas.addEventListener('blur', onBlur);
    draw();
    try {
      const granted = await setActive(true, fullscreen);
      if (session !== attempt) return;
      if (!granted) {
        stop(true);
        return;
      }
      if (fullscreen) {
        if (!keyboard?.lock) {
          stop(true);
          return;
        }
        await document.documentElement.requestFullscreen();
        if (session !== attempt) {
          if (!session?.full && document.fullscreenElement) await document.exitFullscreen();
          return;
        }
        await keyboard.lock();
        if (session !== attempt) {
          if (!session?.full) keyboard.unlock();
          return;
        }
        if (!document.fullscreenElement) {
          stop(true);
          return;
        }
      }
      clearTimeout(attempt.timer);
      attempt.ready = true;
      draw();
    } catch {
      if (session === attempt) stop(true);
    }
  }
  toggle.el.addEventListener('mousedown', (event) => event.preventDefault());
  toggle.el.addEventListener('click', (event) => void start(event, false));
  full.el.addEventListener('click', (event) => void start(event, true));
  window.addEventListener(
    'keydown',
    (event) => {
      if (
        session &&
        event.isTrusted &&
        event.ctrlKey &&
        event.altKey &&
        event.shiftKey &&
        ['Control', 'Alt', 'Shift'].includes(event.key)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        stop();
      }
    },
    true
  );
  window.addEventListener('blur', onBlur);
  window.addEventListener('pagehide', onBlur);
  // A same-document navigation revokes the host grant without unloading the preload.
  onNavigation(() => {
    stop();
    sync();
  });
  document.addEventListener('fullscreenchange', () => {
    if (session?.full && !document.fullscreenElement) stop();
  });
  document.addEventListener('visibilitychange', sync);
  new MutationObserver(sync).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributeFilter: ['lang', 'class', 'disabled']
  });
  sync();
}
