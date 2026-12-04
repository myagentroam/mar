import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationSyntaxDefinition } from '../types.js';

const importPath =
  /^\s*(?:\.|[\p{L}_][\p{L}\p{Nd}_]*)?\s*(["`])([^"`\\\r\n]+)\1\s*;?\s*(?:\/\/.*)?$/du;
// Look for group delimiters only outside comments and literals in the window.
const importContextToken =
  /^(?<open>[\t ]*import[\t ]*\([\t ]*(?:\/\/[^\r\n]*)?\r?$)|^(?<close>[\t ]*\)[\t ]*;?[\t ]*(?:\/\/[^\r\n]*)?\r?$)|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|`[^`]*(?:`|(?![\s\S]))|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'/gmu;

function find(source: string, position: number) {
  const line = sourceLineAt(source, position);
  const prefix = /^\s*import(?=[\t "`])/u.exec(line.text)?.[0].length;
  const from = prefix ?? 0;
  const match = importPath.exec(line.text.slice(from));
  if (match === null) return { outcome: 'none' } as const;
  const context = importContextAt(source, line.from);
  if (context === 'opaque' || (prefix === undefined && context !== 'group'))
    return { outcome: 'none' } as const;
  return captureAtColumn(
    line.column - from,
    match,
    2,
    {
      languageId: 'go',
      extractorId: 'go.import',
      kind: 'module'
    },
    line.from + from
  );
}

function importContextAt(source: string, lineStart: number): 'opaque' | 'group' | 'outside' {
  let withinImportBlock = false;
  for (const token of source.matchAll(importContextToken)) {
    if (token.index >= lineStart) break;
    if (token.index + token[0].length > lineStart) return 'opaque';
    if (token.groups?.open !== undefined) withinImportBlock = true;
    if (token.groups?.close !== undefined) withinImportBlock = false;
  }
  return withinImportBlock ? 'group' : 'outside';
}

export const goFileSpecifierParser: FileSpecifierParser = { find };

export const goNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: true,
  id: 'go',
  parser: goFileSpecifierParser,
  suffixes: ['.go'],
  supportsSymbolNavigation: true
} satisfies NavigationSyntaxDefinition;
