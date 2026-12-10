// Keep the untyped plugin declaration visible to TypeScript consumers of these source exports.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../markdown-it-task-lists.d.ts" />
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';

export function isLocalMarkdownReference(href: string): boolean {
  return /^(?:sandbox:|[a-z]:[\\/])/iu.test(href) || !/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(href);
}

/** Consumer-specific rules may change presentation, never the raw HTML or sanitization policy. */
export function createMarkdownRenderer(highlight?: (source: string, language: string) => string) {
  return new MarkdownIt({
    html: false,
    breaks: true,
    linkify: true,
    ...(highlight && { highlight })
  }).use(taskLists, { enabled: true, label: true, labelAfter: true });
}

export function renderMarkdown(
  renderer: ReturnType<typeof createMarkdownRenderer>,
  text: string,
  attributes: readonly string[]
) {
  return DOMPurify.sanitize(renderer.render(text), {
    ADD_ATTR: ['target', 'rel', 'checked', 'disabled', ...attributes]
  });
}

export function sanitizeMarkdownDiagram(svg: string) {
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}
