import type { PreviewKind } from '../formats.js';
import type { PreviewProvider } from '../types.js';

const media: PreviewProvider = { load: () => import('./MediaPreview.vue').then((m) => m.default) };

export const builtInProviders: Readonly<Record<PreviewKind, PreviewProvider>> = {
  image: { load: () => import('./ImagePreview.vue').then((m) => m.default) },
  audio: media,
  video: media,
  pdf: { load: () => import('./PdfPreview.vue').then((m) => m.default) },
  document: { load: () => import('./DocxPreview.vue').then((m) => m.default) },
  spreadsheet: { load: () => import('./XlsxPreview.vue').then((m) => m.default) },
  presentation: { load: () => import('./PptxPreview.vue').then((m) => m.default) },
  markdown: { load: () => import('./MarkdownPreview.vue').then((m) => m.default) }
};
