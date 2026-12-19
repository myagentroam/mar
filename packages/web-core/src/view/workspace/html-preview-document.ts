import bridge from './html-frame-bridge.js?raw';

export type HtmlPresentation = { label: string; imageUrl?: string | undefined; loading: boolean };
export interface HtmlDocumentSource {
  html: string;
  base?: string;
  icon?: string | undefined;
}
export type HtmlFrameSource =
  { document: string; icon?: string | undefined } | { url: string; icon?: string | undefined };
export type HtmlDocumentLoader = (
  path: string,
  signal: AbortSignal
) => Promise<HtmlDocumentSource | { url: string }>;
/** Resolve projected file segments before URL normalization can clamp excess '..' at root. */
export function previewLocation(file: string, href: string, currentSearch = '') {
  const value = href.trim().replaceAll('\\', '/');
  if (!value || /^[a-z][a-z\d+.-]*:|^\/|\p{Cc}/iu.test(value)) return;
  try {
    const fragment = value.indexOf('#');
    const hash = fragment < 0 ? '' : decodeURIComponent(value.slice(fragment + 1));
    const link = value.split('#', 1)[0]!;
    const query = link.indexOf('?');
    const relative = query < 0 ? link : link.slice(0, query);
    const search = query < 0 ? (relative ? '' : currentSearch) : link.slice(query);
    if (!relative) return { path: file, search, hash };
    const parts = file.split('/').slice(0, -1);
    const segments = relative.split('/').map(decodeURIComponent);
    for (const segment of segments) {
      if (!segment || /[/\\\p{Cc}]/u.test(segment)) return;
      if (segment === '..') {
        if (!parts.length) return;
        parts.pop();
      } else if (segment !== '.') parts.push(segment);
    }
    if (segments.at(-1) === '.' || segments.at(-1) === '..') return;
    return { path: parts.join('/'), search, hash };
  } catch {
    return;
  }
}

// The shell's frame-src also governs navigation initiated *by* the inner
// document. The sandbox gives both documents opaque origins, even on Console.
export function htmlPreviewShell(source: HtmlDocumentSource, title: string) {
  const base = source.base ? new URL(source.base, location.href) : undefined;
  const prefix = base?.pathname.match(/^\/api\/html-preview\/grants\/[a-f0-9]{64}\/files\//u)?.[0];
  const resources = prefix && base ? base.origin + prefix : '';
  const policy = `default-src 'none'; frame-src 'none'; form-action 'none'; worker-src 'none'; base-uri ${resources || "'none'"}; script-src 'unsafe-inline' data: ${resources}; style-src 'unsafe-inline' data: ${resources}; img-src data: blob: ${resources}; media-src data: blob: ${resources}; font-src data: ${resources}; connect-src ${resources || "'none'"}`;
  const escape = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const baseTag = base ? `<base href="${escape(base.href)}">` : '';
  const content = `<!doctype html>${baseTag}<script>${bridge}</script>${source.html}`;
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="color-scheme" content="light dark"><style>:root{color-scheme:light dark}body{margin:0}iframe{display:block;border:none;width:100vw;height:100vh}</style><iframe title="${escape(title)}" srcdoc="${escape(content)}"></iframe>`;
}
