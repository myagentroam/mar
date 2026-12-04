import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationSyntaxDefinition } from '../types.js';

const fromImport =
  /^\s*from\s+(\.*(?:[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)?)\s+import\b/du;
const importClause =
  /\s*([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)(?:\s+as\s+[\p{L}_][\p{L}\p{N}_]*)?\s*(,|(?=$|[#;]))/duy;

function find(source: string, position: number): ReturnType<FileSpecifierParser['find']> {
  const line = sourceLineAt(source, position);
  const from = fromImport.exec(line.text);
  // `from` owns the package; its imported members and aliases are not paths.
  if (from?.[1])
    return captureAtColumn(
      line.column,
      from,
      1,
      {
        languageId: 'python',
        extractorId: 'python.import',
        kind: from[1].startsWith('.') ? 'relative-file' : 'namespace'
      },
      line.from
    );
  const prefix = /^\s*import\s+/u.exec(line.text);
  if (prefix !== null) {
    importClause.lastIndex = prefix[0].length;
    for (
      let match = importClause.exec(line.text);
      match !== null;
      match = importClause.exec(line.text)
    ) {
      const result = captureAtColumn(
        line.column,
        match,
        1,
        {
          languageId: 'python',
          extractorId: 'python.import',
          kind: 'namespace'
        },
        line.from
      );
      if (result.outcome !== 'none') return result;
      if (match[2] !== ',') break;
    }
  }
  return { outcome: 'none' };
}

export const pythonFileSpecifierParser: FileSpecifierParser = { find };

export const pythonNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'python',
  parser: pythonFileSpecifierParser,
  suffixes: ['.py', '.pyw'],
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
