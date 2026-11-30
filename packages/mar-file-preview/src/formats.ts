export type PreviewKind =
  'image' | 'audio' | 'video' | 'pdf' | 'document' | 'spreadsheet' | 'presentation' | 'markdown';

export interface PreviewMetadata {
  readonly name: string;
  readonly mimeType?: string;
  readonly kind?: PreviewKind;
}

const byExtension: Readonly<Record<string, PreviewKind>> = {
  avif: 'image',
  bmp: 'image',
  gif: 'image',
  ico: 'image',
  jpeg: 'image',
  jpg: 'image',
  png: 'image',
  svg: 'image',
  webp: 'image',
  aac: 'audio',
  flac: 'audio',
  m4a: 'audio',
  mp3: 'audio',
  oga: 'audio',
  ogg: 'audio',
  wav: 'audio',
  m4v: 'video',
  mov: 'video',
  mp4: 'video',
  ogv: 'video',
  webm: 'video',
  pdf: 'pdf',
  docx: 'document',
  xlsx: 'spreadsheet',
  pptx: 'presentation',
  md: 'markdown',
  markdown: 'markdown'
};
const byMime: Readonly<Record<string, PreviewKind>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'spreadsheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'presentation',
  'text/markdown': 'markdown'
};

/** Presentation hints only: this never probes, reads or authorizes a file. */
export function resolvePreviewKind(file: PreviewMetadata): PreviewKind | undefined {
  if (file.kind !== undefined) return file.kind;
  const suffix = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  if (Object.hasOwn(byExtension, suffix)) return byExtension[suffix];
  const mime = file.mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (Object.hasOwn(byMime, mime)) return byMime[mime];
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
}
