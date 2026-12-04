import { matchesPathSuffix, type PathSpecifierResolver } from './path-specifier-resolver.js';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';

function accepts(value: string): boolean {
  return /^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+$/u.test(value);
}

function candidateRanking(
  _currentPath: string,
  specifier: string
): (path: string) => number | undefined {
  const ranked = candidates(specifier);
  return (path) => {
    const exact = ranked.findIndex((candidate) => matchesPathSuffix(path, candidate));
    return exact < 0 ? undefined : exact * 10_000 + path.length;
  };
}

function candidates(specifier: string): readonly string[] {
  const segments = specifier.split('.');
  return segments.flatMap((_, index) => {
    const value = segments.slice(0, segments.length - index).join('/');
    return ['.java', '.kt', '.kts'].map((suffix) => `${value}${suffix}`);
  });
}

export const jvmPathSpecifierResolver: PathSpecifierResolver = {
  id: 'jvm.path-specifier',
  accepts,
  candidateRanking
};

export const jvmNavigationResolutionDefinition = {
  languageId: 'jvm',
  resolver: jvmPathSpecifierResolver
} satisfies NavigationResolutionDefinition;
