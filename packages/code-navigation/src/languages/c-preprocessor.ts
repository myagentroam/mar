import { captureAtColumn, sourceLineAt } from '../source-ranges.js';
import { type FileSpecifierParser, type NavigationLanguageId } from '../types.js';
import { isExternalOrAbsoluteTarget } from './file-target.js';

export function createCPreprocessorFileSpecifierParser(
  languageId: Extract<
    NavigationLanguageId,
    'c' | 'cpp' | 'objective-c' | 'objective-cpp' | 'c-family'
  >
): FileSpecifierParser {
  return {
    find(source: string, position: number) {
      const line = preprocessorDirectiveAt(source, position);
      const match = /^\s*#\s*(?:include|import)\s*(?:\\\s*)*(?:"([^"\r\n]+)"|<([^>\r\n]+)>)/du.exec(
        line.text
      );
      // Delimiters do not decide workspace reachability. Node resolves either
      // spelling against workspace files only, never system include paths.
      const result = captureAtColumn(
        line.column,
        match,
        match?.[1] === undefined ? 2 : 1,
        {
          languageId,
          extractorId: `${languageId}.include`,
          kind: 'include'
        },
        line.from
      );
      return result.outcome === 'reference' && isExternalOrAbsoluteTarget(result.reference.value)
        ? { outcome: 'rejected' }
        : result;
    }
  };
}

function preprocessorDirectiveAt(
  source: string,
  position: number
): { readonly text: string; readonly column: number; readonly from: number } {
  const current = sourceLineAt(source, position);
  let from = current.from;
  while (from > 0) {
    const previous = sourceLineAt(source, from - 1);
    if (!previous.text.trimEnd().endsWith('\\')) break;
    from = previous.from;
  }
  return {
    text: source.slice(from, current.from + current.text.length),
    column: position - from,
    from
  };
}
