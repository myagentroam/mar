import type {
  ConversationFileProjection as File,
  ConversationFileReadResult
} from '@myagentroam/protocol';
import { projectedFilePath } from '../../service/conversation-file-preview-service.js';
import { previewLocation, type HtmlDocumentLoader } from '../workspace/html-preview-document.js';

export interface PreviewFiles {
  resolve(path: string): Promise<File | undefined>;
  read(
    id: string,
    offset: number,
    limit: number,
    signal: AbortSignal
  ): Promise<ConversationFileReadResult>;
}
const limit = 16 * 1024 * 1024;

const types: Record<string, string> = {
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  gif: 'image/gif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  webm: 'video/webm'
};

function dataUrl(bytes: Uint8Array<ArrayBuffer>, type: string) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(new Blob([bytes], { type }));
  });
}

/** Materialize static assets using existing versioned chat reads. Never insert
 * these nodes in the workbench DOM or expose a file token to page scripts. */
export function conversationHtmlLoader(initial: File, files: PreviewFiles): HtmlDocumentLoader {
  const entry = projectedFilePath(initial);
  const directory = entry.split('/')[0] + '/';
  return async (path, signal) => {
    if (!path.startsWith(directory)) throw new Error('CONVERSATION_FILE_INVALID');
    const file = path === entry ? initial : await files.resolve(path);
    if (!file || file.conversationId !== initial.conversationId)
      throw new Error('CONVERSATION_FILE_NOT_FOUND');
    const decoder = new TextDecoder();
    let remaining = limit;
    async function bytes(target: File) {
      signal.throwIfAborted();
      if (target.conversationId !== initial.conversationId || target.size > remaining)
        throw new Error('CONVERSATION_FILE_TOO_LARGE');
      const result = await files.read(target.id, 0, remaining, signal);
      signal.throwIfAborted();
      if (!result.eof || result.bytes.length > remaining)
        throw new Error('CONVERSATION_FILE_TOO_LARGE');
      remaining -= result.bytes.length;
      return result.bytes;
    }
    const source = decoder.decode(await bytes(file));
    const doc = document.implementation.createHTMLDocument();
    doc.documentElement.innerHTML = source;
    for (const tag of doc.querySelectorAll('base,meta[http-equiv],iframe,object,embed'))
      tag.remove();
    const cache = new Map<string, string>();
    async function asset(owner: File, href: string, style = false): Promise<string> {
      if (href.startsWith('data:') || href.startsWith('#')) return href;
      const target = previewLocation(projectedFilePath(owner), href);
      if (!target || !target.path.startsWith(directory)) return '';
      const type = types[target.path.split('.').pop()!.toLowerCase()];
      if (!type || (style && type === 'text/css')) return '';
      // Cache the file once; SVG fragments belong to individual references.
      const fragment = target.hash ? '#' + encodeURIComponent(target.hash) : '';
      const existing = cache.get(target.path);
      if (existing) return existing + fragment;
      signal.throwIfAborted();
      const resource = await files.resolve(target.path);
      if (!resource) return '';
      const content = await bytes(resource);
      const url = await dataUrl(
        type === 'text/css'
          ? new TextEncoder().encode(await css(resource, decoder.decode(content)))
          : content,
        type
      );
      cache.set(target.path, url);
      return url + fragment;
    }
    async function css(owner: File, source: string) {
      let result = '',
        start = 0;
      // Skip comments and string literals before matching resource references.
      const tokens =
        /\/\*.*?(?:\*\/|$)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^()'"\s]+))\s*\)/gisu;
      for (const match of source.matchAll(tokens)) {
        const href = match[1] ?? match[2] ?? match[3];
        if (!href || href.startsWith('#') || href.startsWith('data:')) continue;
        const url = await asset(owner, href, true);
        result += source.slice(start, match.index) + `url("${url}")`;
        start = match.index + match[0].length;
      }
      return result + source.slice(start);
    }
    for (const el of doc.querySelectorAll(
      'script[src],img[src],source[src],video[src],audio[src],link[rel~="stylesheet"],link[rel~="icon"]'
    )) {
      const name = el.localName === 'link' ? 'href' : 'src';
      const url = await asset(file, el.getAttribute(name) ?? '');
      if (url) el.setAttribute(name, url);
      else el.removeAttribute(name);
    }
    for (const el of doc.querySelectorAll('style'))
      el.textContent = await css(file, el.textContent ?? '');
    for (const el of doc.querySelectorAll('[style]'))
      el.setAttribute('style', await css(file, el.getAttribute('style')!));
    const icon = doc.querySelector('link[rel~="icon"]')?.getAttribute('href');
    return {
      html: doc.documentElement.outerHTML,
      icon: icon?.startsWith('data:image/') && icon.length <= 65536 ? icon : undefined
    };
  };
}
