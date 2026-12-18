import type { DropdownPoint, MarDropdownInstance } from '@myagentroam/mar-ui/dropdown';
import { nextTick, onScopeDispose, shallowRef } from 'vue';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';

/** Touch remains available on hybrid devices even when the primary pointer can hover. */
export function usePersistentRowActions() {
  const input =
    typeof window === 'undefined'
      ? undefined
      : window.matchMedia?.('(hover: none), (any-pointer: coarse)');
  const persistent = shallowRef(input?.matches ?? false);
  if (input) {
    const update = () => {
      persistent.value = input.matches;
    };
    input.addEventListener('change', update);
    onScopeDispose(() => input.removeEventListener('change', update));
  }
  return persistent;
}

export function readContextMenuTrigger(event: MouseEvent | KeyboardEvent) {
  if (
    event.defaultPrevented ||
    (event instanceof KeyboardEvent &&
      (event.repeat || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))))
  )
    return;
  const row = event.currentTarget;
  const target = event.target;
  if (
    !(row instanceof HTMLElement) ||
    !(target instanceof Element) ||
    target.closest(
      '[role="menu"], a[href], input, textarea, select, [contenteditable]:not([contenteditable="false"]), img:not([aria-hidden="true"]), video, audio'
    )
  )
    return;
  const control = target.closest<HTMLElement>('button, a[href], [tabindex]');
  const origin =
    control && row.contains(control) ? control : row.querySelector<HTMLElement>('button');
  if (!origin || origin.matches(':disabled, [aria-disabled="true"]') || origin.closest('[inert]'))
    return;
  const anchor: DropdownPoint | HTMLElement =
    event instanceof KeyboardEvent ? origin : { clientX: event.clientX, clientY: event.clientY };
  return { anchor, origin };
}

/** Connects a row context gesture to its possibly lazily mounted command menu. */
export function useRowContextMenu() {
  const menus = new Map<string, MarDropdownInstance>();
  const pending = shallowRef<{ key: string }>();

  function bind(key: string) {
    return (value: unknown) => {
      if (value) menus.set(key, value as MarDropdownInstance);
      else menus.delete(key);
    };
  }

  async function open(key: string, event: MouseEvent | KeyboardEvent): Promise<void> {
    const source = readContextMenuTrigger(event);
    if (!source) return;
    // Browser requests are progressive enhancement; explicit keyboard commands stay available.
    if (event instanceof KeyboardEvent) event.preventDefault();
    else if (!isSupportContextMenu() || !preventNativeContextMenu(event)) return;
    await openAt(key, source);
  }

  async function openAt(
    key: string,
    source: { anchor: DropdownPoint | HTMLElement; origin: HTMLElement }
  ): Promise<void> {
    const request = { key };
    pending.value = request;
    if (!menus.has(key)) await nextTick();
    if (pending.value !== request) return;
    if (source.origin.isConnected) await menus.get(key)?.handleOpenAt(source.anchor, source.origin);
    if (pending.value === request) pending.value = undefined;
  }

  function close(key?: string) {
    const request = pending.value;
    pending.value = undefined;
    if (request && request.key !== key) menus.get(request.key)?.handleClose();
    if (key !== undefined) menus.get(key)?.handleClose();
  }

  return { bind, open, openAt, close, isPending: (key: string) => pending.value?.key === key };
}
