import type {
  FileSpecifierNavigation,
  FileSpecifierParser,
  NavigationSyntaxDefinition
} from '../types.js';
import { ecmascriptFileSpecifierParser } from './ecmascript.js';
import { markupReferenceAt, markupRegionAt } from './markup-reference.js';
import { findStylesheetReference } from './stylesheet-reference.js';

function find(source: string, position: number): FileSpecifierNavigation {
  const region = markupRegionAt(source, position);
  if (region === undefined) return findReferenceWithoutBlockBoundary(source, position);
  if (region.kind === 'tag') return markupReferenceAt(source, region.target, 'vue');
  if (region.kind === 'non-reference') return { outcome: 'none' };

  const content = source.slice(region.from, region.to);
  const offset = position - region.from;
  const language = region.language;
  let result: FileSpecifierNavigation;
  if (
    region.kind === 'script' &&
    (language === undefined || /^(?:js|jsx|ts|tsx)$/u.test(language))
  ) {
    result = ecmascriptFileSpecifierParser.find(content, offset);
  } else if (region.kind === 'style') {
    const style = language ?? 'css';
    if (style !== 'css' && style !== 'scss' && style !== 'sass' && style !== 'less')
      return { outcome: 'none' };
    result = findStylesheetReference(content, offset, style);
  } else return { outcome: 'none' };

  if (result.outcome !== 'reference') return result;
  const { reference } = result;
  return {
    outcome: 'reference',
    reference: { ...reference, from: region.from + reference.from, to: region.from + reference.to }
  };
}

function findReferenceWithoutBlockBoundary(
  source: string,
  position: number
): FileSpecifierNavigation {
  const ecmascript = ecmascriptFileSpecifierParser.find(source, position);
  if (ecmascript.outcome !== 'none') return ecmascript;
  const lineFrom = source.lastIndexOf('\n', Math.max(0, position - 1)) + 1;
  const stylesheetLanguage = /^[ \t]*@(?:use|forward)\b/iu.test(source.slice(lineFrom, position))
    ? 'scss'
    : 'css';
  return findStylesheetReference(source, position, stylesheetLanguage);
}

export const vueFileSpecifierParser: FileSpecifierParser = { find };

export const vueNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: false,
  id: 'vue',
  parser: vueFileSpecifierParser,
  suffixes: ['.vue'],
  // No bundled Ctags parser; Vue remains a file-reference source only.
  supportsSymbolNavigation: false
} satisfies NavigationSyntaxDefinition;
