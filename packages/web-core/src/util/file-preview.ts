import { resolvePreviewKind, type PreviewKind } from '@myagentroam/file-preview/formats';
import { CODE_LANGUAGES } from '@myagentroam/code-editor/highlight';

export { codeHighlightLanguage, highlightCodeLines } from '@myagentroam/code-editor/highlight';
export { inlineTextSearch } from '@myagentroam/code-editor/text-search';
export type {
  InlineTextSearchResult,
  InlineTextSearchSegment
} from '@myagentroam/code-editor/text-search';
export type FilePreviewKind = 'text' | Exclude<PreviewKind, 'markdown'> | 'unsupported';

// Shared by workbench, standalone and hosted previews. This selects a renderer,
// not a data source or permissions; each caller retains its existing read policy.
const FILE_PREVIEW_RENDERERS = {
  text: 'source',
  image: 'image',
  pdf: 'pdf',
  document: 'office',
  spreadsheet: 'office',
  presentation: 'office',
  video: 'video',
  audio: 'audio',
  unsupported: 'download'
} as const satisfies Record<FilePreviewKind, string>;

export function filePreviewRenderer(kind: FilePreviewKind) {
  return FILE_PREVIEW_RENDERERS[kind];
}

export interface WorkspaceFileTarget {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly heading?: string;
}

export const TEXT_FILE_PREVIEW_LIMIT_BYTES = 512 * 1024;
export const MAX_BINARY_PREVIEW_BYTES = 20 * 1024 * 1024;
export const FILE_TYPE_PROBE_LIMIT_BYTES = 4 * 1024;

const TEXT_EXTENSIONS = new Set([
  ...Object.keys(CODE_LANGUAGES),
  'conf',
  'csv',
  'env',
  'log',
  'properties',
  'text',
  'txt'
]);

/** Strip only the actual workspace prefix. Raw change paths are not Markdown URLs. */
export function workspacePathWithinRoot(
  normalized: string,
  workspaceRoot: string | undefined
): string {
  const normalizedRoot = workspaceRoot?.replaceAll('\\', '/');
  const root = normalizedRoot === '/' ? '/' : normalizedRoot?.replace(/\/+$/u, '');
  if (root !== undefined && root.length > 0 && root !== '/') {
    const windowsPath = /^[a-z]:\//iu.test(root);
    const comparablePath = windowsPath ? normalized.toLocaleLowerCase() : normalized;
    const comparableRoot = windowsPath ? root.toLocaleLowerCase() : root;
    if (comparablePath.startsWith(`${comparableRoot}/`)) return normalized.slice(root.length + 1);
  }
  return normalized;
}

export function workspaceFileTarget(
  value: string,
  workspaceRoot: string | undefined,
  currentOrigin: string,
  syntax: 'location' | 'markdown' = 'location'
): WorkspaceFileTarget | undefined {
  const sandboxReference = /^sandbox:/iu.test(value);
  const rootFileLocation =
    /^[^/\\:]+:\d+(?::\d+)?$/u.test(value) &&
    !/^(?:https?|file|javascript|data|mailto|blob|ftp|wss?):/iu.test(value);
  let source = value;
  if (sandboxReference) {
    source = value.slice(value.indexOf(':') + 1);
  } else if (
    !rootFileLocation &&
    !/^[a-z]:[\\/]/iu.test(value) &&
    /^[a-z][a-z\d+.-]*:/iu.test(value)
  ) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (url.origin !== currentOrigin || url.search.length > 0) return undefined;
    source = url.pathname + url.hash;
  }
  const hashLine = source.match(/#L(\d+)(?:-L(\d+))?$/u);
  if (hashLine !== null) {
    const endLine = hashLine[2] === undefined ? undefined : Number(hashLine[2]);
    if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < Number(hashLine[1])))
      return undefined;
    source = `${source.slice(0, -hashLine[0].length)}:${hashLine[1]}`;
  }
  if (source.includes('?') || source.includes('#')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(source);
  } catch {
    return undefined;
  }
  // Markdown percent escapes name literal characters; only raw suffixes locate a line.
  const location = (syntax === 'markdown' ? source : decoded).match(/:(\d+)(?::(\d+))?$/u);
  const line = location === null ? undefined : Number(location[1]);
  const column = location?.[2] === undefined ? undefined : Number(location[2]);
  if (
    (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) ||
    (column !== undefined && (!Number.isSafeInteger(column) || column < 1))
  )
    return undefined;
  const normalized = (location ? decoded.slice(0, -location[0].length) : decoded)
    .replaceAll('\\', '/')
    .replace(/^\/([a-z]:\/)/iu, '$1');
  const isAbsolute = normalized.startsWith('/') || /^[a-z]:\//iu.test(normalized);
  if (sandboxReference && !isAbsolute) return undefined;
  let path = normalized;
  if (isAbsolute) {
    path = workspacePathWithinRoot(normalized, workspaceRoot);
  } else {
    if (decoded.includes('\\')) return undefined;
    path = path.replace(/^(\.\/)+/u, '');
  }
  if (
    path.length === 0 ||
    /^[\\/]{2,}[?.](?:[\\/]|$)/u.test(decoded) ||
    (syntax === 'location' && (path.includes('?') || path.includes('#'))) ||
    path.includes('\0') ||
    (!isAbsolute &&
      path
        .split('/')
        .some((segment) => segment.length === 0 || segment === '.' || segment === '..'))
  )
    return undefined;
  return line === undefined
    ? { path }
    : { path, line, ...(column === undefined ? {} : { column }) };
}

export function workspaceMarkdownLinkTarget(
  value: string,
  workspaceRoot: string | undefined,
  currentOrigin: string
): WorkspaceFileTarget | undefined {
  // A scheme-relative URL is a web link, not a host path (even with a line fragment).
  if (value.startsWith('//')) return undefined;
  const location = workspaceFileTarget(value, workspaceRoot, currentOrigin, 'markdown');
  if (location !== undefined || workspaceRoot === undefined) return location;
  const hash = value.indexOf('#');
  if (hash <= 0) return undefined;
  const file = value.slice(0, hash);
  const fragment = value.slice(hash + 1);
  // Only local Markdown links may opt into title navigation; HTTP(S) keeps web semantics.
  if (
    /^[\\/]{2}/u.test(file) ||
    (/^[a-z][a-z\d+.-]*:/iu.test(file) && !/^(?:sandbox:|[a-z]:[\\/])/iu.test(file))
  )
    return undefined;
  const target = workspaceFileTarget(file, workspaceRoot, currentOrigin);
  if (target === undefined || target.line !== undefined || !isMarkdownFile(target.path))
    return undefined;
  try {
    const heading = decodeURIComponent(fragment);
    if (/^[\p{L}\p{M}\p{N}_-]+$/u.test(heading) && !/^L-?\d/u.test(heading))
      return { path: target.path, heading };
  } catch {
    // Malformed escapes cannot name a heading.
  }
  return undefined;
}

export function canUseCodeEditor(file: {
  readonly content: string;
  readonly size?: number;
  readonly truncated: boolean;
}): boolean {
  return (
    !file.truncated &&
    (file.size ?? new TextEncoder().encode(file.content).byteLength) <=
      TEXT_FILE_PREVIEW_LIMIT_BYTES
  );
}

export function isInlineFindShortcut(event: {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
}): boolean {
  return (
    event.key.toLocaleLowerCase() === 'f' &&
    (event.ctrlKey === true || event.metaKey === true) &&
    event.altKey !== true &&
    event.shiftKey !== true
  );
}

export function binaryFilePreviewKind(path: string): Exclude<FilePreviewKind, 'text'> {
  const kind = resolvePreviewKind({ name: path });
  return kind === 'markdown' ? 'unsupported' : (kind ?? 'unsupported');
}

export function filePreviewKind(path: string, encoding: 'utf-8' | 'base64'): FilePreviewKind {
  return encoding === 'utf-8' ? 'text' : binaryFilePreviewKind(path);
}

// Markdown and HTML are opt-in views of the source route, not replacements for it.
function renderedTextPreviewRenderer(path: string): 'markdown' | 'html' | undefined {
  const extension = fileExtension(path);
  if (resolvePreviewKind({ name: path }) === 'markdown') return 'markdown';
  if (extension === 'html' || extension === 'htm') return 'html';
  return undefined;
}

export function isMarkdownFile(path: string): boolean {
  return renderedTextPreviewRenderer(path) === 'markdown';
}

export function isHtmlFile(path: string): boolean {
  return renderedTextPreviewRenderer(path) === 'html';
}

export function isTextFilePreview(path: string, mimeType: string): boolean {
  const normalizedMimeType = mimeType.trim().toLocaleLowerCase();
  if (
    normalizedMimeType.startsWith('text/') ||
    [
      'application/graphql',
      'application/javascript',
      'application/json',
      'application/sql',
      'application/toml',
      'application/typescript',
      'application/xml',
      'application/yaml'
    ].includes(normalizedMimeType)
  )
    return true;
  const filename = path.replaceAll('\\', '/').split('/').at(-1)?.toLocaleLowerCase() ?? '';
  return (
    filename === 'dockerfile' ||
    filename === 'makefile' ||
    filename === '.editorconfig' ||
    filename === '.gitattributes' ||
    filename === '.gitignore' ||
    filename === '.npmrc' ||
    filename.startsWith('.env') ||
    TEXT_EXTENSIONS.has(fileExtension(filename))
  );
}

export function usesRawFilePreview(path: string): boolean {
  return binaryFilePreviewKind(path) !== 'unsupported';
}

export function usesHttpRangeFilePreview(path: string): boolean {
  const kind = binaryFilePreviewKind(path);
  return kind === 'audio' || kind === 'video';
}

/** Unknown suffixes require a bounded content probe, not a download-only verdict. */
export function shouldReadTextFilePreview(path: string, mimeType = ''): boolean {
  return isTextFilePreview(path, mimeType) || !usesRawFilePreview(path);
}

export function decodeFilePreviewText(
  bytes: Uint8Array,
  eof = true,
  decoder = new TextDecoder('utf-8', { fatal: true })
): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes, { stream: !eof });
  } catch {
    return undefined;
  }
}

export interface FilePreviewDecoding {
  readonly encoding: 'utf-8' | 'base64';
  readonly content: string;
  /** Present only for read-only fallback decoding, never for writable UTF-8. */
  readonly previewEncoding?: string;
}

/** Decode a bounded range starting at byte zero without changing the source bytes. */
export function decodeFilePreviewContent(
  bytes: Uint8Array,
  path: string,
  eof = true,
  mimeType = ''
): FilePreviewDecoding {
  const unsupported = { encoding: 'base64' as const, content: '' };
  const utf16 =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : undefined;
  if (utf16 !== undefined) {
    const content = new TextDecoder(utf16).decode(bytes, { stream: !eof });
    return readablePreviewText(content)
      ? { encoding: 'utf-8', content, previewEncoding: utf16 }
      : unsupported;
  }
  if (bytes.includes(0)) return unsupported;
  const utf8 = decodeFilePreviewText(bytes, eof);
  if (utf8 !== undefined) return { encoding: 'utf-8', content: utf8 };
  // Legacy guessing and lossy recovery are limited to known text routes.
  if (!isTextFilePreview(path, mimeType)) return unsupported;
  try {
    // An explicit UTF-8 BOM takes precedence over a legacy encoding guess.
    if (!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) {
      const content = new TextDecoder('gb18030', { fatal: true }).decode(bytes, { stream: !eof });
      if (readablePreviewText(content))
        return { encoding: 'utf-8', content, previewEncoding: 'gb18030' };
    }
  } catch {
    // Mixed or damaged encodings remain readable as a lossy, read-only preview.
  }
  const content = new TextDecoder('utf-8').decode(bytes, { stream: !eof });
  return readablePreviewText(content)
    ? { encoding: 'utf-8', content, previewEncoding: 'utf-8' }
    : unsupported;
}

function readablePreviewText(content: string): boolean {
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    if (code <= 8 || code === 11 || (code >= 14 && code <= 31) || code === 127) return false;
  }
  return true;
}

export function isLegacyOfficeFile(path: string): boolean {
  return ['doc', 'ppt', 'xls'].includes(fileExtension(path));
}

export function filePreviewMimeType(path: string): string {
  const extension = fileExtension(path);
  return (
    {
      avif: 'image/avif',
      aac: 'audio/aac',
      bmp: 'image/bmp',
      csv: 'text/csv',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      flac: 'audio/flac',
      gif: 'image/gif',
      ico: 'image/x-icon',
      jpeg: 'image/jpeg',
      jpg: 'image/jpeg',
      m4a: 'audio/mp4',
      mp3: 'audio/mpeg',
      mp4: 'video/mp4',
      m4v: 'video/x-m4v',
      md: 'text/markdown',
      mov: 'video/quicktime',
      oga: 'audio/ogg',
      ogg: 'audio/ogg',
      ogv: 'video/ogg',
      pdf: 'application/pdf',
      png: 'image/png',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      svg: 'image/svg+xml',
      txt: 'text/plain',
      wav: 'audio/wav',
      webm: 'video/webm',
      webp: 'image/webp',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }[extension] ?? 'application/octet-stream'
  );
}

function fileExtension(path: string): string {
  return path.split('.').at(-1)?.toLowerCase() ?? '';
}
