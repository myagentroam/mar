import { type NavigationSyntaxDefinition } from '../types.js';
import { createStylesheetFileSpecifierParser } from './stylesheet-reference.js';

export const lessNavigationSyntaxDefinition = {
  hyphenSeparatesSymbol: false,
  id: 'less',
  parser: createStylesheetFileSpecifierParser('less'),
  suffixes: ['.less'],
  // No bundled Ctags parser; file references stay available on their own.
  supportsSymbolNavigation: false
} satisfies NavigationSyntaxDefinition;
