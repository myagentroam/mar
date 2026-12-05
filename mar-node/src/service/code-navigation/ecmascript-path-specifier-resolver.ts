import { posix } from 'node:path';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';
import {
  trailingPathCandidateScore,
  type PathSpecifierResolver
} from './path-specifier-resolver.js';

const importExtensionMappings = [
  { importExtension: '.js', sourceExtensions: ['.ts', '.tsx'] },
  { importExtension: '.jsx', sourceExtensions: ['.tsx'] },
  { importExtension: '.mjs', sourceExtensions: ['.mts'] },
  { importExtension: '.cjs', sourceExtensions: ['.cts'] }
] as const;
const extensionlessSourceExtensions = ['.ts', '.tsx', '.js', '.jsx'] as const;
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.js', 'index.jsx'] as const;

function accepts(value: string): boolean {
  return (
    /^(?:\.\.?\/)[A-Za-z0-9_./$-]+$/u.test(value) ||
    /^@\/[A-Za-z0-9_./$-]+$/u.test(value) ||
    /^(?:@?[A-Za-z0-9_$-]+)(?:\/[A-Za-z0-9_.$-]+)+$/u.test(value)
  );
}

/**
 * Relative imports are fully resolved by `directCandidates`; only aliases and
 * package-style specifiers read the shared workspace candidate snapshot.
 */
function candidateRanking(
  _currentPath: string,
  specifier: string
): ((path: string) => number | undefined) | undefined {
  if (specifier.startsWith('.')) return undefined;
  const candidates = unresolvedCandidates(
    specifier.startsWith('@/') ? specifier.slice(2) : specifier
  );
  return (path) => trailingPathCandidateScore(path, candidates);
}

function directPaths(currentPath: string, specifier: string): readonly string[] {
  if (!specifier.startsWith('.')) return [];
  const resolved = resolveRelative(currentPath, specifier);
  if (resolved === undefined) return [];
  const resolvedCandidates = candidates(resolved);
  return resolvedCandidates.flatMap((candidate) => [
    candidate,
    ...INDEX_FILES.map((index) => `${candidate}/${index}`)
  ]);
}

function resolveRelative(currentPath: string, specifier: string): string | undefined {
  const resolved = posix.normalize(posix.join(posix.dirname(currentPath), specifier));
  if (resolved.startsWith('../') || resolved === '..') return undefined;
  return resolved.replace(/^\.\//u, '');
}

function candidates(path: string): readonly string[] {
  const mapping = importExtensionMappings.find(({ importExtension }) =>
    path.toLowerCase().endsWith(importExtension)
  );
  if (mapping !== undefined) {
    const sourceBase = path.slice(0, -mapping.importExtension.length);
    return [path, ...mapping.sourceExtensions.map((extension) => `${sourceBase}${extension}`)];
  }
  return path.slice(path.lastIndexOf('/') + 1).includes('.')
    ? [path]
    : [path, ...extensionlessSourceExtensions.map((extension) => `${path}${extension}`)];
}

function unresolvedCandidates(specifier: string): readonly string[] {
  return candidates(specifier).flatMap((candidate) => [
    candidate,
    ...INDEX_FILES.map((index) => `${candidate}/${index}`)
  ]);
}

export const ecmascriptPathSpecifierResolver: PathSpecifierResolver = {
  id: 'ecmascript.path-specifier',
  accepts,
  directPaths,
  candidateRanking
};

export const ecmascriptNavigationResolutionDefinition = {
  languageId: 'ecmascript',
  resolver: ecmascriptPathSpecifierResolver
} satisfies NavigationResolutionDefinition;
