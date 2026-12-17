import { randomUUID } from 'node:crypto';
import { isAgentEvent } from '../../record-projection.js';
import { isHistoryUserInput } from '../../user-history.js';
import type { SessionStore } from '../contracts.js';
import { open, readFile } from 'node:fs/promises';
import { AgentError } from '../../../error.js';
import { admitV1RecordVersion } from './jsonl-admission.js';
import { decodeJsonlRecord, decodeJsonlValue } from './jsonl-codec.js';
import type { SessionMeta, SessionRecord } from '../types.js';
import type { RecordPositionObserver, StateRecordPosition } from '../state-baseline.js';

interface HistoryPagePositions {
  readonly signature: string;
  readonly offsets: Map<number, number>;
}

export const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;

const REVERSE_READ_CHUNK_BYTES = 64 * 1024;

const MAX_HISTORY_PAGE_FILES = 32;

const MAX_HISTORY_PAGE_OFFSETS = 128;

/** Read the selected complete JSONL lines, not the surrounding conversation records. */
export async function readRecordsAtPositions(
  path: string,
  positions: readonly StateRecordPosition[],
  encoding: number
): Promise<SessionRecord[]> {
  const handle = await open(path, 'r');
  try {
    const records: SessionRecord[] = [];
    for (const { offset, length } of positions) {
      const buffer = Buffer.allocUnsafe(length);
      let received = 0;
      while (received < length) {
        const { bytesRead } = await handle.read(
          buffer,
          received,
          length - received,
          offset + received
        );
        if (bytesRead === 0)
          throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session state record is incomplete.');
        received += bytesRead;
      }
      if (buffer.at(-1) !== 0x0a)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session state record is incomplete.');
      records.push(decodeJsonlRecord(buffer.toString('utf8'), encoding));
    }
    return records;
  } finally {
    await handle.close();
  }
}

/** Read only the prefix needed by discovery; never load the entire transcript. */
export async function* readRecordsFromHead(
  path: string,
  encoding = 1,
  signal?: AbortSignal
): AsyncGenerator<SessionRecord> {
  signal?.throwIfAborted();
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    let position = 0;
    let pending: Buffer[] = [];
    while (position < size) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(REVERSE_READ_CHUNK_BYTES, size - position));
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, size - position),
        position
      );
      if (bytesRead === 0) break;
      position += bytesRead;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const end = data.indexOf(0x0a, start);
        if (end < 0) break;
        const part = data.subarray(start, end);
        const line = (pending.length === 0 ? part : Buffer.concat([...pending, part])).toString(
          'utf8'
        );
        pending = [];
        start = end + 1;
        if (!line) continue;
        let record: SessionRecord;
        try {
          record = decodeJsonlRecord(line, encoding);
        } catch (cause) {
          if (cause instanceof AgentError) throw cause;
          throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session history is corrupt.', {
            cause
          });
        }
        yield record;
      }
      if (start < data.length) pending.push(data.subarray(start));
    }
    if (pending.length > 0) {
      const tail = Buffer.concat(pending).toString('utf8');
      let value: unknown;
      try {
        value = JSON.parse(tail);
      } catch {
        return; // Readers ignore only an interrupted final line.
      }
      const record = decodeJsonlValue(value, encoding);
      yield record;
    }
  } finally {
    await handle.close();
  }
}

export async function readRecords(
  path: string,
  encoding = 1,
  onPosition?: RecordPositionObserver,
  onComplete?: (bytes: number | undefined) => void
): Promise<SessionRecord[]> {
  const physical = onComplete ? await readFile(path) : undefined;
  const value = physical ? physical.toString('utf8') : await readFile(path, 'utf8');
  const lines = value.split('\n');
  const terminated = lines.at(-1) === '';
  if (terminated) lines.pop();
  const records: SessionRecord[] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const length = onPosition || onComplete ? Buffer.byteLength(line) + 1 : 0;
    const position = offset;
    offset += length;
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      if (index === lines.length - 1 && !value.endsWith('\n')) break;
      throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session history is corrupt.', {
        cause
      });
    }
    const record = decodeJsonlValue(parsed, encoding);
    records.push(record);
    if (onPosition && (terminated || index < lines.length - 1))
      onPosition(record, { offset: position, length });
  }
  if (onComplete) onComplete(terminated && offset === physical?.length ? offset : undefined);
  return records;
}

/** Find the last physical occurrence; discard later segments before retaining the prefix. */
export async function readRecordsThroughTurn(
  paths: readonly string[],
  encoding: number,
  turnId: string
): Promise<SessionRecord[]> {
  for (let index = paths.length - 1; index >= 0; index--) {
    const segment = await readRecords(paths[index]!, encoding);
    const boundary = segment.findLastIndex((record) => record.turnId === turnId);
    if (boundary < 0) continue;
    segment.length = boundary + 1;
    const prefix: SessionRecord[] = [];
    for (let earlier = 0; earlier < index; earlier++)
      prefix.push(...(await readRecords(paths[earlier]!, encoding)));
    prefix.push(...segment);
    return prefix;
  }
  throw new AgentError('MAR_AGENT_REWIND_TARGET_INVALID', 'Session rewind target was not found.');
}

/** Close only the copied execution. The source may already have advanced or finished. */
export function trimMessageForkPrefix(
  records: SessionRecord[],
  turnId: string,
  point: NonNullable<Parameters<SessionStore['forkSession']>[1]['messageBoundary']>
): void {
  const index = records.findLastIndex((record) => {
    if (record.turnId !== turnId) return false;
    if (point.kind === 'beforeInput')
      return (
        record.recordId === point.id &&
        isHistoryUserInput(record) &&
        record.payload.deferred === true
      );
    const event = record.payload;
    return (
      point.kind === 'afterMessage' &&
      record.type === 'message.completed' &&
      isAgentEvent(event) &&
      event.type === 'message.completed' &&
      event.turnId === turnId &&
      event.eventId === point.id
    );
  });
  const target = records[index];
  if (!target?.executionId)
    throw new AgentError(
      'MAR_AGENT_REWIND_TARGET_INVALID',
      'Session message boundary was not found.'
    );
  records.length = point.kind === 'beforeInput' ? index : index + 1;
  const previous = records.findLast(
    (record) => record.executionId === target.executionId && isAgentEvent(record.payload)
  )?.payload;
  const { sessionId, executionId, timestamp } = target;
  const type = 'execution.cancelled';
  records.push({
    recordId: randomUUID(),
    sequence: records.at(-1)!.sequence + 1,
    sessionId,
    executionId,
    turnId,
    timestamp,
    type,
    payload: {
      type,
      sessionId,
      executionId,
      turnId,
      timestamp,
      eventId: randomUUID(),
      sequence: isAgentEvent(previous) ? previous.sequence + 1 : 1
    }
  });
}

/** Late tool events can carry an older Turn ID past the start of a newer Turn. */
export function trimForkPrefix(records: SessionRecord[], turnId: string, before: boolean): void {
  if (before) {
    const start = records.findIndex((record) => record.turnId === turnId);
    if (start < 1)
      throw new AgentError(
        'MAR_AGENT_REWIND_TARGET_INVALID',
        'Session rewind target was not found.'
      );
    records.length = start;
    if (!records.some((record) => record.turnId !== undefined)) {
      records.length = 1;
      return;
    }
  }
  const end = records.findLastIndex(
    (record) =>
      (before || record.turnId === turnId) &&
      (record.type === 'execution.completed' ||
        record.type === 'execution.failed' ||
        record.type === 'execution.cancelled')
  );
  if (end < 1)
    throw new AgentError(
      'MAR_AGENT_REWIND_TARGET_INVALID',
      'Session rewind target is not complete.'
    );
  records.length = end + 1;
}

/** Check the already indexed tail without decoding or reading the rest of the segment. */
export async function hasTerminatedTail(path: string, size: number): Promise<boolean> {
  if (size < 1) return false;
  const handle = await open(path, 'r');
  try {
    const last = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(last, 0, 1, size - 1);
    return bytesRead === 1 && last[0] === 10;
  } finally {
    await handle.close();
  }
}

/** Read from a trusted indexed line boundary; only the writer may repair torn suffix bytes. */
export async function readUnindexedJsonlTail(
  path: string,
  offset: number,
  encoding: number,
  repair: boolean
): Promise<{
  bytes: number;
  records: { record: SessionRecord; position?: StateRecordPosition }[];
}> {
  const handle = await open(path, 'r');
  let data: Buffer;
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size)
      throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session tail offset is invalid.');
    data = Buffer.allocUnsafe(size - offset);
    let received = 0;
    while (received < data.length) {
      const { bytesRead } = await handle.read(
        data,
        received,
        data.length - received,
        offset + received
      );
      if (bytesRead === 0)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session tail is incomplete.');
      received += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (repair) data = await repairTailBytes(path, data, offset, encoding);
  const records: { record: SessionRecord; position?: StateRecordPosition }[] = [];
  let start = 0;
  while (start < data.length) {
    const newline = data.indexOf(10, start);
    if (newline < 0) {
      let value: unknown;
      try {
        value = JSON.parse(data.subarray(start).toString('utf8'));
      } catch {
        break; // Read-only restore leaves an interrupted final record to the writer.
      }
      records.push({ record: decodeJsonlValue(value, encoding) });
      break;
    }
    const line = data.subarray(start, newline);
    if (line.length !== 0)
      records.push({
        record: decodeJsonlRecord(line.toString('utf8'), encoding),
        position: { offset: offset + start, length: newline + 1 - start }
      });
    start = newline + 1;
  }
  return { bytes: offset + data.length, records };
}

/** Repair only the final record under the Session writer lock; never skip middle damage. */
export async function repairSegmentTail(path: string, encoding = 1): Promise<void> {
  await repairTailBytes(path, await readFile(path), 0, encoding);
}

async function repairTailBytes(
  path: string,
  data: Buffer,
  offset: number,
  encoding: number
): Promise<Buffer> {
  if (data.length === 0 || data.at(-1) === 10) return data;
  const boundary = data.lastIndexOf(10);
  let complete = false;
  try {
    const tail = data.subarray(boundary + 1).toString('utf8');
    const record = JSON.parse(tail) as SessionRecord & { schemaVersion?: unknown };
    // A complete future-version record must not be mistaken for an interrupted v1 tail.
    if (encoding === 1) {
      admitV1RecordVersion(tail);
      complete =
        record?.schemaVersion === 1 &&
        Number.isSafeInteger(record.sequence) &&
        typeof record.sessionId === 'string' &&
        typeof record.type === 'string';
    } else {
      decodeJsonlRecord(tail, encoding);
      complete = true;
    }
  } catch (error) {
    if (error instanceof AgentError && error.code === 'MAR_AGENT_SESSION_VERSION_UNSUPPORTED')
      throw error;
    // An interrupted final line is discarded before another record can be appended.
  }
  const handle = await open(path, 'r+');
  try {
    if (complete) {
      const newline = Buffer.from('\n');
      const { bytesWritten } = await handle.write(newline, 0, 1, offset + data.length);
      if (bytesWritten !== 1)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session tail repair is incomplete.');
      await handle.sync();
      return Buffer.concat([data, newline]);
    }
    await handle.truncate(offset + boundary + 1);
    await handle.sync();
    return data.subarray(0, boundary + 1);
  } finally {
    await handle.close();
  }
}

async function readRecordPageFromTail(
  path: string,
  beforeSequence: number,
  limit: number,
  positions: Map<string, HistoryPagePositions>,
  encoding: number
): Promise<{ records: SessionRecord[]; hasEarlier: boolean }> {
  const newestFirst: SessionRecord[] = [];
  for await (const record of readRecordsFromTail(
    path,
    { beforeSequence, limit, positions },
    encoding
  )) {
    if (!(record.sequence < beforeSequence)) continue;
    newestFirst.push(record);
    if (newestFirst.length > limit) break;
  }
  return {
    records: newestFirst.slice(0, limit).reverse(),
    hasEarlier: newestFirst.length > limit
  };
}

/** Decode complete records newest-first, releasing the file as soon as a reader stops. */
export async function* readRecordsFromTail(
  path: string,
  page?: {
    readonly beforeSequence: number;
    readonly limit: number;
    readonly positions: Map<string, HistoryPagePositions>;
  },
  encoding = 1,
  window?: {
    readonly expectedBytes: number;
    readonly minOffset: number;
    onOffset(offset: number): void;
  }
): AsyncGenerator<SessionRecord> {
  const handle = await open(path, 'r');
  try {
    const metadata = await handle.stat({ bigint: true });
    const size = Number(metadata.size);
    if (window && size !== window.expectedBytes)
      throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session segment length changed.');
    let position = size;
    let cached: HistoryPagePositions | undefined;
    if (page !== undefined) {
      const signature = `${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
      const previous = page.positions.get(path);
      cached = previous?.signature === signature ? previous : { signature, offsets: new Map() };
      page.positions.delete(path);
      page.positions.set(path, cached);
      if (page.positions.size > MAX_HISTORY_PAGE_FILES)
        page.positions.delete(page.positions.keys().next().value!);
      let nearestSequence = Number.POSITIVE_INFINITY;
      for (const [sequence, offset] of cached.offsets) {
        if (sequence >= page.beforeSequence && sequence < nearestSequence) {
          nearestSequence = sequence;
          position = offset;
        }
      }
    }
    let accepted = 0;
    const remember = (record: SessionRecord, offset: number) => {
      window?.onOffset(offset);
      if (page === undefined || cached === undefined || record.sequence >= page.beforeSequence)
        return;
      if (++accepted !== page.limit) return;
      cached.offsets.set(record.sequence, offset);
      if (cached.offsets.size > MAX_HISTORY_PAGE_OFFSETS)
        cached.offsets.delete(cached.offsets.keys().next().value!);
    };
    let pendingLineParts: Buffer[] = [];
    let invalidFinalLineMayBeIgnored = false;
    let inspectedFileEnd = position !== size;
    const decode = (line: Buffer, allowInvalidFinalLine: boolean): SessionRecord | undefined => {
      if (line.length === 0) return undefined;
      const text = line.toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        if (allowInvalidFinalLine) return undefined;
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session history is corrupt.', {
          cause
        });
      }
      return decodeJsonlValue(parsed, encoding);
    };

    // Prune scans a byte window rather than a page. Read larger batches and only one
    // delimiter before the earliest possible cut, never decode a partial prefix row.
    const chunkBytes = window ? 512 * 1024 : REVERSE_READ_CHUNK_BYTES;
    while (position > 0) {
      const start = Math.max(0, position - chunkBytes, (window?.minOffset ?? 0) - 1);
      if (start >= position) return;
      const chunk = Buffer.allocUnsafe(position - start);
      let bytesRead = 0;
      while (bytesRead < chunk.length) {
        const result = await handle.read(
          chunk,
          bytesRead,
          chunk.length - bytesRead,
          start + bytesRead
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      // Live pages may race an append. A locked prune must never publish a short suffix.
      if (window && bytesRead !== chunk.length)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Incomplete session segment read.');
      const value = chunk.subarray(0, bytesRead);
      if (!inspectedFileEnd) {
        inspectedFileEnd = true;
        invalidFinalLineMayBeIgnored = !window && value.at(-1) !== 0x0a;
      }
      let lineEnd = value.length;
      while (lineEnd > 0) {
        const index = value.lastIndexOf(0x0a, lineEnd - 1);
        if (index < 0) break;
        if (window && start + index + 1 < window.minOffset) return;
        const currentPart = value.subarray(index + 1, lineEnd);
        const line =
          pendingLineParts.length === 0
            ? currentPart
            : Buffer.concat([currentPart, ...pendingLineParts.reverse()]);
        const record = decode(line, invalidFinalLineMayBeIgnored);
        invalidFinalLineMayBeIgnored = false;
        pendingLineParts = [];
        lineEnd = index;
        if (record !== undefined) {
          remember(record, start + index + 1);
          yield record;
        }
      }
      if (lineEnd > 0) pendingLineParts.push(value.subarray(0, lineEnd));
      position = start;
    }
    if (pendingLineParts.length > 0 && (!window || window.minOffset === 0)) {
      const record = decode(
        Buffer.concat(pendingLineParts.reverse()),
        invalidFinalLineMayBeIgnored
      );
      if (record !== undefined) {
        remember(record, 0);
        yield record;
      }
    }
  } finally {
    await handle.close();
  }
}

export function segmentNumberFromPath(path: string): number | undefined {
  const match = /events-(\d{6})\.jsonl$/.exec(path);
  return match === null ? undefined : Number(match[1]);
}

/** Owns bounded reverse-read positions for the shared Store domain. */
export class SessionHistoryPageReader {
  readonly #positions = new Map<string, HistoryPagePositions>();

  async read(
    meta: SessionMeta,
    input: { limit?: number; beforeSequence?: number },
    segmentPaths: () => Promise<string[]>
  ): Promise<{ records: SessionRecord[]; previousBeforeSequence?: number }> {
    const before = input.beforeSequence ?? Number.POSITIVE_INFINITY;
    const limit = Math.min(1000, Math.max(1, input.limit ?? 100));
    const page: SessionRecord[] = [];
    let hasEarlier = false;
    const paths = (await segmentPaths()).reverse();
    for (const [pathIndex, path] of paths.entries()) {
      const segmentNumber = segmentNumberFromPath(path);
      const segment = meta.segments?.find((item) => item.number === segmentNumber);
      if (segment !== undefined && segment.firstSequence >= before) continue;
      const window = await readRecordPageFromTail(
        path,
        before,
        limit - page.length,
        this.#positions,
        meta.storage?.encoding ?? 1
      );
      page.unshift(...window.records);
      if (window.hasEarlier) {
        hasEarlier = true;
        break;
      }
      if (page.length >= limit) {
        hasEarlier = pathIndex < paths.length - 1;
        break;
      }
    }
    const previousBeforeSequence = hasEarlier ? page[0]?.sequence : undefined;
    return { records: page, ...(previousBeforeSequence ? { previousBeforeSequence } : {}) };
  }
}

export async function appendRecordBytes(
  path: string,
  serialized: string,
  onWriteFailure: (error: unknown) => void,
  onWritten?: () => void
): Promise<void> {
  const bytes = Buffer.from(serialized);
  const handle = await open(path, 'a', 0o600);
  let failure: { error: unknown } | undefined;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
      if (bytesWritten === 0)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session append is incomplete.');
      offset += bytesWritten;
    }
    try {
      onWritten?.();
    } catch {
      // A receipt observer cannot interrupt sync or fault the Session writer.
    }
    await handle.sync();
  } catch (error) {
    failure = { error };
  }
  try {
    await handle.close();
  } catch (error) {
    failure ??= { error };
  }
  if (failure) {
    // Opening/encoding failures cannot have appended bytes; write/sync/close failures can.
    onWriteFailure(failure.error);
    throw failure.error;
  }
}
