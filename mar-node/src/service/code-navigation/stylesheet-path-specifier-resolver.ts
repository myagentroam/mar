import { posix } from 'node:path';
import type { NavigationLanguageId } from '@myagentroam/code-navigation';
import type { NavigationResolutionDefinition } from './navigation-resolution-definition.js';
import {
  trailingPathCandidateScore,
  type PathSpecifierResolver
} from './path-specifier-resolver.js';

type StylesheetLanguageId = Extract<
  NavigationLanguageId,
  'css' | 'scss' | 'sass' | 'less' | 'html' | 'vue'
>;

function accepts(value: string): boolean {
  return /^(?:\.\.?\/)?[A-Za-z0-9_./$+@ -]+$/u.test(value);
}

function createResolver(
  languageId: StylesheetLanguageId,
  extensions: readonly string[],
  partials = false
): PathSpecifierResolver {
  const candidates = (currentPath: string, specifier: string) =>
    pathCandidates(currentPath, specifier, extensions, partials);
  const aliasCandidates = (specifier: string) =>
    pathCandidates('', specifier.slice(2), extensions, partials);
  return {
    id: `${languageId}.path-specifier`,
    accepts,
    directPaths: (currentPath, specifier) =>
      specifier.startsWith('@/') ? [] : candidates(currentPath, specifier),
    candidateRanking: (_currentPath, specifier) => {
      // Non-alias paths were already probed directly; scanning cannot add a
      // candidate without changing the path semantics.
      if (!specifier.startsWith('@/')) return undefined;
      const aliases = aliasCandidates(specifier);
      if (aliases.length === 0) return undefined;
      return (path) => trailingPathCandidateScore(path, aliases);
    }
  };
}

function pathCandidates(
  currentPath: string,
  specifier: string,
  extensions: readonly string[],
  partials: boolean
): readonly string[] {
  const resolved = posix.normalize(posix.join(posix.dirname(currentPath), specifier));
  if (resolved === '..' || resolved.startsWith('../')) return [];
  const path = resolved.replace(/^\.\//u, '');
  if (extensions.length === 0 || path.slice(path.lastIndexOf('/') + 1).includes('.')) return [path];
  const base = extensions.flatMap((extension) => [
    `${path}${extension}`,
    `${path}/index${extension}`
  ]);
  if (!partials) return base;
  const directory = posix.dirname(path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  return [...base, ...extensions.map((extension) => posix.join(directory, `_${name}${extension}`))];
}

function definition(
  languageId: StylesheetLanguageId,
  extensions: readonly string[],
  partials = false
): NavigationResolutionDefinition {
  return { languageId, resolver: createResolver(languageId, extensions, partials) };
}

export const cssNavigationResolutionDefinition = definition('css', ['.css']);
export const scssNavigationResolutionDefinition = definition('scss', ['.scss', '.css'], true);
export const sassNavigationResolutionDefinition = definition(
  'sass',
  ['.sass', '.scss', '.css'],
  true
);
export const lessNavigationResolutionDefinition = definition('less', ['.less', '.css']);
// Static markup attributes name actual files, even without a suffix.
export const htmlNavigationResolutionDefinition = definition('html', []);
export const vueNavigationResolutionDefinition = definition('vue', []);
