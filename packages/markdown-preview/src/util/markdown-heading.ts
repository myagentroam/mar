import { createMarkdownRenderer } from './markdown-renderer.js';

let renderer: ReturnType<typeof createMarkdownRenderer> | undefined;

/** Locates a heading in the supplied Markdown source, not in fenced code or raw HTML. */
export function markdownHeadingLine(content: string, fragment: string): number | undefined {
  const parser = (renderer ??= createMarkdownRenderer());
  const environment = {};
  const tokens = parser.parse(content, environment);
  const used = new Set<string>();
  const suffixes = new Map<string, number>();
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'heading_open' || !token.map) continue;
    const inline = tokens[index + 1];
    if (inline?.type !== 'inline' || !inline.children) continue;
    const base = parser.renderer
      .renderInlineAsText(inline.children, parser.options, environment)
      .trim()
      .toLowerCase()
      .replace(/\s/gu, '-')
      .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '');
    if (!base) continue;
    let slug = base;
    let suffix = suffixes.get(base) ?? 1;
    while (used.has(slug)) slug = `${base}-${suffix++}`;
    used.add(slug);
    suffixes.set(base, suffix);
    if (slug === fragment) return token.map[0] + 1;
  }
  return undefined;
}
