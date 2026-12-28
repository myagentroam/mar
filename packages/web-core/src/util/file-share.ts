import { filePreviewMimeType } from './file-preview.js';

// Chromium's Android ShareServiceImpl checks the extension and MIME after canShare.
// Keep these restrictions local to that backend, not WebKit or preview rendering.
const androidTypes = new Set(
  'avif bmp css csv ehtml flac gif htm html ico jfif jpeg jpg m4a m4v mp3 mp4 mpeg mpg oga ogg ogm ogv opus pdf pjp pjpeg png shtm shtml svg svgz text tif tiff txt wav weba webm webp xbm'.split(
    ' '
  )
);
const additionalTypes = new Map<string, string>([
  ['css', 'text/css'],
  ['ehtml', 'text/html'],
  ['htm', 'text/html'],
  ['html', 'text/html'],
  ['shtm', 'text/html'],
  ['shtml', 'text/html'],
  ['jfif', 'image/jpeg'],
  ['pjp', 'image/jpeg'],
  ['pjpeg', 'image/jpeg'],
  ['mpeg', 'video/mpeg'],
  ['mpg', 'video/mpeg'],
  ['ogm', 'video/ogg'],
  ['opus', 'audio/ogg'],
  ['svgz', 'image/svg+xml'],
  ['text', 'text/plain'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['weba', 'audio/webm'],
  ['xbm', 'image/x-xbitmap'],
  ['zip', 'application/zip']
]);

/** Use the same capability check for toolbar probes and the final, unmodified bytes. */
export function fileShareData(
  path: string,
  blob?: Blob,
  knownSize?: number
): ShareData | undefined {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return;
  const name = path.split('/').at(-1)!;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  let type = additionalTypes.get(ext) ?? filePreviewMimeType(name);
  const ua = navigator.userAgent ?? '';
  if (/\bAndroid\b/u.test(ua) && /\b(?:Chrome|Chromium|EdgA)\//u.test(ua)) {
    if (
      !androidTypes.has(ext) ||
      name.includes('..') ||
      name.includes('\\') ||
      name !== name.trim() ||
      (blob?.size ?? knownSize ?? 0) > 50 * 1024 * 1024
    )
      return;
    if (ext === 'm4a') type = 'audio/x-m4a';
    if (ext === 'm4v') type = 'video/mp4';
  }
  const data = { files: [new File(blob ? [blob] : [], name, { type })] };
  return navigator.canShare(data) ? data : undefined;
}
