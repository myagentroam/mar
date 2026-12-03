import { workbenchNoteLimits } from '@myagentroam/protocol';

function changedSpan(base: string[], next: string[]) {
  const shared = Math.min(base.length, next.length);
  let start = 0;
  while (start < shared && base[start] === next[start]) start++;
  let suffix = 0;
  while (suffix < shared && base.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
  const retained = Math.min(shared, start + suffix);
  return {
    start,
    end: base.length - (retained - start),
    earliestStart: retained - suffix,
    replacement: next.slice(start, next.length - (retained - start))
  };
}

/** Merge only separable spans against a common base, not a guess at editing intent. */
export function mergeWorkbenchNoteBody(base: string, local: string, remote: string) {
  // Compare code points, and reject ranges that could overlap if repeated text
  // allows a change to be placed elsewhere. The protocol limit is still UTF-16.
  const original = Array.from(base);
  const mine = changedSpan(original, Array.from(local));
  const theirs = changedSpan(original, Array.from(remote));
  const [first, second] = mine.start <= theirs.start ? [mine, theirs] : [theirs, mine];
  // Adjacent replacements commute; an insertion at their shared edge does not
  // necessarily belong to a distinct edit.
  const touchesInsertion =
    first.end === second.earliestStart &&
    (first.start === first.end || second.start === second.end);
  if (first.end > second.earliestStart || touchesInsertion) return undefined;
  const body = [
    ...original.slice(0, first.start),
    ...first.replacement,
    ...original.slice(first.end, second.start),
    ...second.replacement,
    ...original.slice(second.end)
  ].join('');
  return body.length <= workbenchNoteLimits.body ? body : undefined;
}
