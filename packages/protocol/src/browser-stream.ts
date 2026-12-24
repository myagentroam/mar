import {
  BROWSER_CONTROL_MAX_BYTES,
  browserAttachmentOpenSchema,
  type BrowserAttachmentOpen
} from './browser-attachment.js';
import { BROWSER_FRAME_MESSAGE_BYTES } from './browser-frame.js';
import type { NodeStream } from './node-stream.js';
import { readStreamRecords, writeStreamRecord } from './stream-record.js';

const CONTROL = 1;
const PICTURE = 2;
const OPUS = 3;
const UUID_BYTES = 16;
const AUDIO_QUEUE_MS = 100;
export const BROWSER_OPUS_MAX_BYTES = 1275;
export type BrowserOpusRecord = { type: 'opus'; tabId: string; data: Uint8Array<ArrayBuffer> };
export type BrowserRecord = string | Uint8Array<ArrayBuffer> | BrowserOpusRecord;
const MAX_RECORD_BYTES = 1 + Math.max(BROWSER_CONTROL_MAX_BYTES, BROWSER_FRAME_MESSAGE_BYTES);
const invalid = 'BROWSER_RECORD_INVALID';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function browserStreamGrant(open: BrowserAttachmentOpen): string {
  return `${open.attachmentId}.${open.ticket}`;
}

export function parseBrowserStreamGrant(grant: string): BrowserAttachmentOpen | undefined {
  const [attachmentId, ticket, extra] = grant.split('.');
  if (extra !== undefined) return undefined;
  const parsed = browserAttachmentOpenSchema.safeParse({
    type: 'OPEN',
    attachmentId,
    ticket,
    rfb: true
  });
  return parsed.success ? parsed.data : undefined;
}

/** Serializes Browser records without letting synchronous controls queue unbounded writes. */
export function browserRecordWriter(stream: NodeStream) {
  let pending = 0;
  let tail = Promise.resolve();
  return (
    message: string | Uint8Array | BrowserOpusRecord,
    signal?: AbortSignal
  ): Promise<void> => {
    const record = writeBrowserRecord(message);
    const expires =
      typeof message !== 'string' && !(message instanceof Uint8Array)
        ? performance.now() + AUDIO_QUEUE_MS
        : undefined;
    if (pending + record.byteLength > 4 * BROWSER_CONTROL_MAX_BYTES)
      throw new Error('BROWSER_LINK_UNAVAILABLE');
    pending += record.byteLength;
    const write = tail
      .then(() => {
        signal?.throwIfAborted();
        // The carrier is ordered. Skip expired sound before handing it to the stream.
        if (expires !== undefined && performance.now() >= expires) return;
        return stream.write(record);
      })
      .finally(() => {
        pending -= record.byteLength;
      });
    tail = write.catch(() => undefined);
    return write;
  };
}

/** Multiplexes control, RFB chunks and raw Opus packets over the same ordered stream. */
export function writeBrowserRecord(
  message: string | Uint8Array | BrowserOpusRecord
): Uint8Array<ArrayBuffer> {
  if (typeof message !== 'string' && !(message instanceof Uint8Array)) {
    validateSize(OPUS, UUID_BYTES + message.data.byteLength);
    const id = message.tabId.replaceAll('-', '');
    if (!/^[a-f0-9]{32}$/iu.test(id)) throw new Error(invalid);
    const record = new Uint8Array(1 + UUID_BYTES + message.data.byteLength);
    record[0] = OPUS;
    for (let i = 0; i < UUID_BYTES; i++)
      record[i + 1] = Number.parseInt(id.slice(i * 2, i * 2 + 2), 16);
    record.set(message.data, 1 + UUID_BYTES);
    return writeStreamRecord(record, MAX_RECORD_BYTES, invalid);
  }
  const control = typeof message === 'string';
  const payload = control ? encoder.encode(message) : message;
  validateSize(control ? CONTROL : PICTURE, payload.length);
  const record = new Uint8Array(1 + payload.length);
  record[0] = control ? CONTROL : PICTURE;
  record.set(payload, 1);
  return writeStreamRecord(record, MAX_RECORD_BYTES, invalid);
}

export async function* readBrowserRecords(
  source: AsyncIterable<Uint8Array>
): AsyncGenerator<BrowserRecord> {
  for await (const record of readStreamRecords(
    source,
    MAX_RECORD_BYTES,
    invalid,
    'BROWSER_RECORD_TRUNCATED'
  )) {
    const tag = record[0];
    const payload = record.subarray(1);
    validateSize(tag, payload.length);
    if (tag === CONTROL) {
      let text: string;
      try {
        text = decoder.decode(payload);
      } catch {
        throw new Error(invalid);
      }
      yield text;
    } else if (tag === OPUS) {
      const hex = Array.from(payload.subarray(0, UUID_BYTES), (byte) =>
        byte.toString(16).padStart(2, '0')
      ).join('');
      const tabId = [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20)
      ].join('-');
      yield { type: 'opus', tabId, data: payload.subarray(UUID_BYTES) };
    } else yield payload;
  }
}

function validateSize(tag: number | undefined, size: number): void {
  if (tag === OPUS && size > UUID_BYTES && size <= UUID_BYTES + BROWSER_OPUS_MAX_BYTES) return;
  const limit =
    tag === CONTROL ? BROWSER_CONTROL_MAX_BYTES : tag === PICTURE ? BROWSER_FRAME_MESSAGE_BYTES : 0;
  if (size === 0 || size > limit) throw new Error(invalid);
}
