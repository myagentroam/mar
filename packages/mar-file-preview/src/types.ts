import type { Component } from 'vue';
import type { PreviewKind } from './formats.js';

export type PreviewLocale = 'en-US' | 'zh-CN';

interface MarkdownPreviewContent {
  readonly type: 'markdown';
  readonly text: string;
  readonly resolveLink?: (target: string) => string | undefined;
  readonly resolveResource?: (target: string) => string | undefined;
  readonly standardStyle?: boolean;
}

export interface PreviewUrlContent {
  readonly type: 'url';
  readonly url: string;
}

export type ResolvedPreviewContent = PreviewUrlContent | MarkdownPreviewContent;

/** URLs are borrowed. Blobs become preview-owned URLs (or Markdown text). */
export type PreviewContent = Blob | ResolvedPreviewContent;
export type PreviewSource = PreviewContent | ((signal: AbortSignal) => Promise<PreviewContent>);
export type PreviewStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';

export interface PreviewRendererProps {
  readonly kind: PreviewKind;
  readonly name: string;
  readonly content: ResolvedPreviewContent;
  readonly signal: AbortSignal;
  readonly active: boolean;
  readonly locale: PreviewLocale;
}

export interface PreviewProvider {
  /** Resolve only the selected renderer; no format module is loaded to match metadata. */
  load(): Promise<Component>;
}
