import { matchesPathSuffix, type PathSpecifierResolver } from './path-specifier-resolver.js';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';

function accepts(value: string): boolean {
  return /^(?:[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/u.test(value);
}

function candidateRanking(
  _currentPath: string,
  specifier: string
): (path: string) => number | undefined {
  const suffixes = packageSuffixes(specifier);
  return (path) => {
    if (!path.endsWith('.go')) return undefined;
    const directory = path.slice(0, path.lastIndexOf('/'));
    const index = suffixes.findIndex((suffix) => matchesPathSuffix(directory, suffix));
    return index < 0 ? undefined : index * 10_000 + path.length;
  };
}

function packageSuffixes(specifier: string): readonly string[] {
  const segments = specifier.split('/');
  return segments.length < 2
    ? []
    : segments.slice(0, -1).map((_, index) => segments.slice(index).join('/'));
}

export const goPathSpecifierResolver: PathSpecifierResolver = {
  id: 'go.path-specifier',
  accepts,
  candidateRanking
};

export const goNavigationResolutionDefinition = {
  languageId: 'go',
  resolver: goPathSpecifierResolver
} satisfies NavigationResolutionDefinition;
