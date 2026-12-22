import { MAX_BINARY_PREVIEW_BYTES } from '../util/file-preview.js';
import { readWorkspaceFileObjectUrl } from './workspace-direct-object-url-service.js';
import type { WorkspaceDownloadSink } from './workspace-download-stream.js';

/** Both modes budget the bytes written to preview storage and report the resulting length. */
export async function readBinaryPreview(
  fileName: string,
  sizeHint: number,
  signal: AbortSignal,
  download: (sink: WorkspaceDownloadSink) => Promise<void>,
  tooLarge: string
) {
  if (sizeHint > MAX_BINARY_PREVIEW_BYTES) return { size: sizeHint, url: undefined };
  let size = 0;
  const url = await readWorkspaceFileObjectUrl(fileName, signal, (sink) =>
    download({
      ...sink,
      write(chunk) {
        size += chunk.byteLength;
        if (size > MAX_BINARY_PREVIEW_BYTES) throw new Error(tooLarge);
        return sink.write(chunk);
      }
    })
  );
  return { url, size };
}
