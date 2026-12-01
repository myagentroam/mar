export interface InlineTextSearchSegment {
  readonly text: string;
  readonly matchIndex?: number;
}

export interface InlineTextSearchResult {
  readonly lines: readonly (readonly InlineTextSearchSegment[])[];
  readonly total: number;
  readonly truncated: boolean;
}

const MAX_INLINE_TEXT_SEARCH_MATCHES = 5_000;

export function inlineTextSearch(lines: readonly string[], query: string): InlineTextSearchResult {
  if (query.length === 0)
    return { lines: lines.map((text) => [{ text }]), total: 0, truncated: false };
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  let total = 0;
  let truncated = false;
  const resultLines = lines.map((line) => {
    if (total >= MAX_INLINE_TEXT_SEARCH_MATCHES) {
      expression.lastIndex = 0;
      if (expression.test(line)) truncated = true;
      expression.lastIndex = 0;
      return [{ text: line }];
    }
    const segments: InlineTextSearchSegment[] = [];
    let offset = 0;
    for (const match of line.matchAll(expression)) {
      if (total >= MAX_INLINE_TEXT_SEARCH_MATCHES) {
        truncated = true;
        break;
      }
      const index = match.index;
      if (index > offset) segments.push({ text: line.slice(offset, index) });
      segments.push({ text: match[0], matchIndex: total++ });
      offset = index + match[0].length;
    }
    if (offset < line.length || segments.length === 0) segments.push({ text: line.slice(offset) });
    return segments;
  });
  return {
    lines: resultLines,
    total,
    truncated
  };
}
