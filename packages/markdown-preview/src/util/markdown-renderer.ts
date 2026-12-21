// Keep the untyped plugin declaration visible to TypeScript consumers of these source exports.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../markdown-it-task-lists.d.ts" />
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';

type MarkdownRenderer = ReturnType<typeof createMarkdownRenderer>;
type MarkdownToken = ReturnType<MarkdownRenderer['parse']>[number];
type MarkdownEnvironment = NonNullable<Parameters<MarkdownRenderer['parse']>[1]>;

export function isLocalMarkdownReference(href: string): boolean {
  return /^(?:sandbox:|[a-z]:[\\/])/iu.test(href) || !/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(href);
}

/** Consumer-specific rules may change presentation, never the raw HTML or sanitization policy. */
export function createMarkdownRenderer(highlight?: (source: string, language: string) => string) {
  // Wrap the original inline tokens. labelAfter rebuilds the label from raw Markdown.
  return new MarkdownIt({
    html: false,
    breaks: true,
    linkify: true,
    ...(highlight && { highlight })
  }).use(taskLists, { enabled: true, label: true });
}

export function renderMarkdown(
  renderer: MarkdownRenderer,
  text: string,
  attributes: readonly string[],
  headingLinks = false
) {
  const { tokens, environment } = parseMarkdown(renderer, text, headingLinks);
  return sanitize(renderer.renderer.render(tokens, renderer.options, environment), attributes);
}

function parseMarkdown(renderer: MarkdownRenderer, text: string, headingLinks: boolean) {
  const environment = {};
  const tokens = renderer.parse(text, environment);
  if (headingLinks) bindHeadingLinks(renderer, tokens, environment);
  return { tokens, environment };
}

function sanitize(html: string, attributes: readonly string[]) {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'rel', 'checked', 'disabled', ...attributes]
  });
}

type Block = { rendered: string; html: string };
export type MarkdownFrame = { html: string; blocks?: readonly Block[] };

// Parse the whole document: later definitions can change earlier links and headings.
// Only complete top-level blocks with identical renderer output can reuse sanitized HTML.
export function renderStreamingMarkdown(
  renderer: MarkdownRenderer,
  text: string,
  attributes: readonly string[],
  headingLinks: boolean,
  previous?: MarkdownFrame
): MarkdownFrame {
  const { tokens, environment } = parseMarkdown(renderer, text, headingLinks);
  const blocks: Block[] = [];
  let start = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.level !== 0 || token.nesting === 1) continue;
    const rendered = renderer.renderer.render(
      tokens.slice(start, index + 1),
      renderer.options,
      environment
    );
    start = index + 1;
    if (!rendered) continue;
    const old = previous?.blocks?.[blocks.length];
    blocks.push(
      old?.rendered === rendered ? old : { rendered, html: sanitize(rendered, attributes) }
    );
  }
  const html = blocks.map((block) => block.html).join('');
  return { html, blocks };
}

/** Keep rendered fragments and source-line navigation on the same heading identities. */
export function* markdownHeadings(
  parser: MarkdownRenderer,
  tokens: readonly MarkdownToken[],
  environment: MarkdownEnvironment
) {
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
    yield { slug, token, line: token.map[0] + 1 };
  }
}

function bindHeadingLinks(
  parser: MarkdownRenderer,
  tokens: MarkdownToken[],
  environment: MarkdownEnvironment
): void {
  let headings: Map<string, MarkdownToken> | undefined;
  for (const block of tokens) {
    if (!block.children) continue;
    for (const token of block.children) {
      if (token.type !== 'link_open') continue;
      const href = token.attrGet('href');
      if (href === '') {
        // An empty browser destination reloads the current document, not a heading.
        token.attrs?.splice(token.attrIndex('href'), 1);
        continue;
      }
      if (typeof href !== 'string' || !href.startsWith('#')) continue;
      let fragment = '';
      try {
        fragment = decodeURIComponent(href.slice(1));
      } catch {
        // Invalid escapes cannot identify a heading.
      }
      headings ??= new Map(
        [...markdownHeadings(parser, tokens, environment)].map(({ slug, token }) => [slug, token])
      );
      const heading = headings.get(fragment);
      if (!heading) {
        token.attrs?.splice(token.attrIndex('href'), 1);
        continue;
      }
      token.attrSet('data-markdown-fragment', fragment);
      heading.attrSet('data-markdown-heading', fragment);
      heading.attrSet('tabindex', '-1');
    }
  }
}

export function openMarkdownHeadingLink(event: MouseEvent, root: HTMLElement | undefined): boolean {
  if (!root || event.defaultPrevented || !(event.target instanceof Element)) return false;
  const fragment = event.target.closest<HTMLAnchorElement>('a[data-markdown-fragment]')?.dataset
    .markdownFragment;
  if (fragment === undefined) return false;
  event.preventDefault();
  // Cached HTML can be mounted in more than one pane. Keep lookup and focus inside this render.
  for (const heading of root.querySelectorAll<HTMLElement>('[data-markdown-heading]')) {
    if (heading.dataset.markdownHeading !== fragment) continue;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
    break;
  }
  return true;
}
