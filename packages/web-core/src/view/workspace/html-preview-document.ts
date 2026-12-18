import bridge from './html-frame-bridge.js?raw';

export type HtmlPresentation = { label: string; imageUrl?: string | undefined; loading: boolean };
export interface HtmlDocumentSource {
  html: string;
  base?: string;
  icon?: string | undefined;
}
export type HtmlDocumentLoader = (path: string, signal: AbortSignal) => Promise<HtmlDocumentSource>;
const root = 'https://preview.invalid/';
/** Resolve from the projected directory, never from the Console URL. */
export function previewLocation(file: string, href: string) {
  const value = href.trim().replaceAll('\\', '/');
  if (!value || /^[a-z][a-z\d+.-]*:|^\/|\p{Cc}/iu.test(value)) return;
  const base = root + file.split('/').map(encodeURIComponent).join('/');
  try {
    const url = new URL(value, base);
    const path = decodeURIComponent(url.pathname.slice(1));
    if (
      url.origin + '/' !== root ||
      /\p{Cc}/u.test(path) ||
      path.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\\'))
    )
      return;
    return { path, hash: decodeURIComponent(url.hash.slice(1)) };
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
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><style>body{margin:0}iframe{display:block;border:none;width:100vw;height:100vh}</style><iframe title="${escape(title)}" srcdoc="${escape(content)}"></iframe>`;
}
