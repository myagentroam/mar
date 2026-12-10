import { createMarkdownRenderer, markdownHeadings } from './markdown-renderer.js';

let renderer: ReturnType<typeof createMarkdownRenderer> | undefined;

/** Locates a heading in the supplied Markdown source, not in fenced code or raw HTML. */
export function markdownHeadingLine(content: string, fragment: string): number | undefined {
  const parser = (renderer ??= createMarkdownRenderer());
  const environment = {};
  const tokens = parser.parse(content, environment);
  for (const { slug, line } of markdownHeadings(parser, tokens, environment))
    if (slug === fragment) return line;
  return undefined;
}
