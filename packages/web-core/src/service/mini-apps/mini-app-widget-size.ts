import type { MiniAppManifest } from '@myagentroam/protocol';
import { computed, ref } from 'vue';
type Size = { width: number; height: number };
const clamp = (width: number, height: number) => ({
  width: Math.round(Math.max(320, Math.min(width, 960))),
  height: Math.round(Math.max(180, Math.min(height, 720)))
});
/** Track preferred desktop dimensions. CSS alone constrains the actual viewport. */
export function useMiniAppWidgetSize() {
  const size = ref<Size>(clamp(464, 320));
  let key = '';
  // The launcher's right-end placement normally follows the rail. During a resize
  // pin the opposite edge instead; keep the resulting position only until close.
  const top = ref<number>();
  const position = computed(() =>
    top.value === undefined
      ? {}
      : {
          top: top.value + 'px',
          transform: 'translateY(min(0px, calc(100dvh - 8px - ' + top.value + 'px - 100%)))'
        }
  );
  let drag:
    | {
        id: number;
        x: number;
        y: number;
        base: Size;
        upper: boolean;
        bounds: DOMRect;
        minTop: number;
      }
    | undefined;
  function reset(widget: MiniAppManifest['widget'], userId?: string, appId?: string) {
    drag = undefined;
    top.value = undefined;
    key = userId && appId ? 'mar.mini-app.size:' + userId + ':' + appId : '';
    size.value = clamp(widget?.width ?? 464, widget?.height ?? 320);
    if (key)
      try {
        const value = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (Number.isFinite(value?.width) && Number.isFinite(value?.height))
          size.value = clamp(value.width, value.height);
      } catch {
        /* Storage is optional. */
      }
  }
  function save() {
    if (key)
      try {
        localStorage.setItem(key, JSON.stringify(size.value));
      } catch {
        /* The current window remains resizable. */
      }
  }
  function start(e: PointerEvent, upper: boolean) {
    if (drag || e.button !== 0 || !e.isPrimary) return;
    const handle = e.currentTarget as HTMLElement;
    const popup = handle.closest('[popover]');
    const frame = handle.closest('.mini-app-widget')?.querySelector('.mini-app-document');
    if (!popup || !frame) return;
    handle.setPointerCapture(e.pointerId);
    const bounds = popup.getBoundingClientRect();
    const { width, height } = frame.getBoundingClientRect();
    const inset = getComputedStyle(popup).getPropertyValue('--mar-workbench-inset-top');
    const minTop = 8 + Number.parseFloat(inset || '0');
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      base: { width, height },
      upper,
      bounds,
      minTop
    };
  }
  function move(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    const { base, upper, bounds, minTop, x, y } = drag;
    const room = upper ? bounds.top - minTop : window.innerHeight - bounds.bottom - 8;
    const dy = Math.min(
      (e.clientY - y) * (upper ? -1 : 1),
      room,
      window.innerHeight - 120 - base.height
    );
    const dx = Math.min(e.clientX - x, window.innerWidth - bounds.right - 8);
    size.value = clamp(base.width + dx, base.height + dy);
    top.value = Math.max(minTop, bounds.top + (upper ? base.height - size.value.height : 0));
  }
  function finish(e: PointerEvent) {
    if (drag?.id === e.pointerId) {
      drag = undefined;
      save();
    }
  }
  function adjust(e: KeyboardEvent) {
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft'),
      dy = Number(e.key === 'ArrowUp') - Number(e.key === 'ArrowDown');
    if (!dx && !dy) return;
    e.preventDefault();
    size.value = clamp(size.value.width + dx * 16, size.value.height + dy * 16);
    save();
  }
  return { size, position, reset, start, move, finish, adjust };
}
