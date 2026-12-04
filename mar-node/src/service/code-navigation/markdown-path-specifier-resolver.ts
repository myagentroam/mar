import { posix } from 'node:path';
import { isMarkdownReferencePath, markdownProseRanges } from '@myagentroam/code-navigation';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';
import type { PathSpecifierResolver } from './path-specifier-resolver.js';

function candidates(currentPath: string, specifier: string): readonly string[] {
  if (specifier === '.') return [currentPath];
  const resolved = posix.normalize(posix.join(posix.dirname(currentPath), specifier));
  if (resolved === '..' || resolved.startsWith('../')) return [];
  const path = resolved.replace(/^\.\//u, '');
  return path.includes('.')
    ? [path]
    : [path, `${path}.md`, `${path}.markdown`, `${path}/README.md`, `${path}/readme.md`];
}

export function markdownAnchorLine(source: string, anchor: string): number | undefined {
  const requested = markdownAnchorSlug(anchor);
  if (requested === '') return undefined;
  const counts = new Map<string, number>();
  const lines = source.split(/\r?\n/u);
  for (const [from, to] of markdownProseRanges(lines)) {
    for (let index = from; index < to; index += 1) {
      const heading = markdownHeading(lines[index]!, index + 1 < to ? lines[index + 1] : undefined);
      if (heading === undefined) continue;
      const base = markdownAnchorSlug(heading);
      if (base === '') continue;
      const count = counts.get(base) ?? 0;
      counts.set(base, count + 1);
      const slug = count === 0 ? base : `${base}-${count}`;
      if (slug === requested) return index + 1;
    }
  }
  return undefined;
}

function markdownHeading(line: string, nextLine: string | undefined): string | undefined {
  const atx = /^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(line);
  if (atx !== null) return atx[1];
  const underline = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/u.test(nextLine ?? '');
  return underline && line.trim().length > 0 ? line : undefined;
}

function markdownAnchorSlug(value: string): string {
  return decodeURIComponentSafe(value)
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/gu, '')
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .replace(/[\s-]+/gu, '-');
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export const markdownPathSpecifierResolver: PathSpecifierResolver = {
  id: 'markdown.path-specifier',
  accepts: isMarkdownReferencePath,
  directPaths: candidates,
  anchorLine: markdownAnchorLine
};

export const markdownNavigationResolutionDefinition = {
  languageId: 'markdown',
  resolver: markdownPathSpecifierResolver
} satisfies NavigationResolutionDefinition;
