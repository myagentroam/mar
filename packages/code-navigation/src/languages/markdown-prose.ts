/**
 * Line ranges outside recognizable Markdown fences (end exclusive).
 * Link extraction and heading lookup share this boundary; neither should treat
 * code samples as document structure. The caller supplies the available text.
 */
export function* markdownProseRanges(
  lines: readonly string[]
): Iterable<readonly [number, number]> {
  let from = 0;
  let fence:
    { readonly marker: string; readonly length: number; readonly quoteDepth: number } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const quoted = /^(?:[ \t]{0,3}>[ \t]?)+/u.exec(line)?.[0] ?? '';
    const quoteDepth = quoted.replace(/[^>]/gu, '').length;
    const delimiter = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(line.slice(quoted.length));
    if (fence !== undefined) {
      if (quoteDepth < fence.quoteDepth) {
        // Leaving the block quote also ends its fenced block.
        fence = undefined;
        from = index;
      } else {
        const marker = delimiter?.[1];
        if (
          quoteDepth === fence.quoteDepth &&
          marker?.[0] === fence.marker &&
          marker.length >= fence.length &&
          delimiter?.[2]?.trim() === ''
        ) {
          fence = undefined;
          from = index + 1;
        }
        continue;
      }
    }
    const marker = delimiter?.[1];
    if (marker === undefined || (marker[0] === '`' && delimiter?.[2]?.includes('`'))) continue;
    if (from < index) yield [from, index];
    fence = { marker: marker[0]!, length: marker.length, quoteDepth };
  }
  if (fence === undefined && from < lines.length) yield [from, lines.length];
}
