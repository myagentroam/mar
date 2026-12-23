import type { MiniAppManifest } from '@myagentroam/protocol';
import { ref } from 'vue';
type Size = { width: number; height: number };
const clamp = (width: number, height: number) => ({
  width: Math.round(Math.max(320, Math.min(width, 960))),
  height: Math.round(Math.max(180, Math.min(height, 720)))
});
/** Track preferred desktop dimensions. CSS alone constrains the actual viewport. */
export function useMiniAppWidgetSize() {
  const size = ref<Size>(clamp(464, 320));
  let key = '';
  let drag: { id: number; x: number; y: number; base: Size } | undefined;
  function reset(widget: MiniAppManifest['widget'], userId?: string, appId?: string) {
    drag = undefined;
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
  function start(e: PointerEvent) {
    if (e.button !== 0 || !e.isPrimary) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, base: size.value };
  }
  function move(e: PointerEvent) {
    if (drag?.id === e.pointerId)
      size.value = clamp(
        drag.base.width + e.clientX - drag.x,
        drag.base.height + drag.y - e.clientY
      );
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
  return { size, reset, start, move, finish, adjust };
}
