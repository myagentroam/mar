import { apiErrorFromResponse } from '../util/api-error.js';
import { triggerBrowserFileDownload } from './workspace-direct-object-url-service.js';

export type BrowserResource = Blob | { url: string; accept: 'application/zip' | 'image/*' };

// Local exports and bounded HTTP resources do not require a Node connection or OPFS.
export async function saveBrowserResource(
  source: BrowserResource,
  name: string,
  signal: AbortSignal,
  progress?: { size: number | null; receivedBytes: number }
) {
  const blob = source instanceof Blob ? source : await readResource(source);
  signal.throwIfAborted();
  triggerBrowserFileDownload(URL.createObjectURL(blob), name);

  async function readResource({ url, accept }: Exclude<BrowserResource, Blob>) {
    const response = await fetch(url, { signal, mode: 'same-origin', headers: { Accept: accept } });
    if (!response.ok)
      throw apiErrorFromResponse(await response.json().catch(() => ({})), response.status);
    // A redirect to a login page can return 200. Never save it as the requested file.
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const matches = accept === 'image/*' ? type?.startsWith('image/') : type === accept;
    if (response.status !== 200 || !matches || !response.body) {
      await response.body?.cancel();
      throw new Error('DIRECT_INTEGRITY_FAILED');
    }
    // Fetch exposes decoded bytes; encoded Content-Length is not their total.
    const length = response.headers.get('content-length');
    const size = length && !response.headers.has('content-encoding') ? Number(length) : null;
    let body: ReadableStream<Uint8Array> = response.body;
    if (progress) {
      progress.size = size;
      body = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            progress.receivedBytes += chunk.byteLength;
            controller.enqueue(chunk);
          }
        })
      );
    }
    const result = await new Response(body, { headers: response.headers }).blob();
    if (!result.size || (size !== null && result.size !== size))
      throw new Error('DIRECT_INTEGRITY_FAILED');
    return result;
  }
}
