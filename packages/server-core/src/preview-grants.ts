import { randomBytes } from 'node:crypto';
import { htmlPreviewResourcePath } from './html-preview-resource.js';

/** Share and account grants have independent owners. Reads never extend the deadline. */
export function previewGrants<T extends object>() {
  const entries = new Map<string, T & { expiresAt: number }>();
  return {
    issue(value: T) {
      const now = Date.now();
      for (const [key, entry] of entries) {
        if (entry.expiresAt > now) break;
        entries.delete(key);
      }
      if (entries.size >= 4096) throw new Error('FILE_PREVIEW_UNAVAILABLE');
      const ticket = randomBytes(32).toString('hex');
      entries.set(ticket, { ...value, expiresAt: now + 60 * 60 * 1000 });
      return ticket;
    },
    get(ticket: string) {
      const entry = entries.get(ticket);
      if (entry && entry.expiresAt > Date.now()) return entry;
      entries.delete(ticket);
    }
  };
}

export function previewLinkPath(value: unknown) {
  const path = htmlPreviewResourcePath(value);
  return path && !/^(?:[a-z]:|\.mar\/temp-files\/)/iu.test(path) ? path : undefined;
}

/** Only resources referenced by the served document, modules and styles may be
 * fetched with a transferable grant. Never turn a site link into a file browser. */
export function recordPreviewReferences(allowed: Set<string>, path: string, text: string) {
  const markdown = /\.(md|markdown)$/iu.test(path);
  const script = /\b(?:import\s*\(?|from|fetch\s*\()\s*(?:"([^"]+)"|'([^']+)')/gu;
  const css = /(?:\burl\(\s*|@import\s+)(?:"([^"]+)"|'([^']+)'|([^"'\s()]+))/giu;
  function* references() {
    if (markdown) {
      yield* text.matchAll(/!\[[^\]\n]*\]\(<?([^\s)>]+)|<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)/giu);
    } else if (/\.m?js$/iu.test(path)) yield* text.matchAll(script);
    else if (/\.css$/iu.test(path)) yield* text.matchAll(css);
    else {
      const markup = text.replace(/<!--[\s\S]*?-->/gu, '');
      for (const tag of markup.matchAll(
        /<(img|link|script|source|video|audio|track|a|area|image|use)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/giu
      )) {
        const navigation = /^(a|area)$/iu.test(tag[1]!);
        for (const attr of tag[2]!.matchAll(
          /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu
        )) {
          const name = attr[1]!.toLowerCase();
          if (navigation ? name !== 'href' : !['href', 'src', 'poster'].includes(name)) continue;
          const value = attr[2] ?? attr[3] ?? attr[4]!;
          yield { value, navigation };
        }
      }
      for (const part of markup.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/giu))
        yield* part[2]!.matchAll(part[1]!.toLowerCase() === 'script' ? script : css);
      for (const attr of markup.matchAll(/<[^>]+\sstyle\s*=\s*(["'])(.*?)\1/giu))
        yield* attr[2]!.matchAll(css);
    }
  }
  const base = new URL(
    path.split('/').map(encodeURIComponent).join('/'),
    'https://site.invalid/files/'
  );
  for (const match of references()) {
    if (allowed.size >= 512) break;
    const value = ('value' in match ? match.value : match.slice(1).find(Boolean))
      ?.trim()
      .replaceAll('&amp;', '&');
    if (!value || /^(?:[a-z]+:|[/\\])/iu.test(value)) continue;
    try {
      const url = new URL(value, base);
      if (url.origin !== base.origin || !url.pathname.startsWith('/files/')) continue;
      const target = previewLinkPath(decodeURIComponent(url.pathname.slice(7)));
      // A navigation target must itself be HTML, regardless of the query or fragment.
      if (!target || ('navigation' in match && match.navigation && !/\.html?$/iu.test(target)))
        continue;
      if (
        markdown
          ? /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/iu.test(target)
          : /\.(?:html?|m?js|css|json|txt|csv|wasm|svg|png|jpe?g|gif|webp|avif|bmp|ico|woff2?|ttf|otf|mp[34]|webm|wav|ogg|vtt)$/iu.test(
              target
            )
      )
        allowed.add(target);
    } catch {
      /* Malformed document URLs do not authorize a resource. */
    }
  }
}
