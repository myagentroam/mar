import { onBeforeUnmount, shallowRef } from 'vue';

export type PopupPlacement =
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'right'
  | 'right-start'
  | 'right-end';
export type PopupAnchor =
  HTMLElement | { getBoundingClientRect(): DOMRectReadOnly; contextElement?: Element };

function anchorElement(anchor: PopupAnchor) {
  return anchor instanceof HTMLElement ? anchor : anchor.contextElement;
}

/** Owns placement and outside dismissal for one nonmodal, anchored surface. */
export function usePopup(
  onClose: () => void,
  options: { arrow?: boolean; fallbackLeft?: boolean } = {}
) {
  const open = shallowRef(false);
  let anchor: PopupAnchor | undefined;
  let surface: HTMLElement | undefined;
  let listeners: AbortController | undefined;
  let resizeObserver: ResizeObserver | undefined;
  let placement: PopupPlacement = 'bottom-start';
  let offset: number | undefined;
  let dismissOutside = true;
  let outsideDismissTrigger: Element | null | undefined;
  let dismissOnAnchorScroll = false;
  const pendingExits = new WeakMap<HTMLElement, symbol>();

  function place() {
    if (anchor && surface) position(anchor, surface);
  }

  function position(anchor: PopupAnchor, surface: HTMLElement, reveal = false) {
    const rect = anchor.getBoundingClientRect();
    // The entry style is resolved as soon as the popover enters the top layer.
    // Point menus must never slide over the source of a second context click.
    const arrow = options.arrow ?? true;
    const point = rect.width === 0 || rect.height === 0;
    surface.toggleAttribute('data-point', point);
    surface.toggleAttribute('data-arrow', arrow && !point);
    if (reveal) {
      if (surface.showPopover) surface.showPopover();
      else surface.setAttribute('data-open', '');
      open.value = true;
    }
    const { clientWidth: width, clientHeight: height } = surface.ownerDocument.documentElement;
    const edge = 8;
    // A zero-size pointer anchor exactly on the viewport edge is still visible.
    if (
      anchorElement(anchor)?.isConnected === false ||
      (anchor instanceof HTMLElement &&
        (!anchor.getClientRects().length || anchor.closest('[inert]'))) ||
      rect.bottom < 0 ||
      rect.top > height
    ) {
      dismiss(false);
      return;
    }
    const { style } = surface;
    const gap = offset ?? (point ? 4 : arrow ? 12 : 6);
    style.setProperty('--mar-ui-popup-anchor-gap', `${gap}px`);
    style.setProperty('--mar-ui-popup-anchor-width', `${rect.width}px`);
    style.setProperty('--mar-ui-popup-max-width', `${Math.max(0, width - 2 * edge)}px`);
    const below = height - rect.bottom - gap - edge;
    const above = rect.top - gap - edge;
    const contentHeight = surface.firstElementChild?.scrollHeight ?? 0;
    const wantsTop = placement.startsWith('top');
    const flip = wantsTop
      ? above >= contentHeight + 2 || above >= below
      : below < contentHeight + 2 && above > below;
    const wantsRight = placement.startsWith('right');
    if (wantsRight)
      style.setProperty('--mar-ui-popup-max-height', String(height - 2 * edge) + 'px');
    const lateralWidth = surface.getBoundingClientRect().width;
    // Submenus should stay beside the parent commands whenever either side fits.
    const fitsRight = width - rect.right - gap >= lateralWidth + edge;
    const leftStart = rect.left - gap - lateralWidth;
    if (wantsRight && (fitsRight || (options.fallbackLeft && leftStart >= edge))) {
      const panelHeight = surface.offsetHeight;
      const desired =
        placement === 'right-start'
          ? rect.top
          : placement === 'right-end'
            ? rect.bottom - panelHeight
            : rect.top + (rect.height - panelHeight) / 2;
      const top = Math.max(edge, Math.min(desired, height - edge - panelHeight));
      surface.dataset.side = fitsRight ? 'right' : 'left';
      style.setProperty('--mar-ui-popup-left', `${fitsRight ? rect.right + gap : leftStart}px`);
      style.setProperty('--mar-ui-popup-top', String(top) + 'px');
      style.setProperty('--mar-ui-popup-arrow-y', `${rect.top + rect.height / 2 - top}px`);
      return;
    }
    style.setProperty('--mar-ui-popup-max-height', `${Math.max(0, flip ? above : below)}px`);
    const menuWidth = surface.getBoundingClientRect().width;
    // Point menus prefer a corner at the pointer; flip horizontally before clamping.
    const flipPoint =
      placement === 'bottom-start' &&
      rect.width === 0 &&
      rect.height === 0 &&
      rect.left + menuWidth > width - edge &&
      rect.left - menuWidth >= edge;
    const left =
      flipPoint || placement === 'bottom-end' || placement === 'top-end'
        ? rect.right - menuWidth
        : ['bottom', 'top', 'right'].includes(placement)
          ? rect.left + (rect.width - menuWidth) / 2
          : rect.left;
    const fittedLeft = Math.max(edge, Math.min(left, width - edge - menuWidth));
    surface.dataset.side = flip ? 'top' : 'bottom';
    style.setProperty('--mar-ui-popup-arrow-x', `${rect.left + rect.width / 2 - fittedLeft}px`);
    style.setProperty('--mar-ui-popup-left', `${fittedLeft}px`);
    style.setProperty(
      '--mar-ui-popup-top',
      `${flip ? rect.top - gap - surface.offsetHeight : rect.bottom + gap}px`
    );
  }

  function hide(popup: HTMLElement, animate: boolean) {
    if (!popup.hidePopover) {
      popup.removeAttribute('data-open');
      return;
    }
    if (animate && popup.classList.contains('mar-ui-popup--animated-exit')) {
      // Logical dismissal is immediate; a fading surface must not retain input or focus.
      popup.inert = true;
      popup.setAttribute('aria-hidden', 'true');
      const view = popup.ownerDocument.defaultView;
      const nativeExit = view?.CSS.supports(
        '(overlay: auto) and (transition-behavior: allow-discrete)'
      );
      if (!nativeExit && view?.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
        const exit = Symbol();
        pendingExits.set(popup, exit);
        popup.setAttribute('data-closing', '');
        void Promise.allSettled(popup.getAnimations().map((animation) => animation.finished)).then(
          () => {
            if (pendingExits.get(popup) !== exit) return;
            pendingExits.delete(popup);
            if (popup.isConnected) popup.hidePopover();
            popup.removeAttribute('data-closing');
          }
        );
        return;
      }
    }
    popup.hidePopover();
  }

  function dismiss(animate: boolean) {
    if (!open.value) return;
    listeners?.abort();
    listeners = undefined;
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    open.value = false;
    if (surface) hide(surface, animate);
    surface = undefined;
    anchor = undefined;
    outsideDismissTrigger = undefined;
    onClose();
  }

  function close() {
    dismiss(true);
  }

  function show(
    reference: PopupAnchor,
    popup: HTMLElement,
    options?: {
      placement?: PopupPlacement | undefined;
      offset?: number | undefined;
      outsideDismiss?: boolean;
      /** Defaults to the anchor element. Pass null if no trigger toggles this popup on click. */
      outsideDismissTrigger?: Element | null;
      dismissOnAnchorScroll?: boolean;
    }
  ) {
    if (open.value && surface !== popup) close();
    const previousAnchor = anchor;
    anchor = reference;
    surface = popup;
    placement = options?.placement ?? 'bottom-start';
    offset = options?.offset;
    dismissOutside = options?.outsideDismiss ?? true;
    outsideDismissTrigger = options?.outsideDismissTrigger;
    dismissOnAnchorScroll = options?.dismissOnAnchorScroll ?? false;
    // A second programmatic/context-menu open can move the same surface in place.
    if (open.value) {
      if (previousAnchor !== reference) {
        if (previousAnchor instanceof HTMLElement) resizeObserver?.unobserve(previousAnchor);
        if (reference instanceof HTMLElement)
          resizeObserver?.observe(reference, { box: 'border-box' });
      }
      place();
      return;
    }
    if (surface.classList.contains('mar-ui-popup--animated-exit')) {
      pendingExits.delete(surface);
      surface.removeAttribute('data-closing');
      surface.removeAttribute('aria-hidden');
      surface.inert = false;
    }
    position(reference, popup, true);
    if (!open.value) return;
    listeners = new AbortController();
    const { signal } = listeners;
    const dismissIfOutside = (event: MouseEvent) => {
      const path = event.composedPath();
      const source = anchor && anchorElement(anchor);
      const trigger = outsideDismissTrigger === undefined ? source : outsideDismissTrigger;
      if (!dismissOutside || path.includes(popup) || (trigger && path.includes(trigger))) return;
      // A second right-click on the source can reposition the same context menu in place.
      if (event.button === 2 && source && path.includes(source)) return;
      close();
    };
    const capture = { capture: true, signal };
    popup.ownerDocument.addEventListener('pointerdown', dismissIfOutside, capture);
    popup.ownerDocument.addEventListener(
      'click',
      (event) => {
        // Keyboard activation skips pointerdown. Ignore script clicks and pointer follow-ups.
        if (event.isTrusted && event.detail === 0) dismissIfOutside(event);
      },
      capture
    );
    const view = popup.ownerDocument.defaultView;
    view?.addEventListener('resize', place, { signal });
    view?.addEventListener(
      'scroll',
      (event) => {
        if (dismissOnAnchorScroll) {
          const target = event.target;
          if (target instanceof Node && popup.contains(target)) return;
          const source = anchor && anchorElement(anchor);
          // A fixed click point no longer describes its source after that context scrolls.
          if (!source || target === view || (target instanceof Node && target.contains(source))) {
            dismiss(false);
            return;
          }
        }
        place();
      },
      { capture: true, signal }
    );
    if (typeof ResizeObserver !== 'undefined') {
      // Async options and wrapping tags can resize either side of the anchor gap.
      // The surface can inherit its width from the anchor. Do not resize an observed
      // sibling in the same delivery cycle, and discard work when this opening ends.
      let frame: number | undefined;
      resizeObserver = new ResizeObserver(() => {
        if (!view || frame !== undefined) return;
        frame = view.requestAnimationFrame(() => {
          frame = undefined;
          place();
        });
      });
      signal.addEventListener('abort', () => {
        if (frame !== undefined) view?.cancelAnimationFrame(frame);
      });
      resizeObserver.observe(popup);
      if (reference instanceof HTMLElement)
        resizeObserver.observe(reference, { box: 'border-box' });
    }
  }

  onBeforeUnmount(() => dismiss(false));
  return { open, show, close };
}
