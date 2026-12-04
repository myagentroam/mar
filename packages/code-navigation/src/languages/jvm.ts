import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationSyntaxDefinition } from '../types.js';

function find(source: string, position: number) {
  const line = sourceLineAt(source, position);
  const match =
    /^\s*import\s+(?:static\s+)?([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+)\s*;?/du.exec(
      line.text
    );
  return captureAtColumn(
    line.column,
    match,
    1,
    {
      languageId: 'jvm',
      extractorId: 'jvm.import',
      kind: 'namespace'
    },
    line.from
  );
}

export const jvmFileSpecifierParser: FileSpecifierParser = { find };

export const jvmNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'jvm',
  parser: jvmFileSpecifierParser,
  suffixes: ['.java', '.kt', '.kts'],
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
