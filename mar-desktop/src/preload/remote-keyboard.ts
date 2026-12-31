import { styleLike } from './scoped-style.ts';

const labels = {
  'zh-CN': { enter: '全屏', exit: '退出全屏', failed: '无法进入全屏' },
  'en-US': { enter: 'Full screen', exit: 'Exit full screen', failed: 'Full screen unavailable' }
};

// The Console owns VIEW/CONTROL. Only a trusted control gesture may start routing;
// full screen is a separate display choice and never changes the input mode.
export function installRemoteKeyboard(
  allowed: () => boolean,
  request: (action: 'control' | 'release' | 'fullscreen' | 'cancel-fullscreen') => Promise<boolean>,
  onNavigation: (listener: () => void) => void
) {
  const keyboard = (
    navigator as Navigator & { keyboard?: { lock(): Promise<void>; unlock(): void } }
  ).keyboard;
  const group = document.createElement('div');
  group.className = 'remote-desktop-input-actions';
  group.dataset.marKeyboard = '';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mar-ui-button mar-ui-button--default';
  button.dataset.testid = 'desktop-fullscreen';
  const label = document.createElement('span');
  label.className = 'mar-ui-button__label';
  button.append(label);
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  group.append(button, status);
  const page = () => document.querySelector('.remote-desktop-page');
  const full = () => document.fullscreenElement === document.documentElement;
  let canvas: HTMLCanvasElement | undefined;
  let pending = 0;
  let failed = false;
  function draw() {
    const words = document.documentElement.lang.startsWith('zh')
      ? labels['zh-CN']
      : labels['en-US'];
    const text = full() ? words.exit : words.enter;
    if (label.textContent !== text) label.textContent = text;
    button.setAttribute('aria-pressed', String(full()));
    const message = failed ? words.failed : '';
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !failed;
  }
  let focusRequest = 0;
  let routingRevision = 0;
  let granted = false;
  function updateLock() {
    if (!keyboard?.lock) return;
    if (!granted || !full()) {
      keyboard.unlock();
      return;
    }
    // A delayed lock completion must not leave a view-only window capturing keys.
    void keyboard
      .lock()
      .then(() => {
        if (!granted || !full()) keyboard.unlock();
      })
      .catch(() => {});
  }
  function release() {
    cancelAnimationFrame(focusRequest);
    focusRequest = 0;
    if (!canvas) return;
    canvas.removeEventListener('blur', release);
    canvas = undefined;
    routingRevision++;
    granted = false;
    updateLock();
    void request('release').catch(() => {});
  }
  function viewOnly() {
    release();
    page()?.querySelector<HTMLButtonElement>('[data-testid="desktop-view"]')?.click();
  }
  function route(target: HTMLCanvasElement) {
    if (
      !allowed() ||
      document.hidden ||
      !document.hasFocus() ||
      !target.closest('.remote-desktop-target.is-interactive')
    )
      return;
    target.focus({ preventScroll: true });
    if (target !== document.activeElement || target === canvas) return;
    release();
    const revision = ++routingRevision;
    canvas = target;
    target.addEventListener('blur', release);
    void request('control')
      .then((accepted) => {
        if (revision !== routingRevision) return;
        if (!accepted) {
          release();
          return;
        }
        granted = true;
        updateLock();
      })
      .catch(() => {
        if (revision === routingRevision) release();
      });
  }
  function cancelPending() {
    if (!pending) return;
    clearTimeout(pending);
    pending = 0;
    void request('cancel-fullscreen').catch(() => {});
  }
  function reset() {
    cancelPending();
    viewOnly();
    failed = false;
    if (full()) void document.exitFullscreen().catch(() => {});
  }
  function sync() {
    const root = allowed() ? page() : null;
    const actions = root?.querySelector(
      '.remote-desktop-toolbar .remote-desktop-input-actions:not([data-mar-keyboard])'
    );
    const target = root?.querySelector<HTMLCanvasElement>('.remote-desktop-target canvas');
    if (canvas && (canvas !== target || !canvas.closest('.is-interactive'))) release();
    if (!actions || !target || !root?.querySelector('.remote-desktop-mode')) {
      if (group.isConnected || pending || full()) reset();
      group.remove();
      return;
    }
    if (group.nextElementSibling !== actions) {
      const template = actions.querySelector('button.mar-ui-button--default');
      styleLike(group, actions);
      styleLike(button, template);
      styleLike(label, template?.querySelector('.mar-ui-button__label') ?? null);
      actions.before(group);
    }
    draw();
  }
  // Vue updates the interactive canvas after its click handler has run.
  window.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted || !(event.target instanceof Element) || !allowed()) return;
      const trigger = event.target.closest(
        '[data-testid="desktop-control"],[data-testid="desktop-control-prompt"]'
      );
      if (!trigger || !page()?.contains(trigger)) return;
      const target = page()?.querySelector<HTMLCanvasElement>('.remote-desktop-target canvas');
      if (!target) return;
      cancelAnimationFrame(focusRequest);
      focusRequest = requestAnimationFrame(() => {
        focusRequest = 0;
        // Vue can remove the trigger. Never steal a newer local input focus.
        const focus = document.activeElement;
        if (
          target.isConnected &&
          (focus === trigger || focus === document.body || focus === target)
        )
          route(target);
      });
    },
    true
  );
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (
        event.isTrusted &&
        event.target instanceof HTMLCanvasElement &&
        page()?.contains(event.target)
      )
        route(event.target);
    },
    true
  );
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', async (event) => {
    if (!event.isTrusted || !allowed() || !document.hasFocus() || pending) return;
    if (full()) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    const token = window.setTimeout(() => {
      cancelPending();
      failed = true;
      draw();
    }, 5000);
    pending = token;
    try {
      const granted = await request('fullscreen');
      if (pending !== token) return;
      if (!granted) throw Error('Unavailable');
      await document.documentElement.requestFullscreen();
      if (pending !== token) {
        if (!pending && full()) await document.exitFullscreen();
        return;
      }
      failed = false;
    } catch {
      if (pending === token) failed = true;
    } finally {
      if (pending === token) {
        cancelPending();
        draw();
      }
    }
  });
  document.addEventListener('fullscreenchange', () => {
    updateLock();
    draw();
  });
  window.addEventListener(
    'keydown',
    (event) => {
      if (
        event.isTrusted &&
        allowed() &&
        page()?.querySelector('.remote-desktop-target.is-interactive') &&
        event.ctrlKey &&
        event.altKey &&
        event.shiftKey &&
        ['Control', 'Alt', 'Shift'].includes(event.key)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        viewOnly();
      }
    },
    true
  );
  window.addEventListener('blur', () => {
    cancelPending();
    release();
  });
  window.addEventListener('pagehide', reset);
  onNavigation(() => {
    reset();
    sync();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) reset();
    else sync();
  });
  new MutationObserver(sync).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributeFilter: ['lang', 'class']
  });
  sync();
}
