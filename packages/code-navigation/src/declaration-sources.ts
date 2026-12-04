import { supportsSymbolNavigationPath } from './symbol-matcher.js';

/**
 * Product policy for "this file may contribute Ctags declarations", separate
 * from what the browser may offer as a click source.
 *
 * The generated Ctags maps decide by capability: `.tsx/.mts/.cts` are browser
 * symbol sources but have no generated map, so they must not enter the index.
 * Markdown is the explicit product exception: its map exists, but headings are
 * document anchors rather than code definitions.
 */
export function contributesDeclarations(path: string): boolean {
  if (path.toLowerCase().endsWith('.md') || path.toLowerCase().endsWith('.markdown')) return false;
  return supportsSymbolNavigationPath(path);
}
