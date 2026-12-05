import { matchesPathSuffix, type PathSpecifierResolver } from './path-specifier-resolver.js';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';

function accepts(value: string): boolean {
  return /^[\p{L}_\p{Nl}][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}]*(?:\.[\p{L}_\p{Nl}][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}]*)*$/u.test(
    value
  );
}

function candidateRanking(
  _currentPath: string,
  specifier: string
): (path: string) => number | undefined {
  const suffixes = namespaceSuffixes(specifier);
  return (path) => {
    if (!path.endsWith('.cs')) return undefined;
    const index = suffixes.findIndex(
      (suffix) =>
        matchesPathSuffix(path, `${suffix}.cs`) ||
        path.startsWith(`${suffix}/`) ||
        path.includes(`/${suffix}/`)
    );
    return index < 0 ? undefined : index * 10_000 + path.length;
  };
}

function namespaceSuffixes(specifier: string): readonly string[] {
  const segments = specifier.split('.');
  return segments.map((_, index) => segments.slice(index).join('/'));
}

export const csharpPathSpecifierResolver: PathSpecifierResolver = {
  id: 'csharp.path-specifier',
  accepts,
  candidateRanking
};

export const csharpNavigationResolutionDefinition = {
  languageId: 'csharp',
  resolver: csharpPathSpecifierResolver
} satisfies NavigationResolutionDefinition;
