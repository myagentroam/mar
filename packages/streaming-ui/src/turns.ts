// A timeline can mount many independent blocks in one Vue flush. Start the
// first immediately, then bound work per paint including the corresponding
// asynchronous script loads and React commits. The queue never owns source.
// A full final parse/commit takes the whole turn. Allow two smaller
// open revisions so other streams can reveal while a long one is active.
const waiting = new Map<() => void, boolean>();
let spent = 0;
let frame: number | undefined;
let watchdog: ReturnType<typeof setTimeout> | undefined;

function resume() {
  if (frame !== undefined) cancelAnimationFrame(frame);
  clearTimeout(watchdog);
  frame = undefined;
  spent = 0;
  for (const [start, final] of waiting) {
    if (spent && (final || spent === 2)) break;
    waiting.delete(start);
    run(start, final);
  }
}
function run(start: () => void, final: boolean) {
  if (!spent) {
    frame = requestAnimationFrame(resume);
    // Hidden documents can suspend rAF; never strand a final revision.
    watchdog = setTimeout(resume, 100);
  }
  spent += final ? 2 : 1;
  start();
}
export function enqueue(start: () => void, final: boolean) {
  if ((!spent || (!final && spent < 2)) && !waiting.size) run(start, final);
  else waiting.set(start, final);
}
export function withdraw(start: () => void) {
  waiting.delete(start);
}
