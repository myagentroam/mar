/**
 * Shared bounded source window for editor and working-tree Diff.
 *
 * Both surfaces must submit one UTF-8 window of at most 8 KiB and the click
 * offset inside that same window. Node reparses exactly that offset, so the
 * window must never be widened from the full document after a hit was found.
 */
export const MAX_NAVIGATION_SOURCE_CONTEXT_BYTES = 8 * 1024;

export interface NavigationSourceWindow {
  readonly text: string;
  /** Click offset inside `text`. */
  readonly position: number;
  /** Offset of `text` in the coordinator that produced the source. */
  readonly from: number;
}

export function navigationSourceWindow(source: string, position: number): NavigationSourceWindow {
  // A UTF-16 code unit encodes to at most 3 UTF-8 bytes (a surrogate pair uses
  // 4 bytes for 2 units), so this bound admits the whole string without
  // encoding it when only small inputs are possible.
  if (source.length * 3 <= MAX_NAVIGATION_SOURCE_CONTEXT_BYTES)
    return { text: source, position, from: 0 };

  let from = position;
  let to = position;
  // A click can land between a surrogate pair. Include the whole pair; the
  // initial slice must be billed, otherwise the returned window exceeds the
  // budget by its own first code point.
  if (
    from > 0 &&
    to < source.length &&
    isHighSurrogate(source.charCodeAt(from - 1)) &&
    isLowSurrogate(source.charCodeAt(to))
  ) {
    from -= 1;
    to += 1;
  }
  let bytes = utf8ByteLength(source.slice(from, to));
  let preferBefore = true;

  // Grow one code point at a time, alternating sides, so the click stays
  // centered without splitting a surrogate pair or a UTF-8 sequence.
  while (from > 0 || to < source.length) {
    const before = from > 0 ? previousCodePoint(source, from) : undefined;
    const after = to < source.length ? nextCodePoint(source, to) : undefined;
    const candidates = preferBefore ? [before, after] : [after, before];
    const candidate = candidates.find(
      (value) =>
        value !== undefined &&
        bytes + utf8ByteLength(value.text) <= MAX_NAVIGATION_SOURCE_CONTEXT_BYTES
    );
    if (candidate === undefined) break;
    if (candidate.direction === 'before') from = candidate.offset;
    else to = candidate.offset;
    bytes += utf8ByteLength(candidate.text);
    preferBefore = !preferBefore;
  }

  return { text: source.slice(from, to), position: position - from, from };
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

function utf8ByteLength(text: string): number {
  if (text.length === 0) return 0;
  const codePoint = text.codePointAt(0)!;
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function previousCodePoint(
  source: string,
  to: number
): { readonly direction: 'before'; readonly offset: number; readonly text: string } {
  // Only a genuine high+low pair is two UTF-16 units. A lone low surrogate is
  // valid JS text (it can appear in user edits) and stays one unit.
  const offset =
    to > 1 &&
    isHighSurrogate(source.charCodeAt(to - 2)) &&
    isLowSurrogate(source.charCodeAt(to - 1))
      ? to - 2
      : to - 1;
  return { direction: 'before', offset, text: source.slice(offset, to) };
}

function nextCodePoint(
  source: string,
  from: number
): { readonly direction: 'after'; readonly offset: number; readonly text: string } {
  const high = source.codePointAt(from)!;
  const offset = from + (high > 0xffff ? 2 : 1);
  return { direction: 'after', offset, text: source.slice(from, offset) };
}
