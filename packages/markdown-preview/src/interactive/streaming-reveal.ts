import {
  animateContent,
  revealBatchLimit,
  paintText,
  textReveal,
  type InkRun
} from '../content-reveal.js';

// The engine publishes a synchronous React commit. Drain its child insertions
// here; the observer microtask discards ordinary input and chart updates.
function additions(
  surface: HTMLElement,
  records: MutationRecord[],
  active: Map<HTMLElement, Animation>
) {
  const batch = new Set<HTMLElement>();
  // Reorders and replacements are not new content. Avoid inspecting thousands
  // of siblings when a dense run can simply paint at its final opacity.
  const replaced = new Set<Node>();
  for (const record of records) if (record.removedNodes.length) replaced.add(record.target);
  for (const { target, addedNodes } of records) {
    if (replaced.has(target)) continue;
    for (const node of addedNodes) {
      if (!(node instanceof HTMLElement) || !node.isConnected || node.hidden || active.has(node))
        continue;
      if (records.length > revealBatchLimit && !node.matches('tr,li,section,article')) return batch;
      if (
        node.closest('.recharts-wrapper,.katex') ||
        node.matches('style,script,link,template,img[width][height]')
      )
        continue;
      let parent = node.parentElement;
      while (parent && parent !== surface && !batch.has(parent) && !active.has(parent))
        parent = parent.parentElement;
      if (parent !== surface) continue;
      batch.add(node);
      if (batch.size === revealBatchLimit) return batch;
    }
  }
  return batch;
}

export function observeStreamingReveal(surface: HTMLElement, holder: HTMLElement) {
  const motion = matchMedia('(prefers-reduced-motion: no-preference)');
  const active = new Map<HTMLElement, Animation>();
  let ink: InkRun[] = [];
  let stopInk: (() => void) | undefined;
  // Only records drained synchronously by the streaming commit are eligible.
  // A user edit or state change must not inherit ranges on a reused Text node.
  const observer = new MutationObserver((records) => {
    if (ink.some((run) => !run.node.isConnected || records.some((r) => r.target === run.node)))
      clearInk();
  });
  function clearInk() {
    stopInk?.();
    stopInk = undefined;
    ink = [];
    release();
  }

  let ended = false;
  const viewport = new IntersectionObserver((entries) => {
    if (!ended && entries.at(-1)?.isIntersecting)
      observer.observe(surface, {
        subtree: true,
        childList: true,
        characterData: true,
        characterDataOldValue: true
      });
    else {
      observer.disconnect();
      clearInk();
    }
  });
  function release() {
    if (!active.size && !ink.length) {
      motion.removeEventListener('change', cancel);
      document.removeEventListener('visibilitychange', cancel);
    }
  }
  function cancel() {
    for (const animation of active.values()) animation.cancel();
    active.clear();
    clearInk();
  }
  function stop() {
    observer.disconnect();
    ended = true;
    viewport.disconnect();
  }
  viewport.observe(surface);
  function watchMotion() {
    motion.addEventListener('change', cancel);
    document.addEventListener('visibilitychange', cancel);
  }
  function animate(targets: HTMLElement[]) {
    for (const [order, node] of targets.entries()) {
      const animation = animateContent(node, 'mar-stream-reveal', order);
      active.set(node, animation);
      animation.onfinish = animation.oncancel = () => {
        if (active.get(node) === animation) active.delete(node);
        release();
      };
    }
  }
  function visibleTargets(firstFrame = false) {
    // A long preview can intersect the viewport while its new rows are still
    // below the internal scroll boundary. Never queue them for later replay.
    const bounds = surface.getBoundingClientRect();
    // The host can still move the first frame into view during bottom-follow.
    // Only the preview's own clipping rectangle is stable at that point.
    const { top, bottom, left, right } = firstFrame
      ? bounds
      : {
          top: Math.max(0, bounds.top),
          bottom: Math.min(innerHeight, bounds.bottom),
          left: Math.max(0, bounds.left),
          right: Math.min(innerWidth, bounds.right)
        };
    // Read styles as a batch before starting effects. Respect authored animation
    // and opacity, including the built-in disabled-control treatment.
    return (node: HTMLElement) => {
      const rect = node.getBoundingClientRect();
      if (
        !rect.width ||
        !rect.height ||
        rect.bottom <= top ||
        rect.top >= bottom ||
        rect.right <= left ||
        rect.left >= right
      )
        return false;
      const style = getComputedStyle(node);
      return (
        style.opacity === '1' &&
        style.display !== 'none' &&
        style.visibility === 'visible' &&
        !node.getAnimations().length
      );
    };
  }
  // The first streaming commit may already contain a composite card. Pick
  // one level of siblings instead of multiplying a holder and child fade.
  function firstFrame() {
    const root = surface.childElementCount === 1 ? surface.firstElementChild! : surface;
    if (
      !root.matches('main,section,article,div') ||
      root.childElementCount < 3 ||
      root.childElementCount > revealBatchLimit ||
      root.childNodes.length > revealBatchLimit * 2
    )
      return false;
    if (Array.from(root.childNodes).some((node) => node instanceof Text && node.data.trim()))
      return false;
    const visible = visibleTargets(true);
    const targets = Array.from(root.children).filter(
      (node): node is HTMLElement =>
        node instanceof HTMLElement &&
        !node.hidden &&
        !node.matches('style,script,template,img[width][height],.recharts-wrapper,.katex') &&
        visible(node)
    );
    if (targets.length < 3) return false;
    watchMotion();
    animate(targets);
    return true;
  }
  function commit(final: boolean) {
    const records = observer.takeRecords();
    if (final) stop();
    if (document.hidden || !motion.matches || !records.length) return;
    // The final frame can precede animationend. Only coalesce additions while
    // the holder is actually fading, not while its cleanup event is pending.
    if (holder.hasAttribute('data-streaming-reveal') && getComputedStyle(holder).opacity !== '1')
      return;
    const batch = additions(surface, records, active);
    const changes = new Map<Text, number>();
    if (globalThis.CSS?.highlights && records.length <= revealBatchLimit) {
      for (const record of records) {
        if (record.target instanceof Text && record.oldValue !== null) {
          const node = record.target;
          if (
            node.data.startsWith(record.oldValue) &&
            node.length > record.oldValue.length &&
            !changes.has(node)
          )
            changes.set(node, record.oldValue.length);
        } else if (!record.removedNodes.length && record.addedNodes.length <= revealBatchLimit) {
          for (const node of record.addedNodes)
            if (node instanceof Text && node.data.trim() && changes.size < revealBatchLimit)
              changes.set(node, 0);
        }
      }
    }
    if (!batch.size && !changes.size && !ink.length) return;
    const visible = visibleTargets();
    const targets = Array.from(batch).filter(visible);
    const now = performance.now();
    const next = ink.filter(
      (run) =>
        run.node.isConnected &&
        now - run.at < textReveal.duration &&
        !records.some((r) => r.target === run.node && !changes.has(run.node))
    );
    for (const [node, start] of changes) {
      const parent = node.parentElement;
      if (
        !node.isConnected ||
        !(parent instanceof HTMLElement) ||
        !surface.contains(parent) ||
        parent.isContentEditable ||
        parent.closest('input,textarea,select,style,script,.recharts-wrapper,.katex') ||
        node.length - start > textReveal.limit
      )
        continue;
      if (
        targets.some((el) => el.contains(parent)) ||
        Array.from(active.keys()).some((el) => el.contains(parent)) ||
        !visible(parent)
      )
        continue;
      next.push({ node, start, end: node.length, at: now });
    }
    clearInk();
    ink = next.slice(-revealBatchLimit);
    if (ink.length || targets.length) watchMotion();
    if (ink.length)
      stopInk = paintText(ink, () => {
        ink = [];
        stopInk = undefined;
        release();
      });
    animate(targets);
  }
  return {
    firstFrame,
    commit,
    dispose() {
      stop();
      cancel();
    }
  };
}
