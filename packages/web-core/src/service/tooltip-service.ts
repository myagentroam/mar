import { shallowRef, type InjectionKey } from 'vue';
import { isPointerReturn } from '@myagentroam/mar-ui/surface-focus';
import {
  readOverflowText,
  type ReadOverflowText,
  type TooltipPlacement,
  type TooltipText
} from '@myagentroam/mar-ui/tooltip';

export interface TooltipOptions {
  readonly content: string;
  readonly disabled?: boolean;
  readonly placement?: TooltipPlacement;
  readonly popperClass?: string;
  readonly touch?: boolean;
  readonly showOnClick?: boolean;
  readonly overflowOnly?: boolean;
}

export type TooltipValue = TooltipText | TooltipOptions | null;

interface ActiveTooltip extends TooltipOptions {
  readonly target: Element;
}

export const TOOLTIP_SERVICE_KEY: InjectionKey<TooltipService> = Symbol('tooltip');

export const tooltipDelays = { show: 350, hide: 100 };
const targetSwitchDelay = 100;

// Owns delegated input, pending/visible target handoff and dismissal for one application.
// Registered targets carry no reactive effects or listeners; the Host owns only rendering.
export class TooltipService {
  readonly active = shallowRef<ActiveTooltip>();
  private readonly targets = new WeakMap<Element, TooltipOptions | ReadOverflowText>();
  private pending: Element | undefined;
  private showTimer: ReturnType<typeof setTimeout> | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private observer: MutationObserver | undefined;
  private descriptionId = '';
  private pointerWithin = false;
  private keyboardFocus = false;
  private input: 'keyboard' | 'pointer' | 'touch' = 'keyboard';
  private readonly dismissedEscapes = new WeakMap<KeyboardEvent, 'control' | 'modal' | 'menu'>();

  constructor(private readonly document: Document) {}

  update(target: Element, value: TooltipValue): void {
    const options = typeof value === 'string' ? { content: value } : value;
    if (typeof options !== 'function' && (!options?.content || options.disabled)) {
      this.remove(target);
      return;
    }
    this.targets.set(target, options);
    const active = this.active.value;
    if (active?.target === target) {
      const resolved = this.getOptions(target);
      if (!resolved || !this.available(target)) {
        if (this.pending) this.clearActive();
        else this.close();
        return;
      }
      if (
        active.content !== resolved.content ||
        active.placement !== resolved.placement ||
        active.popperClass !== resolved.popperClass
      )
        this.active.value = { ...resolved, target };
      this.describe(target);
    }
  }

  remove(target: Element): void {
    this.targets.delete(target);
    if (this.pending === target) this.close();
    else if (this.active.value?.target === target) {
      if (this.pending) this.clearActive();
      else this.close();
    }
  }

  close = (): void => {
    clearTimeout(this.showTimer);
    clearTimeout(this.hideTimer);
    this.pending = undefined;
    this.pointerWithin = false;
    this.observer?.disconnect();
    this.observer = undefined;
    this.clearActive();
  };

  private clearActive(): void {
    const target = this.active.value?.target;
    if (target) {
      const ids = (target.getAttribute('aria-describedby') ?? '')
        .split(/\s+/u)
        .filter((id) => id && id !== this.descriptionId);
      if (ids.length) target.setAttribute('aria-describedby', ids.join(' '));
      else target.removeAttribute('aria-describedby');
    }
    this.active.value = undefined;
  }

  connect(descriptionId: string): () => void {
    this.descriptionId = descriptionId;
    const doc = this.document;
    const win = doc.defaultView;
    doc.addEventListener('pointerover', this.onPointerOver, true);
    doc.addEventListener('pointerout', this.onPointerOut, true);
    doc.addEventListener('pointerdown', this.onPointerDown, true);
    // WebKit needs a listener below Document to dispatch taps on plain text.
    doc.body.addEventListener('click', this.onClick, true);
    doc.addEventListener('focusin', this.onFocusIn, true);
    doc.addEventListener('focusout', this.onFocusOut, true);
    doc.addEventListener('keydown', this.onKeyDown, true);
    doc.addEventListener('keydown', this.onKeyDownBubble);
    doc.addEventListener('scroll', this.close, true);
    doc.addEventListener('visibilitychange', this.close);
    win?.addEventListener('resize', this.close);
    win?.addEventListener('blur', this.close);
    return () => {
      this.close();
      doc.removeEventListener('pointerover', this.onPointerOver, true);
      doc.removeEventListener('pointerout', this.onPointerOut, true);
      doc.removeEventListener('pointerdown', this.onPointerDown, true);
      doc.body.removeEventListener('click', this.onClick, true);
      doc.removeEventListener('focusin', this.onFocusIn, true);
      doc.removeEventListener('focusout', this.onFocusOut, true);
      doc.removeEventListener('keydown', this.onKeyDown, true);
      doc.removeEventListener('keydown', this.onKeyDownBubble);
      doc.removeEventListener('scroll', this.close, true);
      doc.removeEventListener('visibilitychange', this.close);
      win?.removeEventListener('resize', this.close);
      win?.removeEventListener('blur', this.close);
    };
  }

  // Document listeners see the host, not transitions between two shadow children.
  // Keep delegation local to the root while sharing the app's timers and renderer.
  connectShadow(root: ShadowRoot, signal: AbortSignal): void {
    const options = { capture: true, signal };
    root.addEventListener('pointerover', this.onPointerOver as EventListener, options);
    root.addEventListener('pointerout', this.onPointerOut as EventListener, options);
    root.addEventListener('focusin', this.onFocusIn as EventListener, options);
    root.addEventListener('focusout', this.onFocusOut as EventListener, options);
    const clear = () => {
      if (root.contains(this.pending ?? null) || root.contains(this.active.value?.target ?? null))
        this.close();
    };
    root.addEventListener('scroll', clear, options);
    signal.addEventListener('abort', clear, { once: true });
  }

  private focusedTarget(): Element | undefined {
    const focused = this.document.activeElement;
    return this.find(focused?.shadowRoot?.activeElement ?? focused);
  }

  private find(target: EventTarget | null): Element | undefined {
    for (
      let element = target instanceof Element ? target : null;
      element;
      element = element.parentElement
    )
      if (this.targets.has(element)) return element;
    return undefined;
  }

  private available(target: Element): boolean {
    return (
      !this.document.hidden &&
      target.isConnected &&
      target.getClientRects().length > 0 &&
      !target.closest('[inert]') &&
      this.document.defaultView?.getComputedStyle(target).visibility !== 'hidden'
    );
  }

  private getOptions(target: Element): TooltipOptions | undefined {
    const options = this.targets.get(target);
    if (typeof options !== 'function') {
      if (options?.overflowOnly && !(target instanceof HTMLElement && readOverflowText(target)))
        return undefined;
      return options;
    }
    const content = options();
    return content ? { content } : undefined;
  }

  private describe(target: Element): void {
    // The overflow label is already the accessible name, not a separate description.
    const options = this.targets.get(target);
    if (typeof options === 'function' || options?.overflowOnly) return;
    const ids = new Set(
      (target.getAttribute('aria-describedby') ?? '').split(/\s+/u).filter(Boolean)
    );
    ids.add(this.descriptionId);
    target.setAttribute('aria-describedby', [...ids].join(' '));
  }

  private request(target: Element, input: 'pointer' | 'focus' | 'touch'): void {
    clearTimeout(this.hideTimer);
    if (this.active.value?.target === target || this.pending === target) {
      if (this.pending && this.pending !== target) {
        clearTimeout(this.showTimer);
        this.pending = undefined;
        this.pointerWithin = false;
        this.observeTargets();
      }
      if (input === 'pointer') this.pointerWithin = true;
      return;
    }
    if (!this.available(target) || !this.getOptions(target)) {
      this.close();
      return;
    }
    clearTimeout(this.showTimer);
    this.pointerWithin = input === 'pointer';
    this.pending = target;
    this.observeTargets();
    this.showTimer = setTimeout(
      () => {
        if (this.pending === target) this.show(target);
      },
      this.active.value ? targetSwitchDelay : tooltipDelays.show
    );
  }

  private show(target: Element): void {
    const options = this.getOptions(target);
    if (!options || !this.available(target)) {
      this.close();
      return;
    }
    this.pending = undefined;
    this.clearActive();
    this.active.value = { ...options, target };
    this.describe(target);
    this.observeTargets();
  }

  private observeTargets(): void {
    this.observer?.disconnect();
    // At most two ancestor chains are observed during a handoff, never the document subtree.
    this.observer = new MutationObserver((records) => {
      // Hover can mount a sibling action. Don't force layout just to validate
      // a pending hint: show() checks its final geometry before displaying it.
      if (
        this.pending &&
        (!this.pending.isConnected ||
          (records.some((record) => record.type === 'attributes') && !this.available(this.pending)))
      ) {
        this.close();
        return;
      }
      const active = this.active.value;
      if (active && !this.available(active.target)) {
        if (this.pending) this.clearActive();
        else this.close();
      }
    });
    for (const target of [this.pending, this.active.value?.target])
      for (let ancestor = target; ancestor; ancestor = ancestor.parentElement ?? undefined)
        this.observer.observe(ancestor, {
          childList: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'inert']
        });
  }

  private leave(target: Element | undefined): void {
    if (!target) return;
    if (this.pending === target) {
      const active = this.active.value?.target;
      if (
        this.keyboardFocus &&
        active &&
        this.focusedTarget() === active &&
        this.available(active)
      ) {
        clearTimeout(this.showTimer);
        this.pending = undefined;
        this.observeTargets();
      } else this.close();
    } else if (this.active.value?.target === target) {
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(this.close, tooltipDelays.hide);
    }
  }

  private onPointerOver = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || event.buttons) return;
    const target = this.find(event.target);
    if (target && target !== this.find(event.relatedTarget)) this.request(target, 'pointer');
  };

  private onPointerOut = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    const target = this.find(event.target);
    if (target === this.find(event.relatedTarget)) return;
    if (!target || target !== (this.pending ?? this.active.value?.target)) return;
    this.pointerWithin = false;
    if (this.keyboardFocus && this.focusedTarget() === target) return;
    this.leave(target);
  };

  private onPointerDown = (event: PointerEvent): void => {
    this.input = event.pointerType === 'touch' ? 'touch' : 'pointer';
    this.keyboardFocus = false;
    // An information button has no competing command. Keep its hover hint through the press.
    if (this.input === 'pointer' && event.button === 0) {
      const target = this.find(event.target);
      if (target && this.active.value?.target === target && this.active.value.showOnClick) {
        this.request(target, 'pointer');
        return;
      }
    }
    this.close();
  };

  private onClick = (event: MouseEvent): void => {
    const target = this.find(event.target);
    // Only explicit detail entries opt in. Never consume the underlying action or long press.
    const options = target && this.targets.get(target);
    if (!target || !options || typeof options === 'function') return;
    // Enter and Space can reactivate a focused information button after Escape without focusin.
    const keyboard = event.detail === 0;
    if (!keyboard && this.input === 'touch') {
      if (options.touch) this.request(target, 'touch');
      return;
    }
    if (!options.showOnClick || (keyboard && this.document.activeElement !== target)) return;
    if (keyboard) this.keyboardFocus = true;
    if (this.active.value?.target === target) return;
    this.close();
    this.pointerWithin = !keyboard;
    this.show(target);
  };

  private onFocusIn = (event: FocusEvent): void => {
    this.keyboardFocus =
      this.input === 'keyboard' &&
      !(event.target instanceof Element && isPointerReturn(event.target));
    if (!this.keyboardFocus) return;
    const target = this.find(event.target);
    if (target) this.request(target, 'focus');
    else if (!this.pointerWithin) this.close();
  };

  private onFocusOut = (event: FocusEvent): void => {
    this.keyboardFocus = false;
    const target = this.find(event.target);
    if (!target || target !== (this.pending ?? this.active.value?.target)) return;
    if (target !== this.find(event.relatedTarget)) {
      if (!this.pointerWithin) this.leave(target);
    }
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    // Activation, text input and dismissal are not requests for a focus hint.
    if (event.key !== 'Escape') {
      if (
        ['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(
          event.key
        )
      )
        this.input = 'keyboard';
      return;
    }
    const active = this.active.value;
    this.close();
    if (!active) return;
    const target = event.target instanceof Element ? event.target : undefined;
    // Native menus dismiss through the existing document-level focus-layer stack.
    if (target?.closest('[role="menu"]')) {
      this.dismissedEscapes.set(event, 'menu');
      return;
    }
    // A listbox option belongs to the focused combobox even though focus stays outside the list.
    const listbox = active.target.closest('[role="listbox"]');
    const ownsListbox = Boolean(
      listbox?.id &&
      target?.matches('[role="combobox"][aria-expanded="true"]') &&
      target.getAttribute('aria-controls') === listbox.id
    );
    if (!target || (!active.target.contains(target) && !ownsListbox)) {
      // A hovered hint must not forward Escape into an unrelated focused run/composer.
      if (target?.closest('dialog:modal')) event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    // Capture ownership while the target is still mounted; the inline Escape handler can remove it.
    this.dismissedEscapes.set(event, target.closest('dialog:modal') ? 'modal' : 'control');
  };

  private onKeyDownBubble = (event: KeyboardEvent): void => {
    // Keep same-document menu dismissal, but never forward it to window-level
    // parent surfaces. Other hints must also isolate outer document-level dialogs.
    const owner = this.dismissedEscapes.get(event);
    if (owner === 'menu') event.stopPropagation();
    else if (owner === 'modal' || owner === 'control') {
      if (owner === 'modal') event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
}
