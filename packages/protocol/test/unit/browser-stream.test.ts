import type { NodeStream } from '../../src/node-stream.js';
import { expect, it, vi } from 'vitest';
import {
  browserRecordWriter,
  readBrowserRecords,
  writeBrowserRecord
} from '../../src/browser-stream.js';
import { BROWSER_CONTROL_MAX_BYTES } from '../../src/browser-attachment.js';
import { BROWSER_FRAME_MESSAGE_BYTES } from '../../src/browser-frame.js';

async function collect(...chunks: Uint8Array[]) {
  async function* source() {
    yield* chunks;
  }
  const messages = [];
  for await (const message of readBrowserRecords(source())) messages.push(message);
  return messages;
}

it('preserves the Browser control and RFB records across arbitrary stream writes', async () => {
  const open = '{"title":"日本語"}';
  const picture = Uint8Array.of(0, 1, 0xff);
  const audio = {
    type: 'opus' as const,
    tabId: '64d4d952-12f2-4ce4-887f-e887cb9c7da5',
    data: Uint8Array.of(0xf8, 255, 254)
  };
  const wire = Buffer.concat([
    writeBrowserRecord(open),
    writeBrowserRecord(picture),
    writeBrowserRecord(audio),
    writeBrowserRecord('{"type":"ack"}')
  ]);
  await expect(
    collect(
      wire.subarray(0, 2),
      wire.subarray(2, 8),
      ...Array.from(wire.subarray(8), (byte) => Uint8Array.of(byte))
    )
  ).resolves.toEqual([open, picture, audio, '{"type":"ack"}']);
});

it('enforces each message bound and rejects truncated records, unknown types and invalid UTF-8', async () => {
  expect(() => writeBrowserRecord('a'.repeat(BROWSER_CONTROL_MAX_BYTES + 1))).toThrow(
    'BROWSER_RECORD_INVALID'
  );
  expect(() => writeBrowserRecord(new Uint8Array(BROWSER_FRAME_MESSAGE_BYTES + 1))).toThrow(
    'BROWSER_RECORD_INVALID'
  );
  await expect(collect(writeBrowserRecord('open').subarray(0, 6))).rejects.toThrow(
    'BROWSER_RECORD_TRUNCATED'
  );
  await expect(collect(Uint8Array.of(0, 0, 0, 2, 3, 0))).rejects.toThrow('BROWSER_RECORD_INVALID');
  await expect(collect(Uint8Array.of(0, 0, 0, 2, 1, 0xff))).rejects.toThrow(
    'BROWSER_RECORD_INVALID'
  );
});

it('tags raw Opus separately and enforces both record bounds', async () => {
  const audio = {
    type: 'opus' as const,
    tabId: '64d4d952-12f2-4ce4-887f-e887cb9c7da5',
    data: Uint8Array.of(248, 255, 254)
  };
  const wire = writeBrowserRecord(audio);
  expect(wire[4]).toBe(3);
  expect(wire.byteLength).toBe(24);
  for (const data of [new Uint8Array(0), new Uint8Array(1276)])
    expect(() => writeBrowserRecord({ ...audio, data })).toThrow('BROWSER_RECORD_INVALID');
  await expect(collect(Uint8Array.of(0, 0, 0, 2, 4, 0))).rejects.toThrow('BROWSER_RECORD_INVALID');
});

it('discards stale Opus behind a blocked picture without losing control or the next packet', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const held = Promise.withResolvers<void>();
    const chunks: Uint8Array[] = [];
    const write = browserRecordWriter({
      async write(bytes: Uint8Array) {
        chunks.push(bytes);
        if (chunks.length === 1) await held.promise;
      }
    } as unknown as NodeStream);
    const picture = Uint8Array.of(1, 2);
    const audio = {
      type: 'opus' as const,
      tabId: '64d4d952-12f2-4ce4-887f-e887cb9c7da5',
      data: Uint8Array.of(248, 255, 254)
    };
    const blocked = write(picture);
    await Promise.resolve();
    const stale = write(audio);
    const control = write('control');
    clock.mockReturnValue(500);
    held.resolve();
    await Promise.all([blocked, stale, control]);
    await write(audio);
    expect(await collect(...chunks)).toEqual([picture, 'control', audio]);
  } finally {
    clock.mockRestore();
  }
});
