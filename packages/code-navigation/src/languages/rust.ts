import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationSyntaxDefinition } from '../types.js';

function find(source: string, position: number) {
  const line = sourceLineAt(source, position);
  const match =
    /^\s*(?:#\s*\[\s*path\s*=\s*"([^"\\]+)"\s*\]\s*)?(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/du.exec(
      line.text
    );
  const result = captureAtColumn(
    line.column,
    match,
    match?.[1] === undefined ? 2 : 1,
    {
      languageId: 'rust',
      extractorId: match?.[1] === undefined ? 'rust.module' : 'rust.path-module',
      kind: match?.[1] === undefined ? 'module' : 'relative-file'
    },
    line.from
  );
  if (result.outcome === 'reference' && match?.[1]?.startsWith('/'))
    return { outcome: 'rejected' } as const;
  return result;
}

export const rustFileSpecifierParser: FileSpecifierParser = { find };

export const rustNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'rust',
  parser: rustFileSpecifierParser,
  suffixes: ['.rs'],
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
