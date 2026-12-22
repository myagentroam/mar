import { fileContentType } from './file-content-stream.js';
import { isSafeResourceText } from './workspace-http-support.js';
export function htmlPreviewResourcePath(resource: unknown): string | undefined {
  if (
    !isSafeResourceText(resource) ||
    resource.includes('\\') ||
    resource.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    return undefined;
  return resource;
}

export function resourceContentType(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return (
    {
      html: 'text/html; charset=utf-8',
      htm: 'text/html; charset=utf-8',
      js: 'text/javascript; charset=utf-8',
      mjs: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8',
      json: 'application/json; charset=utf-8',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      ico: 'image/x-icon',
      woff: 'font/woff',
      woff2: 'font/woff2',
      wasm: 'application/wasm'
    }[extension ?? ''] ?? fileContentType(path)
  );
}
