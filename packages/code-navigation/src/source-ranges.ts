import type { FileReference, FileSpecifierNavigation, FileSpecifierRange } from './types.js';

/** Use the regex capture's coordinates, not the first occurrence of its text. */
export function captureAtColumn(
  column: number,
  match: RegExpExecArray | null,
  group: number,
  metadata: Omit<FileReference, keyof FileSpecifierRange>,
  offset = 0
): FileSpecifierNavigation {
  const value = match?.[group];
  const range = match?.indices?.[group];
  if (value === undefined || range === undefined) return { outcome: 'none' };
  const [from, to] = range;
  if (column < from || column >= to) return { outcome: 'none' };
  return {
    outcome: 'reference',
    reference: { value, from: offset + from, to: offset + to, ...metadata }
  };
}

export function sourceLineAt(
  source: string,
  position: number
): { readonly text: string; readonly column: number; readonly from: number } {
  const from = position === 0 ? 0 : source.lastIndexOf('\n', position - 1) + 1;
  const to = source.indexOf('\n', position);
  return {
    text: source.slice(from, to < 0 ? source.length : to),
    column: position - from,
    from
  };
}
