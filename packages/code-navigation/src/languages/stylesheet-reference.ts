import type {
  FileSpecifierNavigation,
  FileSpecifierParser,
  NavigationLanguageId
} from '../types.js';
import { isExternalOrAbsoluteTarget, localWorkspaceFileTarget } from './file-target.js';

// Scan comments and ordinary strings as whole tokens; their contents are not
// directives. A recognized import/URL consumes its own argument first.
const blockComment = /\/\*[\s\S]*?(?:\*\/|$)/u.source;
const lineComment = /\/\/[^\r\n]*/u.source;
const stylesheetImport =
  /@(?<directive>import|use|forward)\b(?:\s+(?<options>\([^)]*\)))?\s+(?:url\(\s*)?(?<quote>["'])(?<importPath>[^"'\r\n]+)\k<quote>/u
    .source;
const stylesheetUrl =
  /(?<![-\w])url\(\s*(?<urlQuote>["']?)(?<urlPath>[^"'()\s\r\n]+)\k<urlQuote>\s*\)/u.source;
const literal = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/u.source;
const cssTokens = new RegExp(
  [blockComment, stylesheetImport, stylesheetUrl, literal].join('|'),
  'dgiu'
);
const preprocessorTokens = new RegExp([lineComment, cssTokens.source].join('|'), 'dgiu');

export function createStylesheetFileSpecifierParser(
  languageId: Extract<NavigationLanguageId, 'css' | 'scss' | 'sass' | 'less'>
): FileSpecifierParser {
  return {
    find: (source, position) => findStylesheetReference(source, position, languageId)
  };
}

export function findStylesheetReference(
  source: string,
  position: number,
  languageId: Extract<NavigationLanguageId, 'css' | 'scss' | 'sass' | 'less'>
): FileSpecifierNavigation {
  const expression = languageId === 'css' ? cssTokens : preprocessorTokens;
  for (const match of source.matchAll(expression)) {
    if (match.index > position) break;
    const directive = match.groups?.directive;
    const extractor = directive === undefined ? 'url' : 'import';
    const group = directive === undefined ? 'urlPath' : 'importPath';
    const value = match.groups?.[group];
    const range = match.indices?.groups?.[group];
    if (value === undefined || range === undefined) continue;
    const [from, to] = range;
    if (position < from || position >= to) continue;
    if (match.groups?.options !== undefined && languageId !== 'less')
      return { outcome: 'rejected' };
    // Sass module directives are not CSS or Less imports.
    if (
      directive !== undefined &&
      directive.toLowerCase() !== 'import' &&
      languageId !== 'scss' &&
      languageId !== 'sass'
    )
      return { outcome: 'rejected' };
    const target = localWorkspaceFileTarget(value);
    if (target === undefined)
      return isExternalOrAbsoluteTarget(value) ? { outcome: 'rejected' } : { outcome: 'none' };
    return {
      outcome: 'reference',
      reference: {
        value: target,
        from,
        to,
        languageId,
        extractorId: `${languageId}.${extractor}`,
        kind: 'relative-file'
      }
    };
  }
  return { outcome: 'none' };
}
