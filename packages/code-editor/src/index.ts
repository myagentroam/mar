export { default as CodeFileEditor } from './CodeFileEditor.vue';
export { default as CodeDiffView } from './CodeDiffView.vue';
export { projectCodeDiff, type CodeDiffInput, type CodeDiffModel } from './util/code-diff.js';
export { inlineTextSearch, type InlineTextSearchResult } from './util/text-search.js';
export type { EditorSymbol, FileNavigationRequest } from './types.js';
