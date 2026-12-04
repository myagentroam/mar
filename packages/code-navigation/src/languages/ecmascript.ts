import type {
  FileSpecifierNavigation,
  FileSpecifierParser,
  NavigationSyntaxDefinition
} from '../types.js';
import { isExternalOrAbsoluteTarget } from './file-target.js';

const staticImport = /(?:^|[;\r\n])\s*import\s+(?:(?:[^;'"`]*?)\s+from\s+)?(['"])([^'"\r\n]+)\1/dgu;
const staticExport = /(?:^|[;\r\n])\s*export\s+[^;'"`]*?\s+from\s+(['"])([^'"\r\n]+)\1/dgu;

function find(line: string, column: number): FileSpecifierNavigation {
  for (const [extractorId, expression] of [
    [
      'ecmascript.dynamic-module',
      /(?<![$\p{ID_Continue}])import\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/dgu
    ],
    ['ecmascript.require', /(?<![$\p{ID_Continue}])require\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/dgu],
    [
      'typescript.reference-path',
      /\/\/\/\s*<reference\s+path\s*=\s*(['"])([^'"\r\n]+)\1\s*\/?>/dgu
    ],
    [
      'ecmascript.import-meta-url',
      /\bnew\s+URL\s*\(\s*(['"])(\.[^'"\r\n]*)\1\s*,\s*import\.meta\.url\s*\)/dgu
    ],
    ['ecmascript.static-module', staticImport],
    ['ecmascript.static-module', staticExport]
  ] as const) {
    for (const match of line.matchAll(expression)) {
      const value = match[2];
      const range = match.indices?.[2];
      if (value === undefined || range === undefined) continue;
      const [from, to] = range;
      if (column < from || column >= to) continue;
      if (
        (extractorId === 'ecmascript.require' || extractorId === 'ecmascript.dynamic-module') &&
        line.slice(0, match.index).trimEnd().endsWith('.')
      )
        return { outcome: 'none' };
      // Module syntax owns this position. A specifier outside the local
      // reference alphabet is still a recognized module reference, not free
      // text to reinterpret as a declaration name.
      if (isExternalOrAbsoluteTarget(value) || !/^[A-Za-z0-9_@./$-]+$/u.test(value))
        return { outcome: 'rejected' };
      return {
        outcome: 'reference',
        reference: {
          value,
          from,
          to,
          languageId: 'ecmascript',
          extractorId,
          kind: value.startsWith('.') ? 'relative-file' : 'module'
        }
      };
    }
  }
  return { outcome: 'none' };
}

export const ecmascriptFileSpecifierParser: FileSpecifierParser = { find };

export const ecmascriptNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'ecmascript',
  parser: ecmascriptFileSpecifierParser,
  suffixes: ['.js', '.jsx', '.ts', '.tsx', '.mts', '.cts'],
  // `.tsx`, `.mts` and `.cts` have no generated Ctags map of their own, but
  // their declarations live in indexed TypeScript files and remain navigable.
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
