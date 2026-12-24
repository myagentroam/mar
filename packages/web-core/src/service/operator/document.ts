import type { OperatorCommand } from '@myagentroam/protocol';
const interactive = 'a[href],button,input,textarea,select,[role],[contenteditable],[tabindex]';
function visible(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return (
    el.isConnected &&
    r.width > 0 &&
    r.height > 0 &&
    getComputedStyle(el).visibility === 'visible' &&
    !el.closest('[inert]')
  );
}
function summarize(el: HTMLElement) {
  return {
    role: el.getAttribute('role') ?? el.localName,
    name: (
      el.getAttribute('aria-label') ||
      el.title ||
      el.innerText ||
      el.getAttribute('placeholder') ||
      ''
    )
      .trim()
      .slice(0, 180),
    disabled: el.matches(':disabled,[aria-disabled=true]'),
    focused: document.activeElement === el,
    checked: el.matches(':checked,[aria-checked=true]')
  };
}
/** References identify nodes from this observation, not reusable CSS guesses. */
export function createDocumentOperator() {
  const refs = new Map<string, HTMLElement>();
  let sequence = 0;
  return async function execute(cmd: OperatorCommand, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (cmd.action === 'snapshot') {
      refs.clear();
      const items = [];
      for (const el of document.querySelectorAll<HTMLElement>(interactive))
        if (visible(el)) {
          if (items.length === 350) return { items, truncated: true };
          const ref = 'e' + ++sequence;
          refs.set(ref, el);
          items.push({ ref, ...summarize(el) });
        }
      return { items, truncated: false };
    }
    if (cmd.action === 'evaluate') {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      return await new AsyncFunction('signal', cmd.script)(signal);
    }
    if (!('ref' in cmd || 'selector' in cmd || cmd.action === 'screenshot'))
      throw Error('INVALID_ARGUMENT');
    const resolve = () => {
      let el: HTMLElement | null | undefined;
      try {
        el = cmd.ref ? refs.get(cmd.ref) : document.querySelector<HTMLElement>(cmd.selector!);
      } catch {
        throw Error('INVALID_SELECTOR');
      }
      if (cmd.ref && !el?.isConnected) throw Error('STALE_REFERENCE');
      if (cmd.action === 'screenshot') {
        if (!el) throw Error('TARGET_NOT_FOUND');
        if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
          throw Error('TARGET_NOT_VISIBLE');
        return el;
      }
      return el && visible(el) ? el : undefined;
    };
    if (cmd.action === 'screenshot') {
      const { captureViewport } = await import('./capture.js');
      return captureViewport(cmd.clip, cmd.ref || cmd.selector ? resolve() : undefined, signal);
    }
    let el = resolve();
    if (cmd.action === 'waitFor') {
      const end = performance.now() + (cmd.timeout ?? 5000);
      while (!el && performance.now() < end) {
        await new Promise((r) => setTimeout(r, 75));
        signal.throwIfAborted();
        el = resolve();
      }
    }
    if (!el) throw Error('TARGET_NOT_FOUND');
    switch (cmd.action) {
      case 'inspect': {
        const css = getComputedStyle(el);
        return {
          ...summarize(el),
          tag: el.localName,
          rect: el.getBoundingClientRect().toJSON(),
          attributes: Object.fromEntries(
            [...el.attributes]
              .filter((a) => !['value', 'nonce', 'srcdoc'].includes(a.name))
              .slice(0, 32)
              .map((a) => [a.name, a.value.slice(0, 512)])
          ),
          styles: Object.fromEntries(
            (cmd.styles ?? ['display', 'color', 'background-color', 'background-image']).map(
              (k) => [k, css.getPropertyValue(k).slice(0, 1024)]
            )
          )
        };
      }
      case 'click':
        if (el.matches(':disabled,[aria-disabled=true]')) throw Error('TARGET_DISABLED');
        el.click();
        return { dispatched: true, trusted: false };
      case 'focus':
        el.focus();
        return { focused: document.activeElement === el };
      case 'fill':
        if (el.matches(':disabled,[readonly]')) throw Error('TARGET_DISABLED');
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
          el.value = cmd.value!;
        else if (el.isContentEditable) el.textContent = cmd.value!;
        else throw Error('TARGET_NOT_EDITABLE');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { dispatched: true, trusted: false };
      case 'scroll':
        el.scrollBy({ top: cmd.y ?? 0, left: cmd.x ?? 0, behavior: 'instant' });
        return { top: el.scrollTop, left: el.scrollLeft };
      default:
        return summarize(el);
    }
  };
}
