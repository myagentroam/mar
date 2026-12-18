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
    signal: AbortSignal,
    mode: 'whole'
  ): Promise<ConversationFileReadResult>;
}
const limit = 16 * 1024 * 1024;

// Each occurrence costs space, even when the underlying file was read only once.
class ExpansionBudget {
  constructor(private remaining: number) {}

  reserve(length: number) {
    this.remaining -= length;
    if (this.remaining < 0) throw new Error('CONVERSATION_FILE_TOO_LARGE');
  }

  // Each complete quartet of Base64 characters can hold three stylesheet bytes.
  stylesheet(overhead: number) {
    return new ExpansionBudget(3 * Math.floor((this.remaining - overhead) / 4));
  }
}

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
  // A temporary attachment has no sibling files. Never resolve its relative
  // references against the conversation's persistent files.
  const directory = initial.category === 'ATTACHMENT' ? undefined : entry.split('/')[0] + '/';
  return async (path, signal) => {
    if (path !== entry && (!directory || !path.startsWith(directory)))
      throw new Error('CONVERSATION_FILE_INVALID');
    const file = path === entry ? initial : await files.resolve(path);
    if (!file || file.conversationId !== initial.conversationId)
      throw new Error('CONVERSATION_FILE_NOT_FOUND');
    const decoder = new TextDecoder();
    let remaining = limit;
    async function bytes(target: File) {
      signal.throwIfAborted();
      if (target.conversationId !== initial.conversationId)
        throw new Error('CONVERSATION_FILE_NOT_FOUND');
      const result = await files.read(target.id, 0, remaining, signal, 'whole');
      signal.throwIfAborted();
      if (!result.eof || result.bytes.length > remaining)
        throw new Error('CONVERSATION_FILE_TOO_LARGE');
      remaining -= result.bytes.length;
      return result.bytes;
    }
    const source = decoder.decode(await bytes(file));
    const pageBudget = new ExpansionBudget(remaining);
    const doc = document.implementation.createHTMLDocument();
    doc.documentElement.innerHTML = source;
    for (const tag of doc.querySelectorAll('base,meta[http-equiv],iframe,object,embed'))
      tag.remove();
    const cache = new Map<string, string>();
    async function asset(
      owner: File,
      href: string,
      styleBudget?: ExpansionBudget
    ): Promise<string> {
      if (href.startsWith('data:') || href.startsWith('#')) return href;
      const target = previewLocation(projectedFilePath(owner), href);
      if (!directory || !target || !target.path.startsWith(directory)) return '';
      const type = types[target.path.split('.').pop()!.toLowerCase()];
      if (!type || (styleBudget && type === 'text/css')) return '';
      // Cache the file once; SVG fragments belong to individual references.
      const fragment = target.hash ? '#' + encodeURIComponent(target.hash) : '';
      const existing = cache.get(target.path);
      const budget = styleBudget ?? pageBudget;
      if (existing) {
        budget.reserve(existing.length + fragment.length);
        return existing + fragment;
      }
      signal.throwIfAborted();
      const resource = await files.resolve(target.path);
      if (!resource) return '';
      const content = await bytes(resource);
      // Bound the intermediate stylesheet separately. The document pays for its
      // encoded form, not both the nested URLs and the enclosing stylesheet.
      const overhead = `data:${type};base64,`.length + fragment.length;
      let payload = content;
      if (type === 'text/css') {
        const sheet = budget.stylesheet(overhead);
        sheet.reserve(content.length);
        payload = new TextEncoder().encode(await css(resource, decoder.decode(content), sheet));
      }
      budget.reserve(overhead + 4 * Math.ceil(payload.length / 3));
      const url = await dataUrl(payload, type);
      cache.set(target.path, url);
      return url + fragment;
    }
    async function css(owner: File, source: string, budget = pageBudget) {
      let result = '',
        start = 0;
      // Skip comments and string literals before matching resource references.
      const tokens =
        /\/\*.*?(?:\*\/|$)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^()'"\s]+))\s*\)/gisu;
      for (const match of source.matchAll(tokens)) {
        const href = match[1] ?? match[2] ?? match[3];
        if (!href || href.startsWith('#') || href.startsWith('data:')) continue;
        const url = await asset(owner, href, budget);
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
    // Serialization can also grow markup through quoting and entity escaping.
    const html = doc.documentElement.outerHTML;
    if (html.length > limit || (html.length > limit / 3 && new Blob([html]).size > limit))
      throw new Error('CONVERSATION_FILE_TOO_LARGE');
    return {
      html,
      icon: icon?.startsWith('data:image/') && icon.length <= 65536 ? icon : undefined
    };
  };
}
