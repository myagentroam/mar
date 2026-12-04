import {
  type FileSpecifierNavigation,
  type FileSpecifierParser,
  type NavigationSyntaxDefinition
} from '../types.js';
import { markdownProseRanges } from './markdown-prose.js';
import { markupRegionAt } from './markup-reference.js';

const inlineLink =
  /!?\[[^\]\r\n]*\]\(\s*(?:<(?<angle>[^>\r\n]+)>|(?<plain>[^)\s\r\n]+))(?:\s+[^)\r\n]*)?\s*\)/dgu;
const referenceLink = /!?\[([^\]\r\n]+)\]\[([^\]\r\n]*)\]/gu;
const referenceDefinition = /^[ \t]{0,3}\[([^\]\r\n]+)\]:\s*(?:<([^>\r\n]+)>|([^ \t\r\n]+))/gmu;
const autolink = /<([^\s<>"'=]+)>/dgu;

function find(source: string, position: number): FileSpecifierNavigation {
  if (position < 0 || position >= source.length) return { outcome: 'none' };
  const lines = source.split('\n');
  let end = 0;
  const offsets = lines.map((line) => {
    const start = end;
    end += line.length + 1;
    return start;
  });
  const blocks = [...markdownProseRanges(lines)].map(([from, to]) => ({
    from: offsets[from]!,
    to: offsets[to] ?? source.length
  }));
  const block = blocks.find(({ from, to }) => position >= from && position < to);
  if (block === undefined) return { outcome: 'none' };
  const result = findInProse(source.slice(block.from, block.to), position - block.from, (label) => {
    // A definition can be outside the clicked prose block, but not inside a
    // fenced sample. Resolve it only for an actual reference-style click.
    for (const { from, to } of blocks) {
      const value = referenceDefinitionFor(source.slice(from, to), label);
      if (value !== undefined) return value;
    }
    return undefined;
  });
  if (result.outcome !== 'reference' || block.from === 0) return result;
  const { reference } = result;
  return {
    outcome: 'reference',
    reference: {
      ...reference,
      from: reference.from + block.from,
      to: reference.to + block.from
    }
  };
}

function findInProse(
  source: string,
  position: number,
  resolveLabel: (label: string) => string | undefined
): FileSpecifierNavigation {
  if (isInCodeSpan(source, position)) return { outcome: 'none' };
  for (const match of source.matchAll(inlineLink)) {
    if (position < match.index || position >= match.index + match[0].length) continue;
    const angle = match.groups?.angle;
    const plain = match.groups?.plain;
    const value = angle ?? plain;
    // `matchAll` reports capture indices relative to the whole `source`.
    const targetRange =
      angle !== undefined ? match.indices?.groups?.angle : match.indices?.groups?.plain;
    if (targetRange === undefined) continue;
    return fileReferenceAt(position, targetRange, value, 'markdown.inline');
  }
  for (const match of source.matchAll(referenceLink)) {
    const range = [match.index, match.index + match[0].length] as const;
    if (position < range[0] || position >= range[1]) continue;
    const label = normalizeLabel(match[2] === '' ? match[1]! : match[2]!);
    return fileReferenceAt(position, range, resolveLabel(label), 'markdown.reference');
  }
  for (const match of source.matchAll(autolink)) {
    const range = match.indices?.[1];
    if (range === undefined || !isLocalAutolinkTarget(match[1])) continue;
    const reference = fileReferenceAt(position, range, match[1], 'markdown.autolink');
    if (reference.outcome !== 'none') return reference;
  }
  const region = markupRegionAt(source, position);
  const range = region?.kind === 'tag' ? region.target : undefined;
  return range === undefined
    ? { outcome: 'none' }
    : fileReferenceAt(position, range, source.slice(...range), 'markdown.html-attribute');
}

function isLocalAutolinkTarget(value: string | undefined): value is string {
  return value !== undefined && /[./#]/u.test(value);
}

function isInCodeSpan(source: string, position: number): boolean {
  // A span may cross a line break but not a blank line. Clip to the clicked
  // paragraph first so a delimiter in unrelated prose cannot eat a real link.
  let from = 0;
  let to = source.length;
  for (const match of source.matchAll(/\n[ \t\r]*\n/gu)) {
    if (match.index >= position) {
      to = match.index;
      break;
    }
    from = match.index + match[0].length;
  }
  const column = position - from;
  const runs = [...source.slice(from, to).matchAll(/`+/gu)];
  for (let index = 0; index < runs.length; index += 1) {
    const open = runs[index]!;
    if (open.index > column) break;
    const closeIndex = runs.findIndex(
      (run, next) => next > index && run[0].length === open[0].length
    );
    if (closeIndex < 0) continue;
    const close = runs[closeIndex]!;
    if (column < close.index + close[0].length) return true;
    index = closeIndex;
  }
  return false;
}

function fileReferenceAt(
  position: number,
  [from, to]: readonly [number, number],
  target: string | undefined,
  extractorId: string
): FileSpecifierNavigation {
  if (target === undefined || position < from || position >= to) return { outcome: 'none' };
  const parsed = parseTarget(target);
  if (parsed === undefined) return { outcome: 'rejected' };
  return {
    outcome: 'reference',
    reference: {
      value: parsed.path,
      from,
      to,
      languageId: 'markdown',
      extractorId,
      kind: 'relative-file',
      ...(parsed.anchor === undefined ? {} : { anchor: parsed.anchor })
    }
  };
}

function parseTarget(
  target: string
): { readonly path: string; readonly anchor?: string } | undefined {
  if (target.includes('?')) return undefined;
  const hash = target.indexOf('#');
  const path = hash < 0 ? target : target.slice(0, hash);
  const anchor = hash < 0 ? undefined : target.slice(hash + 1);
  if (anchor === '' && hash >= 0) return undefined;
  if (path === '' && anchor !== undefined) return { path: '.', anchor };
  if (!isMarkdownReferencePath(path)) return undefined;
  return { path, ...(anchor === undefined ? {} : { anchor }) };
}

/** The extractor and Node resolver agree on the accepted local destination. */
export function isMarkdownReferencePath(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !/^[a-z][a-z\d+.-]*:|[?#\\\r\n]/iu.test(path);
}

function referenceDefinitionFor(source: string, requestedLabel: string): string | undefined {
  for (const match of source.matchAll(referenceDefinition)) {
    const label = match[1];
    const target = match[2] ?? match[3];
    if (
      label !== undefined &&
      normalizeLabel(label) === requestedLabel &&
      !isInCodeSpan(source, match.index)
    )
      return target;
  }
  return undefined;
}

function normalizeLabel(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLowerCase();
}

export const markdownFileSpecifierParser: FileSpecifierParser = { find };

export const markdownNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: false,
  id: 'markdown',
  parser: markdownFileSpecifierParser,
  suffixes: ['.md', '.markdown'],
  // Product exception: Ctags exposes Markdown headings, but this workbench
  // navigates document anchors instead of offering headings as code symbols.
  supportsSymbolNavigation: false
} satisfies NavigationSyntaxDefinition;
