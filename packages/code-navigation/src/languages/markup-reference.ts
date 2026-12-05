import type {
  FileSpecifierNavigation,
  FileSpecifierParser,
  NavigationLanguageId
} from '../types.js';
import { isExternalOrAbsoluteTarget, localWorkspaceFileTarget } from './file-target.js';

export function createMarkupFileSpecifierParser(
  languageId: Extract<NavigationLanguageId, 'html' | 'vue'>
): FileSpecifierParser {
  return {
    find: (source, position) => findMarkupReference(source, position, languageId)
  };
}

export function findMarkupReference(
  source: string,
  position: number,
  languageId: Extract<NavigationLanguageId, 'html' | 'vue'>
): FileSpecifierNavigation {
  const region = markupRegionAt(source, position);
  return markupReferenceAt(source, region?.kind === 'tag' ? region.target : undefined, languageId);
}

export function markupReferenceAt(
  source: string,
  range: readonly [number, number] | undefined,
  languageId: Extract<NavigationLanguageId, 'html' | 'vue'>
): FileSpecifierNavigation {
  if (range === undefined) return { outcome: 'none' };
  const [from, to] = range;
  const value = source.slice(from, to);
  const target = localWorkspaceFileTarget(value);
  if (target === undefined)
    return isExternalOrAbsoluteTarget(value) ? { outcome: 'rejected' } : { outcome: 'none' };
  return {
    outcome: 'reference',
    reference: {
      value: target,
      from,
      to,
      languageId,
      extractorId: `${languageId}.attribute`,
      kind: 'relative-file'
    }
  };
}

type MarkupRegion =
  | { readonly kind: 'tag'; readonly target: readonly [number, number] | undefined }
  | {
      readonly kind: 'script' | 'style';
      readonly from: number;
      readonly to: number;
      readonly language: string | undefined;
    }
  | { readonly kind: 'non-reference' };

/** Shared bounded markup scan. Attribute values are consumed whole; comments
 * and raw text are opaque to attribute matching. Vue uses the same block offsets
 * to delegate to the owning parser instead of trying unrelated grammars. */
export function markupRegionAt(source: string, position: number): MarkupRegion | undefined {
  let templates = 0;
  for (let at = source.indexOf('<'); at >= 0 && at <= position; at = source.indexOf('<', at + 1)) {
    if (source.startsWith('<!--', at)) {
      const end = source.indexOf('-->', at + 4);
      if (end < 0 || position < end + 3) return { kind: 'non-reference' };
      at = end + 2;
      continue;
    }
    const header = /^(\/?)([a-z][a-z0-9:_-]*)(?=[\s/>])/iu.exec(source.slice(at + 1));
    if (header === null) continue;
    const name = header[2]!.toLowerCase();
    const tag = readTag(source, at + 1 + header[0].length, position);
    if (tag === undefined) continue;
    if (position < tag.end)
      return { kind: 'tag', target: header[1] === '' ? tag.target : undefined };
    at = tag.end - 1;
    if (header[1] === '/') {
      if (name === 'template' && templates > 0) templates -= 1;
      continue;
    }
    if (tag.selfClosing) continue;
    if (name === 'template') templates += 1;
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title') {
      const close = new RegExp(`</${name}\\s*>`, 'giu');
      close.lastIndex = tag.end;
      const end = close.exec(source);
      const to = end?.index ?? source.length;
      if (position < to) {
        return templates === 0 && (name === 'script' || name === 'style')
          ? { kind: name, from: tag.end, to, language: tag.language }
          : { kind: 'non-reference' };
      }
      // Do not let less-than signs in raw text become opening tags.
      at = to - 1;
    }
  }
  return templates > 0 ? { kind: 'non-reference' } : undefined;
}

function readTag(source: string, start: number, position: number) {
  let index = start;
  let target: readonly [number, number] | undefined;
  let language: string | undefined;
  while (index < source.length) {
    while (/\s/u.test(source[index] ?? '')) index += 1;
    if (source[index] === '>' || source.startsWith('/>', index)) {
      const selfClosing = source[index] === '/';
      return { end: index + (selfClosing ? 2 : 1), selfClosing, target, language };
    }
    const attribute = index;
    while (/[^\s=<>/]/u.test(source[index] ?? '')) index += 1;
    if (index === attribute) break;
    const name = source.slice(attribute, index).toLowerCase();
    while (/\s/u.test(source[index] ?? '')) index += 1;
    if (source[index] !== '=') continue;
    index += 1;
    while (/\s/u.test(source[index] ?? '')) index += 1;
    const quote = source[index];
    const quoted = quote === '"' || quote === "'";
    const from = quoted ? index + 1 : index;
    if (quoted) {
      index = source.indexOf(quote, from);
      if (index < 0) break;
    } else {
      while (/[^\s<>]/u.test(source[index] ?? '')) index += 1;
    }
    if ((name === 'src' || name === 'href') && position >= from && position < index)
      target = [from, index];
    if (name === 'lang') language = source.slice(from, index).toLowerCase();
    if (quoted) index += 1;
  }
  return undefined;
}
