import { createPrefixReader } from './prefix.js';
import { compile } from './program.js';
import { evaluate, prepare, type Frame, type ResolveModule } from './module.js';
import { enqueue, withdraw } from './turns.js';
import { createSurface } from './surface.js';

interface Options {
  /** Host dependencies are ready before synchronous evaluation and publication. */
  preload?: (imports: readonly string[]) => Promise<void> | undefined;
  /** Providers wrap the published tree, never the component used for state reconciliation. */
  wrap?: (element: Frame['element']) => Frame['element'];
  resolve: ResolveModule;
  maxLength: number;
  onCommit: (final: boolean) => void;
  onFailure: () => void;
}
interface Revision {
  source: string;
  final: boolean;
}

/** A mounted session owns exactly one root, one active import and one pending
 * snapshot. Only monotonic open appends may overtake an active preview. */
export function createSession(container: HTMLElement, options: Options) {
  const read = createPrefixReader();
  let loading: AbortController | undefined;
  const surface = createSurface(
    container,
    () => {
      if (!disposed) options.onFailure();
    },
    options.wrap
  );
  let pending: Revision | undefined, latest: Revision | undefined, active: Revision | undefined;
  let visible: Frame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let nextAt = 0;
  function startPending() {
    if (pending) void apply(pending);
  }
  function schedule() {
    if (!pending || active || disposed) return;
    const delay = pending.final ? 0 : nextAt - performance.now();
    if (delay <= 0) {
      clearTimeout(timer);
      timer = undefined;
      enqueue(startPending, pending.final);
    } else
      timer ??= setTimeout(() => {
        timer = undefined;
        schedule();
      }, delay);
  }
  async function apply(revision: Revision) {
    active = revision;
    pending = undefined;
    const { source, final } = revision;
    const current = () =>
      !disposed && (revision === latest || (!latest?.final && latest?.source.startsWith(source)));
    const start = performance.now();
    try {
      const program = compile(source, final, visible?.program, read);
      if (!program) {
        if (final) options.onFailure();
        return;
      }
      if (visible?.program.code !== program.code) {
        loading = new AbortController();
        const dependencies = program.imports && options.preload?.(program.imports);
        const factory = prepare(program, loading.signal);
        const init = dependencies ? (await Promise.all([factory, dependencies]))[0] : await factory;
        if (!current()) return;
        const frame = evaluate(program, init, options.resolve, visible);
        if (!current()) return;
        if (!surface.commit(frame)) {
          if (final) options.onFailure();
          else if (visible && !surface.commit(visible)) visible = undefined;
          return;
        }
        visible = frame;
      }
      if (current()) options.onCommit(final);
    } catch {
      // A dependency can reject before the parallel script settles, even
      // for an open revision that keeps the previous preview mounted.
      loading?.abort();
      if (current() && final) options.onFailure();
    } finally {
      loading = undefined;
      active = undefined;
      nextAt = start + Math.min(160, Math.max(48, (performance.now() - start) * 2));
      schedule();
    }
  }
  return {
    update(source: string, final: boolean) {
      if (disposed || latest?.final || (source === latest?.source && !final)) return;
      if (final || (latest && !source.startsWith(latest.source))) loading?.abort();
      latest = { source, final };
      if (source.length > options.maxLength) {
        pending = undefined;
        if (final) options.onFailure();
        return;
      }
      pending = latest;
      schedule();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      withdraw(startPending);
      loading?.abort();
      clearTimeout(timer);
      pending = latest = visible = undefined;
      surface.dispose();
    }
  };
}
