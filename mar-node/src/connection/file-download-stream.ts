import type { NodeStream } from '@myagentroam/protocol/node-stream';

/** Moves bytes and checks their count; the file source selects the authorized resource. */
export async function sendFileDownload(
  stream: Pick<NodeStream, 'write' | 'endWrite' | typeof Symbol.asyncIterator>,
  chunks: AsyncIterable<Uint8Array>,
  size: number | null,
  signal: AbortSignal
): Promise<number> {
  let sent = 0;
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    sent += chunk.byteLength;
    if (size !== null && sent > size) throw new Error('DIRECT_INTEGRITY_FAILED');
    await stream.write(chunk);
  }
  signal.throwIfAborted();
  if (size !== null && sent !== size) throw new Error('DIRECT_INTEGRITY_FAILED');
  await stream.endWrite();
  // The reverse FIN acknowledges a closed destination sink.
  for await (const chunk of stream)
    if (chunk.byteLength !== 0) throw new Error('DIRECT_FRAME_INVALID');
  signal.throwIfAborted();
  return sent;
}
