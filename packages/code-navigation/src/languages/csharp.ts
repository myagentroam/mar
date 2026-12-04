import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationSyntaxDefinition } from '../types.js';

const usingDirective =
  /^\s*(?:global\s+)?using\s+(?:(?:static\s+)|(?:[\p{L}_][\p{L}\p{N}_]*\s*=\s*))?([\p{L}_\p{Nl}][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}]*(?:\.[\p{L}_\p{Nl}][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}]*)*)\s*;/du;

function find(source: string, position: number) {
  const line = sourceLineAt(source, position);
  const match = usingDirective.exec(line.text);
  return captureAtColumn(
    line.column,
    match,
    1,
    {
      languageId: 'csharp',
      extractorId: 'csharp.using',
      kind: 'namespace'
    },
    line.from
  );
}

export const csharpFileSpecifierParser: FileSpecifierParser = { find };

export const csharpNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'csharp',
  parser: csharpFileSpecifierParser,
  suffixes: ['.cs'],
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
