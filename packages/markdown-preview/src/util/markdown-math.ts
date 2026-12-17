import 'katex/dist/katex.min.css';
import DOMPurify from 'dompurify';
import katex from 'katex';

/** Renders an explicit math fence, never scanning surrounding Markdown for delimiters. */
export function renderMarkdownMath(source: string): DocumentFragment {
  const text = source.trim();
  const wrapped =
    (text.startsWith('$$') && text.endsWith('$$')) ||
    (text.startsWith('\\[') && text.endsWith('\\]'));
  const formula = wrapped ? text.slice(2, -2).trim() : text;
  if (!formula) throw new Error('Empty math fence');

  // Keep KaTeX's visual HTML and accessible MathML, but never allow trusted TeX commands.
  const html = katex.renderToString(formula, {
    displayMode: true,
    throwOnError: true,
    trust: false,
    maxSize: 50
  });
  const fragment = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
    RETURN_DOM_FRAGMENT: true
  });
  if (!fragment?.firstElementChild) throw new Error('Missing sanitized formula');
  return fragment;
}
