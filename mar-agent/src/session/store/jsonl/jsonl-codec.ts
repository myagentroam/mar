import { z } from 'zod';
import { AgentError } from '../../../error.js';
import { inputImageReference } from './images.js';
import type { SessionRecord } from '../types.js';

type LogicalSessionRecord = SessionRecord;

/** Decode one complete JSONL record using the encoding selected by the Session index. */
export function decodeJsonlRecord(line: string, encoding: number): LogicalSessionRecord {
  assertEncoding(encoding);
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (cause) {
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session record is corrupt.', { cause });
  }
  return decodeJsonlValue(value, encoding);
}

/** Decode an already-parsed line without repeating JSON parsing. */
export function decodeJsonlValue(value: unknown, encoding: number): LogicalSessionRecord {
  assertEncoding(encoding);
  return decodeRecord(value, encoding);
}

/** Encode one v2 record without a line delimiter; the segment writer owns framing. */
export function encodeJsonlRecord(record: LogicalSessionRecord, encoding: number): string {
  assertEncoding(encoding);
  if (encoding !== 2) throw unsupportedEncoding();
  let line: string | undefined;
  try {
    line = JSON.stringify(normalizeJsonlRecord(record));
  } catch (cause) {
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session record is not serializable.', {
      cause
    });
  }
  if (line === undefined) throw corruptRecord();
  return line;
}

/** Normalize known physical image references without examining unrelated payload fields. */
export function normalizeJsonlRecord(record: LogicalSessionRecord): LogicalSessionRecord {
  return decodeRecord(record, 2);
}

function decodeRecord(value: unknown, encoding: number): LogicalSessionRecord {
  if (!isObject(value)) throw corruptRecord();
  if (isObject(value.payload)) {
    const payload = value.payload;
    // Mixed windows were introduced after the v1 journal. Never reinterpret a future legacy record.
    const mediaVersion = encoding;
    if (value.type === 'context.gc.completed') {
      rejectFuture(payload.version, 1);
      if (isObject(payload.inlineMedia) && isObject(payload.inlineMedia.state))
        rejectFuture(payload.inlineMedia.state.version, mediaVersion);
    } else if (value.type === 'resource.window') {
      rejectFuture(payload.version, mediaVersion);
    } else if (value.type === 'compact.completed' && isObject(payload.inlineMediaState)) {
      rejectFuture(payload.inlineMediaState.version, mediaVersion);
    }
  }
  const version = value.schemaVersion;
  if (typeof version === 'number' && Number.isSafeInteger(version) && version > 1)
    throw unsupportedEncoding();
  if ((encoding === 1 && version !== 1) || (encoding === 2 && 'schemaVersion' in value))
    throw corruptRecord();
  if (
    typeof value.recordId !== 'string' ||
    value.recordId.length === 0 ||
    !Number.isSafeInteger(value.sequence) ||
    (value.sequence as number) < 1 ||
    typeof value.timestamp !== 'string' ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length === 0 ||
    typeof value.type !== 'string' ||
    value.type.length === 0 ||
    !Object.hasOwn(value, 'payload') ||
    (value.executionId !== undefined && typeof value.executionId !== 'string') ||
    (value.turnId !== undefined && typeof value.turnId !== 'string')
  )
    throw corruptRecord();

  const { schemaVersion: _version, ...record } = value;
  record.payload = decodePayload(value.type, value.payload, encoding);
  return record as unknown as LogicalSessionRecord;
}

function rejectFuture(version: unknown, current: number): void {
  if (typeof version === 'number' && Number.isSafeInteger(version) && version > current)
    throw unsupportedEncoding();
}

function decodePayload(type: string, payload: unknown, encoding: number): unknown {
  if (!isObject(payload)) return payload;
  if (type === 'turn.user' || type === 'extension.input' || type === 'model.context')
    return decodeImageField(payload, encoding);
  if (type !== 'compact.completed') return payload;
  return {
    ...payload,
    ...(Array.isArray(payload.pendingInputs)
      ? { pendingInputs: payload.pendingInputs.map((record) => decodeRecord(record, encoding)) }
      : {}),
    ...(Array.isArray(payload.retainedModelContext)
      ? {
          retainedModelContext: payload.retainedModelContext.map((message) =>
            isObject(message) ? decodeImageField(message, encoding) : message
          )
        }
      : {})
  };
}

// Only SDK-owned media fields are decoded. Persistent parts are private references,
// never inline data or URLs, including in deferred inputs and Compact snapshots.
const seconds = z.number().nonnegative();
const positive = z.number().int().positive();
const resource = z.strictObject({
  resourceInputVersion: z.literal(1),
  resourceId: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: positive,
  mimeType: z.string()
});
const audio = resource.extend({
  mimeType: z.enum(['audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm']),
  startSeconds: seconds.optional(),
  durationSeconds: z.number().positive(),
  channels: positive,
  sampleRate: positive
});
const position = z.number().int().nonnegative().optional();
const storedMedia = z.array(
  z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('audio'),
      position,
      observationId: z.string().uuid().optional(),
      audio
    }),
    z.strictObject({
      type: z.literal('video_reference'),
      position,
      videoId: z.string().min(1).max(64)
    }),
    z.strictObject({
      type: z.literal('video_metadata'),
      position,
      durationSeconds: z.number().positive(),
      width: positive,
      height: positive,
      fps: z.number().positive(),
      hasAudio: z.boolean()
    }),
    z.strictObject({
      type: z.literal('video_segment'),
      observationId: z.string().uuid().optional(),
      position,
      startSeconds: seconds,
      endSeconds: z.number().positive(),
      audio: audio.extend({ startSeconds: seconds }).optional(),
      spectrogram: resource.extend({ mimeType: z.literal('image/png') }).nullish(),
      frames: z
        .array(
          resource.extend({
            mimeType: z.enum(['image/jpeg', 'image/png']),
            timestampSeconds: seconds
          })
        )
        .max(64)
    })
  ])
);
function admitMedia(value: unknown) {
  if (value === undefined) return;
  const result = storedMedia.safeParse(value);
  if (!result.success) {
    if (Array.isArray(value))
      for (const item of value)
        if (isObject(item)) {
          if (isObject(item.audio)) rejectFuture(item.audio.resourceInputVersion, 1);
          if (isObject(item.spectrogram)) rejectFuture(item.spectrogram.resourceInputVersion, 1);
          if (Array.isArray(item.frames))
            for (const frame of item.frames)
              if (isObject(frame)) rejectFuture(frame.resourceInputVersion, 1);
        }
    throw corruptRecord();
  }
  for (const m of result.data)
    if (m.type === 'video_segment') {
      if (m.endSeconds <= m.startSeconds || (!m.audio && !m.frames.length && !m.spectrogram))
        throw corruptRecord();
      let last = -1;
      for (const { timestampSeconds: t } of m.frames) {
        if (t < m.startSeconds || t >= m.endSeconds || t <= last) throw corruptRecord();
        last = t;
      }
    }
}
function decodeImageField(
  payload: Record<string, unknown>,
  _encoding: number
): Record<string, unknown> {
  admitMedia(payload.media);
  if (typeof payload.inputRef === 'string' && isObject(payload.input))
    admitMedia(payload.input.media);
  if (!Array.isArray(payload.images)) return payload;
  return {
    ...payload,
    images: payload.images.map((image: unknown) => {
      if (
        isObject(image) &&
        typeof image.resourceInputVersion === 'number' &&
        Number.isSafeInteger(image.resourceInputVersion) &&
        image.resourceInputVersion > 1
      )
        throw unsupportedEncoding();
      // Older unsupported image formats and already-logical image references remain untouched.
      if (!isObject(image) || image.resourceInputVersion !== 1 || !Object.hasOwn(image, 'fileName'))
        return image;
      const reference = inputImageReference(image);
      if (!reference?.resourceId) throw corruptRecord();
      const { fileName: _fileName, ...logical } = image;
      return logical;
    })
  };
}

function assertEncoding(encoding: number): void {
  if (encoding !== 1 && encoding !== 2) throw unsupportedEncoding();
}

function unsupportedEncoding(): AgentError {
  return new AgentError(
    'MAR_AGENT_SESSION_VERSION_UNSUPPORTED',
    'Session encoding is unsupported.'
  );
}

function corruptRecord(): AgentError {
  return new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session record is corrupt.');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
