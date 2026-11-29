import { ref, shallowRef } from 'vue';
import type { BrowserPickOperation, BrowserPickResult } from '@myagentroam/protocol';
import type { ComposerQuoteTarget } from '../model/composer-quote.js';

type Point = { x: number; y: number };
type Preview = Extract<BrowserPickResult, { status: 'preview' }>;
type Failure = 'miss' | 'unsupported' | 'stale' | 'unavailable';

function inside({ x, y }: Point, rect: Preview['rect']) {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
}

/** Owns the local picker and its asynchronous intent, never the browser view or draft. */
export function createBrowserElementPicker(options: {
  request: (operation: BrowserPickOperation) => Promise<BrowserPickResult | undefined>;
  failed: (code: Failure) => void;
}) {
  const active = ref(false);
  const preview = shallowRef<Preview>();
  let receive: ReturnType<ComposerQuoteTarget['capture']>;
  let intent = 0;
  let inFlight: BrowserPickOperation['action'] | undefined;
  let next: { point: Point; report: boolean } | undefined;
  let confirmAfterHover: Extract<BrowserPickOperation, { action: 'confirm' }> | undefined;

  function clear() {
    ++intent;
    next = undefined;
    confirmAfterHover = undefined;
    preview.value = undefined;
  }

  function close() {
    clear();
    active.value = false;
    receive = undefined;
  }

  function open(target: ComposerQuoteTarget) {
    const add = target.capture();
    if (!add) return false;
    clear();
    receive = add;
    active.value = true;
    return true;
  }

  async function query(operation: BrowserPickOperation, report: boolean) {
    const current = intent;
    inFlight = operation.action;
    const result = await options.request(operation).catch(() => undefined);
    inFlight = undefined;
    if (active.value && current === intent && confirmAfterHover) {
      const action = confirmAfterHover;
      confirmAfterHover = undefined;
      void query(action, true);
      return;
    }
    if (active.value && current === intent) {
      if (result?.status === 'preview')
        preview.value = !next || inside(next.point, result.rect) ? result : undefined;
      else {
        preview.value = undefined;
        if (result?.status === 'confirmed')
          receive?.({ type: 'quote', source: 'browser', ...result.snapshot });
        else if (operation.action === 'confirm' || (report && !next))
          options.failed(result?.status ?? 'unavailable');
      }
    }
    if (active.value && next) {
      const { point, report } = next;
      next = undefined;
      void query({ action: 'preview', point }, report);
    }
  }

  function inspect(point: Point, report = false) {
    if (!active.value) return;
    // A slow click blocks CDP work, not updates to the next hover position.
    if (inFlight) next = { point, report };
    else void query({ action: 'preview', point }, report);
  }

  function confirm(point: Point) {
    const candidate = preview.value;
    if (!active.value || !candidate || confirmAfterHover || inFlight === 'confirm') return false;
    if (!inside(point, candidate.rect)) return false;
    const operation = { action: 'confirm' as const, candidateId: candidate.candidateId, point };
    if (inFlight) {
      // Keep the already rendered candidate; a click never commits an unseen hover result.
      next = undefined;
      confirmAfterHover = operation;
    } else void query(operation, true);
    preview.value = undefined;
    return true;
  }

  function clearHover() {
    if (inFlight !== 'confirm' && !confirmAfterHover) return clear();
    // Leaving or scrolling invalidates hover coordinates, not an explicit click.
    next = undefined;
    preview.value = undefined;
  }

  return { active, preview, open, close, clearHover, inspect, confirm };
}
