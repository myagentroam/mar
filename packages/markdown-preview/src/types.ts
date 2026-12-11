export interface MarkdownFileTarget {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly heading?: string;
}

export interface MarkdownImagePreview {
  readonly name: string;
  readonly previewUrl: string;
  readonly direct: boolean;
}

export interface MarkdownFencePreview {
  readonly kind: 'mermaid' | 'interactive';
  readonly source: string;
}

export interface RichMarkdownLabels {
  readonly codeBlock: string;
  readonly copyCode: string;
  readonly copiedCode: string;
  readonly openFencePreview?: string;
  readonly diagramPreview: string;
  readonly mathPreview: string;
  readonly chartPreview: string;
  readonly imageAttachment: string;
  readonly enlarge: (name: string) => string;
}

export interface MarkdownTooltips {
  update(button: HTMLButtonElement, label: string | null): void;
  remove(button: HTMLButtonElement): void;
}
