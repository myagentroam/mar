import { revealFirstFrame } from '../content-reveal.js';
import { applyReplyDiagramColors } from './reply-diagram-colors.js';

type Input = { source: string; final: boolean; palette?: string | undefined };
type Fence = {
  body: HTMLElement;
  input: Input;
  attempted?: Input;
  failed?: boolean;
  holder?: HTMLElement;
  running?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const sameRender = (a: Input, b: Input) => a.source === b.source && a.palette === b.palette;
const extendsSource = (source: string, previous: string) => source.startsWith(previous.trimEnd());

type Render = (source: string, root: HTMLElement) => DocumentFragment | Promise<DocumentFragment>;

// A single Vue patch can mount many replies. Share only the pending burst, not
// diagram state, and split SVG sanitization and style work across browser tasks.
const diagrams: { block: HTMLElement; current: () => boolean; resume: () => void }[] = [];
// Leave headroom for style resolution after each batch of sanitized SVGs.
const batchSize = 3;
function diagramSlot(block: HTMLElement, current: () => boolean): Promise<void> {
  return new Promise((resume) => {
    diagrams.push({ block, current, resume });
    if (diagrams.length === 1) queueMicrotask(flushDiagrams);
  });
}

async function flushDiagrams(): Promise<void> {
  // Snapshot once: later updates must not keep demoting an older offscreen fence.
  const burst = diagrams.splice(0);
  if (burst.length <= batchSize) {
    for (const job of burst) job.resume();
    return;
  }
  const visible: typeof burst = [];
  const outside: typeof burst = [];
  for (const job of burst) {
    if (!job.current()) {
      job.resume();
      continue;
    }
    const { top, bottom } = job.block.getBoundingClientRect();
    (bottom < 0 || top > window.innerHeight ? outside : visible).push(job);
  }
  const { scheduler } = window as Window & { scheduler?: { yield?: () => Promise<void> } };
  let count = 0;
  for (const job of [...visible, ...outside]) {
    // A scroll or a session change can retire the remaining burst while yielding.
    if (count === batchSize && job.current()) {
      if (scheduler?.yield) await scheduler.yield();
      else await new Promise<void>((resolve) => setTimeout(resolve, 0));
      count = 0;
    }
    job.resume();
    if (job.current()) count++;
  }
}

// A successful parse can still be an empty diagram or TeX spacing. Inspect
// the sanitized visual layer, not SVG definitions or the MathML source.
function hasPreviewContent(kind: 'math' | 'mermaid', content: DocumentFragment) {
  if (kind === 'mermaid') {
    return !!content.querySelector(
      'svg :is(path[d],rect,circle,ellipse,line,polyline,polygon,text:not(:empty),use):not(defs *,marker *,clipPath *,mask *)'
    );
  }
  const visual = content.querySelector('.katex-html');
  if (!visual) return false;
  const walker = document.createTreeWalker(visual, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (
      /[^\s\u200b]/u.test(node.textContent ?? '') &&
      !node.parentElement?.closest('[style*="transparent"]')
    )
      return true;
  }
  // A phantom fraction has a line, but it is transparent. A zero-width
  // rule is a common TeX strut, not a painted shape.
  for (const mark of visual.querySelectorAll<HTMLElement>(
    'svg path,.katex-rule,.frac-line,.overline-line,.underline-line'
  )) {
    if (mark.closest('[style*="transparent"]')) continue;
    if (
      !mark.classList.contains('katex-rule') ||
      (parseFloat(mark.style.borderRightWidth) > 0 && parseFloat(mark.style.borderTopWidth) > 0)
    )
      return true;
  }
  return false;
}

/** Owns static fence fragments and schedules at most one render per fence at a time. */
export function createStaticFencePreviews(
  kind: 'mermaid' | 'math',
  label: () => string,
  load: () => Promise<Render>
) {
  const fences = new Map<HTMLElement, Fence>();
  let overflow: ResizeObserver | undefined;

  function setContent(holder: HTMLElement, content: DocumentFragment): void {
    overflow ??= new ResizeObserver((entries) => {
      for (const { target } of entries) {
        const node = target.closest<HTMLElement>('[data-fence-view]');
        if (!node) continue;
        if (node.scrollWidth > node.clientWidth) {
          node.tabIndex = 0;
          node.setAttribute('role', 'group');
          node.setAttribute('aria-label', label());
        } else {
          node.removeAttribute('tabindex');
          node.removeAttribute('role');
          node.removeAttribute('aria-label');
        }
      }
    });
    if (holder.firstElementChild) overflow.unobserve(holder.firstElementChild);
    holder.replaceChildren(content);
    if (kind === 'mermaid') {
      applyReplyDiagramColors(holder);
      const svg = holder.firstElementChild;
      if (svg instanceof SVGSVGElement) {
        const { width, height } = svg.viewBox.baseVal;
        if (width > 0 && height > 0) {
          svg.style.setProperty('--diagram-width', `${width}px`);
          svg.style.setProperty('--diagram-ratio', String(width / height));
        }
      }
    }
    overflow.observe(holder);
    if (holder.firstElementChild) overflow.observe(holder.firstElementChild);
  }

  function clearView(block: HTMLElement, fence: Fence): void {
    const holder = fence.holder;
    if (holder) {
      if (holder.firstElementChild) overflow?.unobserve(holder.firstElementChild);
      overflow?.unobserve(holder);
      holder.remove();
      delete fence.holder;
    }
    delete block.dataset.fenceReady;
    delete block.dataset.fenceFailed;
    fence.body.hidden = false;
  }

  function remove(block: HTMLElement, fence: Fence): void {
    fences.delete(block);
    clearTimeout(fence.timer);
    clearView(block, fence);
  }

  function schedule(root: HTMLElement, block: HTMLElement, fence: Fence): void {
    if (fence.running) return;
    const input = fence.input;
    if (input.final) {
      clearTimeout(fence.timer);
      delete fence.timer;
    }
    if (fence.timer !== undefined) return;
    if (fence.attempted && sameRender(input, fence.attempted)) {
      if (input.final && fence.failed) {
        clearView(block, fence);
        block.dataset.fenceFailed = '';
      }
      return;
    }
    if (!input.final && !input.source.trim()) return;

    const currentFence = () => fences.get(block) === fence && root.contains(block);
    async function run(): Promise<void> {
      delete fence.timer;
      let input = fence.input;
      fence.running = true;
      let content: DocumentFragment | undefined;
      try {
        if (input.source.trim()) {
          const render = await load();
          if (kind === 'mermaid') await diagramSlot(block, currentFence);
          if (!currentFence()) return;
          // A queued fence can receive a newer source or palette while waiting.
          input = fence.input;
          const rendered = await render(input.source, root);
          if (hasPreviewContent(kind, rendered)) content = rendered;
        }
      } catch {
        // A partial parse failure is not a failed fence; keep its last usable frame.
      } finally {
        fence.running = false;
      }
      if (!currentFence()) return;
      fence.attempted = input;
      fence.failed = content === undefined;
      const current = fence.input;
      if (
        content &&
        input.palette === current.palette &&
        (sameRender(input, current) ||
          (!current.final && extendsSource(current.source, input.source)))
      ) {
        let holder = fence.holder;
        if (!holder) {
          holder = document.createElement('div');
          holder.className = `markdown-${kind}`;
          holder.dataset.fenceView = '';
          fence.holder = holder;
          block.append(holder);
          revealFirstFrame(holder);
        }
        setContent(holder, content);
        fence.body.hidden = true;
        block.dataset.fenceReady = '';
      }
      if (current !== input || fence.failed) schedule(root, block, fence);
    }

    // Show the first usable snapshot immediately; coalesce subsequent open-fence edits.
    if (!input.final && fence.attempted) fence.timer = setTimeout(() => void run(), 100);
    else void run();
  }

  function sync(root: HTMLElement | undefined, streaming: boolean, palette?: string): void {
    const blocks = root?.querySelectorAll<HTMLElement>(`[data-fence-preview="${kind}"]`);
    const current = new Set(blocks);
    for (const [block, fence] of fences) if (!current.has(block)) remove(block, fence);
    if (!root || !blocks) return;
    for (const block of blocks) {
      const body = block.querySelector<HTMLElement>('pre')!;
      const input = {
        source: body.querySelector('code')?.textContent ?? '',
        final: !streaming || block.hasAttribute('data-fence-closed'),
        palette
      };
      let fence = fences.get(block);
      if (fence && (fence.body !== body || !extendsSource(input.source, fence.input.source))) {
        remove(block, fence);
        fence = undefined;
      }
      if (fence && sameRender(fence.input, input) && fence.input.final === input.final) continue;
      delete block.dataset.fenceFailed;
      if (!fence) {
        fence = { body, input };
        fences.set(block, fence);
      }
      fence.input = input;
      schedule(root, block, fence);
    }
  }

  return {
    sync,
    dispose() {
      sync(undefined, false);
      overflow?.disconnect();
    }
  };
}
