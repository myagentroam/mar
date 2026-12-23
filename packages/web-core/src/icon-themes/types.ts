export type IconThemeId = 'mar';
export type FileIconKind = 'FILE' | 'IMAGE';

export interface FileIcon {
  readonly kind: 'sprite';
  readonly href: string;
  readonly color: string;
  readonly cutColor: string;
}

export interface FileIconTheme {
  readonly id: IconThemeId;
  readonly labelKey: string;
  resolveFile(name: string, light: boolean, kind?: FileIconKind): FileIcon;
  resolveFolder(light: boolean, name?: string): FileIcon;
}
