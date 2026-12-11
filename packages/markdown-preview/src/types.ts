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

export interface RichMarkdownLabels {
  readonly codeBlock: string;
  readonly copyCode: string;
  readonly copiedCode: string;
  readonly diagramPreview: string;
  readonly mathPreview: string;
  readonly chartPreview: string;
  readonly pendingPreview?: (name: string) => string;
  readonly imageAttachment: string;
  readonly enlarge: (name: string) => string;
}

export interface MarkdownTooltips {
  update(button: HTMLButtonElement, label: string | null): void;
  remove(button: HTMLButtonElement): void;
}
