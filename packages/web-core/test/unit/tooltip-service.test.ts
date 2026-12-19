import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipService, tooltipDelays } from '../../src/service/tooltip-service.js';

// These Node fakes exercise coordinator decisions, not browser layout or tooltip rendering.
interface TestEvent {
  readonly type: string;
  readonly target: FakeElement | null;
  readonly relatedTarget?: FakeElement | null | undefined;
  readonly pointerType?: string | undefined;
  readonly buttons?: number | undefined;
  readonly detail?: number | undefined;
  readonly key?: string | undefined;
  readonly isComposing?: boolean | undefined;
  propagationStopped: boolean;
  immediatePropagationStopped: boolean;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

type TestListener = EventListenerOrEventListenerObject;

class FakeEventTarget {
  private readonly listeners = new Map<string, Map<TestListener, boolean>>();

  addEventListener(type: string, listener: TestListener | null, capture = false): void {
    if (!listener) return;
    const listeners = this.listeners.get(type) ?? new Map<TestListener, boolean>();
    listeners.set(listener, capture);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: TestListener | null, _capture = false): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  protected emit(event: TestEvent, capture = false): void {
    for (const [listener, registeredCapture] of this.listeners.get(event.type) ?? []) {
      if (registeredCapture !== capture) continue;
      if (typeof listener === 'function') listener.call(this, event as unknown as Event);
      else listener.handleEvent(event as unknown as Event);
      if (event.immediatePropagationStopped) break;
    }
  }

  dispatch(
    type: string,
    init: Partial<
      Omit<
        TestEvent,
        | 'type'
        | 'propagationStopped'
        | 'immediatePropagationStopped'
        | 'stopPropagation'
        | 'stopImmediatePropagation'
      >
    > = {}
  ): TestEvent {
    const event: TestEvent = {
      type,
      target: init.target ?? null,
      relatedTarget: init.relatedTarget,
      pointerType: init.pointerType,
      buttons: init.buttons,
      detail: init.detail,
      key: init.key,
      isComposing: init.isComposing,
      propagationStopped: false,
      immediatePropagationStopped: false,
      stopPropagation() {
        this.propagationStopped = true;
      },
      stopImmediatePropagation() {
        this.propagationStopped = true;
        this.immediatePropagationStopped = true;
      }
    };
    this.emit(event, true);
    for (
      let target = event.target;
      target && !event.propagationStopped;
      target = target.parentElement
    )
      target.emit(event);
    if (!event.propagationStopped) this.emit(event);
    return event;
  }
}

class FakeElement extends FakeEventTarget {
  parentElement: FakeElement | null = null;
  isConnected = true;
  private readonly attributes = new Map<string, string>();

  getClientRects(): DOMRectList {
    return [{}] as unknown as DOMRectList;
  }

  closest(selector: string): FakeElement | null {
    if (selector === '[inert]' && this.hasAttribute('inert')) return this;
    if (selector === '[role="menu"]' && this.getAttribute('role') === 'menu') return this;
    return this.parentElement?.closest(selector) ?? null;
  }

  contains(other: FakeElement | null): boolean {
    for (let element = other; element; element = element.parentElement)
      if (element === this) return true;
    return false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}

class FakeWindow extends FakeEventTarget {
  getComputedStyle(): CSSStyleDeclaration {
    return { visibility: 'visible' } as CSSStyleDeclaration;
  }
}

class FakeDocument extends FakeEventTarget {
  readonly body = this;
  readonly defaultView = new FakeWindow();
  activeElement: FakeElement | null = null;
  hidden = false;
}

class FakeMutationObserver {
  static notify: (type: MutationRecordType) => void;
  constructor(callback: MutationCallback) {
    FakeMutationObserver.notify = (type) =>
      callback([{ type } as MutationRecord], this as unknown as MutationObserver);
  }

  observe(_target: Element, _options?: MutationObserverInit): void {}

  disconnect(): void {}
}

const descriptionId = 'shared-tooltip';
const cleanups: Array<() => void> = [];

function createCoordinator() {
  const document = new FakeDocument();
  const service = new TooltipService(document as unknown as Document);
  const cleanup = service.connect(descriptionId);
  cleanups.push(cleanup);
  return { document, service, cleanup };
}

function pointerOver(document: FakeDocument, target: FakeElement, pointerType = 'mouse'): void {
  document.dispatch('pointerover', { target, pointerType, buttons: 0 });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('MutationObserver', FakeMutationObserver);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TooltipService', () => {
  it('does not force pending hint layout on sibling insertion and checks visibility before showing', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const measure = vi.spyOn(target, 'getClientRects');
    service.update(target as unknown as Element, 'Title');
    pointerOver(document, target);
    measure.mockClear();
    FakeMutationObserver.notify('childList');
    expect(measure).not.toHaveBeenCalled();
    measure.mockReturnValue([] as unknown as DOMRectList);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
  });

  it('cancels pending hints on removal and dismisses visible hints on layout loss', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, 'Title');
    pointerOver(document, target);
    target.isConnected = false;
    FakeMutationObserver.notify('childList');
    target.isConnected = true;
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(target);
    vi.spyOn(target, 'getClientRects').mockReturnValue([] as unknown as DOMRectList);
    FakeMutationObserver.notify('childList');
    expect(service.active.value).toBeUndefined();
  });

  it('reads overflow only for the current target and does not repeat its accessible name', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    const read = vi.fn<() => string | undefined>().mockReturnValue('Full label');
    const readOther = vi.fn();
    first.setAttribute('aria-describedby', 'existing');
    service.update(first as unknown as Element, read);
    service.update(second as unknown as Element, readOther);
    expect(read).not.toHaveBeenCalled();

    pointerOver(document, first);
    read.mockReturnValue(undefined);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();

    read.mockReturnValue('Full label');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.content).toBe('Full label');
    expect(first.getAttribute('aria-describedby')).toBe('existing');
    expect(readOther).not.toHaveBeenCalled();
  });

  it('waits before showing and lets the most recently entered target win', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    const showAfter = tooltipDelays.show;

    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(showAfter - 1);
    expect(service.active.value).toBeUndefined();

    pointerOver(document, second);
    vi.advanceTimersByTime(1);
    expect(service.active.value).toBeUndefined();
    vi.advanceTimersByTime(showAfter - 1);
    expect(service.active.value).toMatchObject({ content: 'Second hint', target: second });
  });

  it('does not reopen after pointer focus or keep a mouse-focused hint after pointer exit', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    document.dispatch('pointerdown', { target: first, pointerType: 'mouse' });
    document.activeElement = first;
    document.dispatch('focusin', { target: first });
    vi.advanceTimersByTime(tooltipDelays.show * 2);
    expect(service.active.value).toBeUndefined();

    document.dispatch('pointerout', { target: first, relatedTarget: null });
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(first);
    document.dispatch('pointerout', { target: first, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.hide);
    expect(service.active.value).toBeUndefined();

    document.dispatch('keydown', { target: first, key: 'Tab' });
    document.activeElement = second;
    document.dispatch('focusout', { target: first, relatedTarget: second });
    document.dispatch('focusin', { target: second });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(second);
  });

  it('does not turn a pointer interaction into hint navigation on activation or typing', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, 'Details');
    document.dispatch('pointerdown', { pointerType: 'mouse' });
    for (const key of ['Enter', ' ', 'a', 'Shift']) {
      document.dispatch('keydown', { key });
      document.dispatch('focusin', { target });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value).toBeUndefined();
    }
    document.dispatch('keydown', { key: 'ArrowDown' });
    document.dispatch('focusin', { target });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(target);
  });

  it.each([false, true])(
    'does not reopen a trigger hint on Escape (menu navigation: %s)',
    (navigate) => {
      const { document, service } = createCoordinator();
      const trigger = new FakeElement();
      service.update(trigger as unknown as Element, 'Details');
      document.dispatch('pointerdown', { target: trigger, pointerType: 'mouse' });
      if (navigate) document.dispatch('keydown', { key: 'ArrowDown' });
      document.dispatch('keydown', { key: 'Escape' });
      // The surface marks its pointer return before the synchronous focusin.
      if (navigate) trigger.setAttribute('data-mar-pointer-return', '');
      document.activeElement = trigger;
      document.dispatch('focusin', { target: trigger });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value).toBeUndefined();

      const next = new FakeElement();
      service.update(next as unknown as Element, 'Next action');
      document.dispatch('keydown', { target: trigger, key: 'Tab' });
      document.activeElement = next;
      document.dispatch('focusin', { target: next });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value?.target).toBe(next);
    }
  );

  it('keeps the visible hint during a short target handoff and moves its description atomically', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    document.dispatch('pointerout', { target: first, relatedTarget: second });
    pointerOver(document, second);
    expect(service.active.value?.target).toBe(first);
    expect(first.getAttribute('aria-describedby')).toBe(descriptionId);
    expect(second.getAttribute('aria-describedby')).toBeNull();

    vi.advanceTimersByTime(150);
    expect(service.active.value?.target).toBe(second);
    expect(first.getAttribute('aria-describedby')).toBeNull();
    expect(second.getAttribute('aria-describedby')).toBe(descriptionId);
  });

  it('cancels a pending handoff when returning to the still-visible target', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    pointerOver(document, second);
    vi.advanceTimersByTime(50);
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(first);
    expect(second.getAttribute('aria-describedby')).toBeNull();
  });

  it('preserves keyboard focus ownership when returning from a cancelled pointer handoff', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    document.activeElement = first;
    document.dispatch('focusin', { target: first });
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    pointerOver(document, second);
    vi.advanceTimersByTime(50);
    pointerOver(document, first);
    document.dispatch('pointerout', { target: first, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(first);
    document.activeElement = null;
    document.dispatch('focusout', { target: first, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.hide);
    expect(service.active.value).toBeUndefined();
  });

  it.each(['keyboard', 'pointer', 'none'])(
    'cancels a transient pointer handoff into blank space with %s focus ownership',
    (ownership) => {
      const { document, service } = createCoordinator();
      const first = new FakeElement();
      const second = new FakeElement();
      first.setAttribute('aria-describedby', 'existing-description');
      service.update(first as unknown as Element, 'First hint');
      service.update(second as unknown as Element, 'Second hint');
      if (ownership === 'pointer')
        document.dispatch('pointerdown', { target: first, pointerType: 'mouse' });
      if (ownership !== 'none') {
        document.activeElement = first;
        document.dispatch('focusin', { target: first });
      }
      if (ownership !== 'keyboard') pointerOver(document, first);
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value?.target).toBe(first);

      pointerOver(document, second);
      vi.advanceTimersByTime(50);
      document.dispatch('pointerout', { target: second, relatedTarget: null });
      const retained = ownership === 'keyboard';
      expect(service.active.value?.target).toBe(retained ? first : undefined);
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value?.target).toBe(retained ? first : undefined);
      expect(first.getAttribute('aria-describedby')).toBe(
        retained ? `existing-description ${descriptionId}` : 'existing-description'
      );
      expect(second.getAttribute('aria-describedby')).toBeNull();

      document.activeElement = null;
      document.dispatch('focusout', { target: first, relatedTarget: null });
      vi.advanceTimersByTime(tooltipDelays.hide);
      expect(service.active.value).toBeUndefined();
      expect(first.getAttribute('aria-describedby')).toBe('existing-description');
    }
  );

  it('cancels an ancestor hover handoff while a nested trigger retains keyboard focus', () => {
    const { document, service } = createCoordinator();
    const focused = new FakeElement();
    const ancestor = new FakeElement();
    focused.parentElement = ancestor;
    service.update(focused as unknown as Element, 'Focused hint');
    service.update(ancestor as unknown as Element, 'Ancestor hint');
    document.activeElement = focused;
    document.dispatch('focusin', { target: focused });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(focused);

    pointerOver(document, ancestor);
    vi.advanceTimersByTime(50);
    document.dispatch('pointerout', { target: ancestor, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(focused);
    expect(focused.getAttribute('aria-describedby')).toBe(descriptionId);
    expect(ancestor.getAttribute('aria-describedby')).toBeNull();
  });

  it('settles on the latest hovered target without flashing hints for skipped targets', () => {
    const { document, service } = createCoordinator();
    const targets = [new FakeElement(), new FakeElement(), new FakeElement()];
    for (const [index, target] of targets.entries())
      service.update(target as unknown as Element, `Hint ${index}`);
    pointerOver(document, targets[0]!);
    vi.advanceTimersByTime(tooltipDelays.show);
    pointerOver(document, targets[1]!);
    vi.advanceTimersByTime(50);
    pointerOver(document, targets[2]!);
    vi.advanceTimersByTime(50);
    expect(service.active.value?.target).toBe(targets[0]);
    vi.advanceTimersByTime(100);
    expect(service.active.value?.target).toBe(targets[2]);
    expect(targets[1]!.getAttribute('aria-describedby')).toBeNull();
  });

  it.each(['pointerdown', 'scroll', 'keydown'])('cancels a pending handoff on %s', (event) => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    pointerOver(document, second);
    document.dispatch(event, { target: second, key: 'Escape', pointerType: 'mouse' });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
    expect(first.getAttribute('aria-describedby')).toBeNull();
    expect(second.getAttribute('aria-describedby')).toBeNull();
  });

  it.each(['removed', 'updated while unavailable'])(
    'preserves a pending handoff when the old visible target is %s',
    (change) => {
      const { document, service } = createCoordinator();
      const first = new FakeElement();
      const second = new FakeElement();
      service.update(first as unknown as Element, 'First hint');
      service.update(second as unknown as Element, 'Second hint');
      pointerOver(document, first);
      vi.advanceTimersByTime(tooltipDelays.show);
      pointerOver(document, second);
      if (change === 'removed') service.remove(first as unknown as Element);
      else {
        first.isConnected = false;
        service.update(first as unknown as Element, 'Updated hint');
      }
      expect(service.active.value).toBeUndefined();
      vi.advanceTimersByTime(150);
      expect(service.active.value?.target).toBe(second);
    }
  );

  it('does not let pointer exit from the old hint cancel a keyboard-owned handoff', () => {
    const { document, service } = createCoordinator();
    const first = new FakeElement();
    const second = new FakeElement();
    service.update(first as unknown as Element, 'First hint');
    service.update(second as unknown as Element, 'Second hint');
    pointerOver(document, first);
    vi.advanceTimersByTime(tooltipDelays.show);
    document.activeElement = second;
    document.dispatch('focusin', { target: second });
    vi.advanceTimersByTime(50);
    document.dispatch('pointerout', { target: first, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(second);
  });

  it('updates visible content and removes disabled hints from future targeting', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const showAfter = tooltipDelays.show;

    service.update(target as unknown as Element, 'Initial hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(showAfter);
    target.setAttribute('aria-describedby', 'vue-updated-description');
    service.update(target as unknown as Element, { content: 'Updated hint', placement: 'bottom' });
    expect(service.active.value).toMatchObject({ content: 'Updated hint', placement: 'bottom' });
    expect(target.getAttribute('aria-describedby')).toBe(
      `vue-updated-description ${descriptionId}`
    );

    service.update(target as unknown as Element, { content: 'Updated hint', disabled: true });
    expect(service.active.value).toBeUndefined();
    pointerOver(document, target);
    vi.advanceTimersByTime(showAfter);
    expect(service.active.value).toBeUndefined();
  });

  it('merges its description id without replacing menu accessibility attributes', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const showAfter = tooltipDelays.show;
    target.setAttribute('aria-describedby', 'menu-description');
    target.setAttribute('aria-haspopup', 'menu');
    target.setAttribute('aria-expanded', 'true');

    service.update(target as unknown as Element, 'Menu action hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(showAfter);
    expect(target.getAttribute('aria-describedby')).toBe(`menu-description ${descriptionId}`);
    expect(target.getAttribute('aria-haspopup')).toBe('menu');
    expect(target.getAttribute('aria-expanded')).toBe('true');

    service.remove(target as unknown as Element);
    expect(target.getAttribute('aria-describedby')).toBe('menu-description');
  });

  it('removes the active target and disconnects document event handling on cleanup', () => {
    const { document, service, cleanup } = createCoordinator();
    const removed = new FakeElement();
    const remaining = new FakeElement();
    const showAfter = tooltipDelays.show;
    service.update(removed as unknown as Element, 'Removable hint');
    service.update(remaining as unknown as Element, { content: 'Remaining hint', touch: true });

    pointerOver(document, removed);
    vi.advanceTimersByTime(showAfter);
    service.remove(removed as unknown as Element);
    expect(service.active.value).toBeUndefined();

    pointerOver(document, remaining);
    vi.advanceTimersByTime(showAfter);
    expect(service.active.value).toMatchObject({ content: 'Remaining hint', target: remaining });
    cleanup();
    expect(service.active.value).toBeUndefined();

    pointerOver(document, remaining);
    document.dispatch('click', { target: remaining, pointerType: 'touch', detail: 1 });
    vi.advanceTimersByTime(showAfter);
    expect(service.active.value).toBeUndefined();
  });

  it('preserves ordinary, pending and composing keys while isolating a visible hint from document shortcuts', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const showAfter = tooltipDelays.show;
    const laterKeyHandler = vi.fn();
    document.addEventListener('keydown', laterKeyHandler);
    service.update(target as unknown as Element, 'Keyboard hint');

    const enter = document.dispatch('keydown', { key: 'Enter' });
    expect(enter.immediatePropagationStopped).toBe(false);
    expect(laterKeyHandler).toHaveBeenCalledTimes(1);

    pointerOver(document, target);
    const pendingEscape = document.dispatch('keydown', { key: 'Escape' });
    expect(pendingEscape.immediatePropagationStopped).toBe(false);
    expect(laterKeyHandler).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(showAfter);
    expect(service.active.value).toBeUndefined();

    pointerOver(document, target);
    vi.advanceTimersByTime(showAfter);
    const activeEnter = document.dispatch('keydown', { key: 'Enter' });
    expect(activeEnter.immediatePropagationStopped).toBe(false);
    expect(laterKeyHandler).toHaveBeenCalledTimes(3);

    const composingEscape = document.dispatch('keydown', { key: 'Escape', isComposing: true });
    expect(composingEscape.immediatePropagationStopped).toBe(false);
    expect(laterKeyHandler).toHaveBeenCalledTimes(4);
    expect(service.active.value).toMatchObject({ content: 'Keyboard hint', target });

    document.dispatch('keydown', { target, key: 'Escape' });
    expect(laterKeyHandler).toHaveBeenCalledTimes(4);
    expect(service.active.value).toBeUndefined();
  });

  it('dismisses in capture but lets the target and its local owner handle Escape before document shortcuts', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const owner = new FakeElement();
    target.parentElement = owner;
    const received: string[] = [];
    target.addEventListener('keydown', () => {
      expect(service.active.value).toBeUndefined();
      received.push('target');
    });
    owner.addEventListener('keydown', () => received.push('owner'));
    document.addEventListener('keydown', () => received.push('document'));
    service.update(target as unknown as Element, 'Cancel edit');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    document.dispatch('keydown', { target, key: 'Escape' });
    expect(received).toEqual(['target', 'owner']);
  });

  it('does not forward an unrelated hovered hint dismissal into a focused run stop handler', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const composer = new FakeElement();
    const stop = vi.fn();
    composer.addEventListener('keydown', stop);
    service.update(target as unknown as Element, 'Run action hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    document.dispatch('keydown', { target: composer, key: 'Escape' });
    expect(service.active.value).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();
    document.dispatch('keydown', { target: composer, key: 'Escape' });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('closes the hint even when the control stops Escape propagation', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    target.addEventListener('keydown', (event) => event.stopPropagation());
    service.update(target as unknown as Element, 'Select hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    document.dispatch('keydown', { target, key: 'Escape' });
    expect(service.active.value).toBeUndefined();
    expect(target.hasAttribute('aria-describedby')).toBe(false);
  });

  it('allows menu-owned document dismissal without forwarding Escape to outer window surfaces', () => {
    const { document, service } = createCoordinator();
    const menu = new FakeElement();
    menu.setAttribute('role', 'menu');
    const target = new FakeElement();
    target.parentElement = menu;
    const dismissMenu = vi.fn();
    document.addEventListener('keydown', dismissMenu);
    service.update(target as unknown as Element, 'Menu action hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    const escape = document.dispatch('keydown', { target, key: 'Escape' });
    expect(service.active.value).toBeUndefined();
    expect(dismissMenu).toHaveBeenCalledOnce();
    expect(escape.propagationStopped).toBe(true);
    expect(escape.immediatePropagationStopped).toBe(false);
  });

  it('does not grant document-level Escape ownership to an expanded trigger', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    target.setAttribute('aria-haspopup', 'menu');
    target.setAttribute('aria-expanded', 'true');
    const handleControl = vi.fn();
    const dismissOuterDialog = vi.fn();
    target.addEventListener('keydown', handleControl);
    document.addEventListener('keydown', dismissOuterDialog);
    service.update(target as unknown as Element, 'Trigger hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    document.dispatch('keydown', { target, key: 'Escape' });
    expect(handleControl).toHaveBeenCalledOnce();
    expect(dismissOuterDialog).not.toHaveBeenCalled();
    expect(service.active.value).toBeUndefined();
  });

  it('does not show a hint while the document is hidden', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, 'Background hint');
    document.hidden = true;

    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);

    expect(service.active.value).toBeUndefined();
  });

  it('does not activate hints from touch hover or touch-following focus', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, 'Touch target hint');

    document.dispatch('pointerdown', { target, pointerType: 'touch' });
    pointerOver(document, target, 'touch');
    document.activeElement = target;
    document.dispatch('focusin', { target });
    document.dispatch('click', { target, pointerType: 'touch', detail: 1 });
    vi.advanceTimersByTime(tooltipDelays.show);

    expect(service.active.value).toBeUndefined();
  });

  it('shows click-enabled hints immediately but leaves dismissal to hover exit', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, { content: 'Details', showOnClick: true });
    pointerOver(document, target);
    document.dispatch('pointerdown', { target, pointerType: 'mouse' });
    document.dispatch('click', { target, detail: 1 });
    expect(service.active.value?.content).toBe('Details');
    document.dispatch('pointerout', { target, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.hide + tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
    expect(target.hasAttribute('aria-describedby')).toBe(false);
  });

  it('reopens only focused click-enabled details after Escape and releases them on blur', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    service.update(target as unknown as Element, {
      content: 'Details',
      touch: true,
      showOnClick: true
    });
    document.dispatch('click', { target, detail: 0 });
    expect(service.active.value).toBeUndefined();
    document.dispatch('keydown', { key: 'Tab' });
    document.activeElement = target;
    document.dispatch('focusin', { target });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.target).toBe(target);
    document.dispatch('keydown', { target, key: 'Escape' });
    expect(target.hasAttribute('aria-describedby')).toBe(false);
    document.dispatch('click', { target, detail: 0 });
    expect(service.active.value?.target).toBe(target);
    expect(target.hasAttribute('aria-describedby')).toBe(true);
    document.activeElement = null;
    document.dispatch('focusout', { target, relatedTarget: null });
    vi.advanceTimersByTime(tooltipDelays.hide);
    expect(service.active.value).toBeUndefined();
    service.update(target as unknown as Element, { content: 'Command', touch: true });
    document.activeElement = target;
    document.dispatch('click', { target, detail: 0 });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
  });

  it('opens opted-in details on a completed touch tap without requiring focus', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const child = new FakeElement();
    child.parentElement = target;
    service.update(target as unknown as Element, { content: 'Touch details', touch: true });

    document.dispatch('pointerdown', { target: child, pointerType: 'touch' });
    vi.advanceTimersByTime(tooltipDelays.show * 2);
    expect(service.active.value).toBeUndefined();
    document.dispatch('click', { target: child, pointerType: 'touch', detail: 1 });
    document.dispatch('pointerout', { target: child, pointerType: 'touch' });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toMatchObject({ content: 'Touch details', target });

    document.dispatch('pointerdown', { target: new FakeElement(), pointerType: 'touch' });
    expect(service.active.value).toBeUndefined();
    expect(target.hasAttribute('aria-describedby')).toBe(false);
  });

  it.each([undefined, 'mouse'])(
    'accepts a touch-generated click (%s) but not a mouse or keyboard click',
    (pointerType) => {
      const { document, service } = createCoordinator();
      const target = new FakeElement();
      service.update(target as unknown as Element, { content: 'Touch details', touch: true });
      document.dispatch('pointerdown', { target, pointerType: 'mouse' });
      document.dispatch('click', { target, pointerType, detail: 1 });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value).toBeUndefined();
      document.dispatch('pointerdown', { target, pointerType: 'touch' });
      document.dispatch('click', { target, pointerType, detail: 0 });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value).toBeUndefined();
      document.dispatch('click', { target, pointerType, detail: 1 });
      vi.advanceTimersByTime(tooltipDelays.show);
      expect(service.active.value?.target).toBe(target);
      document.dispatch('scroll');
      expect(service.active.value).toBeUndefined();
    }
  );

  it('keeps focus-owned hints open across pointer exit, then closes on focus exit', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const showAfter = tooltipDelays.show;
    const hideAfter = tooltipDelays.hide;
    service.update(target as unknown as Element, 'Focused hint');
    document.activeElement = target;
    document.dispatch('focusin', { target });
    vi.advanceTimersByTime(showAfter);

    pointerOver(document, target);
    document.dispatch('pointerout', { target, relatedTarget: null });
    vi.advanceTimersByTime(hideAfter * 2);
    expect(service.active.value).toMatchObject({ content: 'Focused hint', target });

    document.activeElement = null;
    document.dispatch('focusout', { target, relatedTarget: null });
    vi.advanceTimersByTime(hideAfter);
    expect(service.active.value).toBeUndefined();
  });

  it('keeps pointer-owned hints when the same target loses focus', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const showAfter = tooltipDelays.show;
    const hideAfter = tooltipDelays.hide;
    service.update(target as unknown as Element, 'Pointer hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(showAfter);

    document.activeElement = target;
    document.dispatch('focusin', { target });
    const other = new FakeElement();
    document.activeElement = other;
    document.dispatch('focusout', { target, relatedTarget: other });
    document.dispatch('focusin', { target: other });
    vi.advanceTimersByTime(hideAfter * 2);
    expect(service.active.value).toMatchObject({ content: 'Pointer hint', target });

    document.dispatch('pointerout', { target, relatedTarget: null });
    vi.advanceTimersByTime(hideAfter);
    expect(service.active.value).toBeUndefined();
  });

  it('does not reopen an escaped hint when moving between descendants of the same control', () => {
    const { document, service } = createCoordinator();
    const target = new FakeElement();
    const child = new FakeElement();
    child.parentElement = target;
    service.update(target as unknown as Element, 'Control hint');
    pointerOver(document, target);
    vi.advanceTimersByTime(tooltipDelays.show);
    document.dispatch('keydown', { target, key: 'Escape' });
    document.dispatch('pointerover', {
      target: child,
      relatedTarget: target,
      pointerType: 'mouse'
    });
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value).toBeUndefined();
    pointerOver(document, child);
    vi.advanceTimersByTime(tooltipDelays.show);
    expect(service.active.value?.content).toBe('Control hint');
  });
});
