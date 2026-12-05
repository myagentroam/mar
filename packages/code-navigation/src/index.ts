export {
  fileSpecifierParser,
  hyphenSeparatesNavigationSymbol,
  isNavigationSymbol,
  navigationSourceForPath,
  navigationSymbolLineMatcher,
  navigationSymbolTargetAt,
  navigationLanguageForPath,
  navigationLanguages,
  navigationSymbolAt,
  navigationTargetAt
} from './registry.js';
export {
  type FileReference,
  type FileReferenceKind,
  type FileSpecifierNavigation,
  type FileSpecifierParser,
  type FileSpecifierRange,
  type NavigationTarget,
  type NavigationLanguageId,
  type NavigationSyntaxDefinition,
  type SymbolNavigationLanguageDefinition
} from './types.js';
export { markdownProseRanges } from './languages/markdown-prose.js';
export { isMarkdownReferencePath } from './languages/markdown.js';
