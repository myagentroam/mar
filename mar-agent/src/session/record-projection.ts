import { z } from 'zod';
import type { ModelInputMetadata } from '../model/contracts.js';
import type { AgentEvent } from '../runtime/events.js';
import type { CompactHistoryMessage, SessionRecord } from './record-contract.js';

/** Structural marker only: ordinary messages containing XML are never boundaries. */
export function isForkBoundary(record: SessionRecord | undefined): boolean {
  if (record?.type !== 'model.context') return false;
  const payload = record.payload;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'forkBoundary' in payload &&
    payload.forkBoundary === true
  );
}

export function isAgentEvent(value: unknown): value is AgentEvent {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.type === 'string' &&
    event.type !== 'reasoning.summary' &&
    typeof event.eventId === 'string' &&
    typeof event.sequence === 'number' &&
    typeof event.timestamp === 'string' &&
    typeof event.sessionId === 'string' &&
    typeof event.executionId === 'string'
  );
}

export function compactSummaryFromCheckpoint(
  record: SessionRecord | undefined
): string | undefined {
  if (record?.type !== 'compact.completed') return undefined;
  const payload = record.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const summary = (payload as { summary?: unknown }).summary;
  return typeof summary === 'string' && summary.trim().length > 0 ? summary : undefined;
}

/** GC and Compact both establish a new active model projection. */
export function latestModelContextGeneration(
  records: readonly SessionRecord[]
): string | undefined {
  return records.findLast(
    (record) =>
      record.type === 'context.gc.completed' || compactSummaryFromCheckpoint(record) !== undefined
  )?.recordId;
}

export function replacementHistoryFromCheckpoint(
  record: SessionRecord
): CompactHistoryMessage[] | undefined {
  if (compactSummaryFromCheckpoint(record) === undefined) return undefined;
  const history = (record.payload as { replacementHistory?: unknown }).replacementHistory;
  if (!Array.isArray(history)) return undefined;
  const result: CompactHistoryMessage[] = [];
  let summaries = 0;
  for (const message of history) {
    if (
      message === null ||
      typeof message !== 'object' ||
      message.role !== 'user' ||
      typeof message.content !== 'string' ||
      (message.kind !== 'user_input' &&
        message.kind !== 'extension_input' &&
        !(message.kind === 'summary' && message.content.trim().length > 0))
    )
      return undefined;
    const metadata = parseModelInputMetadata(message.metadata);
    if (
      message.metadata !== undefined &&
      (!metadata ||
        (message.kind === 'extension_input'
          ? metadata.source !== 'extension'
          : message.kind !== 'user_input' || metadata.source === 'extension'))
    )
      return undefined;
    if (message.kind === 'summary') summaries++;
    result.push({
      role: 'user',
      content: message.content,
      kind: message.kind,
      ...(metadata === undefined ? {} : { metadata })
    });
  }
  return summaries === 1 ? result : undefined;
}

export function parseModelInputMetadata(value: unknown): ModelInputMetadata | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const metadata = value as Record<string, unknown>;
  if (
    metadata.source !== 'user' &&
    metadata.source !== 'parent_agent' &&
    metadata.source !== 'extension'
  )
    return undefined;
  return {
    source: metadata.source,
    ...(metadata.source === 'user' && isReceiptTime(metadata.receivedAt)
      ? { receivedAt: metadata.receivedAt }
      : {}),
    ...(typeof metadata.recordId === 'string' && metadata.recordId.length <= 128
      ? { recordId: metadata.recordId }
      : {}),
    ...(typeof metadata.clientMessageId === 'string'
      ? { clientMessageId: metadata.clientMessageId }
      : {}),
    ...(typeof metadata.extensionId === 'string' && metadata.extensionId.length <= 128
      ? { extensionId: metadata.extensionId }
      : {}),
    ...(metadata.truncated === true ? { truncated: true } : {})
  };
}

// Date.parse normalizes invalid calendar dates. Validate before projecting or replaying a clock.
const minuteSchema = z.iso.datetime({ offset: true, precision: -1 });
const timestampSchema = z.iso.datetime({ offset: true }).or(minuteSchema);
const receiptSchema = z.iso.datetime({ offset: true, precision: 0 }).or(minuteSchema);

// Older checkpoints recorded minutes only. Keep their original precision on replay.
export function isReceiptTime(value: unknown): value is string {
  return (
    typeof value === 'string' && !value.endsWith('Z') && receiptSchema.safeParse(value).success
  );
}

/** Only a receipt supplies the clock. A reconstructed application has its own, later timestamp. */
function receiptTime(timestamp?: string): string | undefined {
  if (!timestamp || !timestampSchema.safeParse(timestamp).success) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60000).toISOString().slice(0, 19);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export function inputMetadataFromRecord(
  record: SessionRecord,
  receiptTimestamp?: string
): ModelInputMetadata {
  const payload = record.payload as Record<string, unknown>;
  const source = payload.source as Record<string, unknown> | undefined;
  const receivedAt =
    record.type === 'turn.user' && !payload.inputSource ? receiptTime(receiptTimestamp) : undefined;
  return {
    ...(receivedAt ? { receivedAt } : {}),
    source:
      record.type === 'extension.input' || payload.inputSource === 'extension'
        ? 'extension'
        : payload.inputSource === 'parent_agent'
          ? 'parent_agent'
          : 'user',
    recordId: record.recordId,
    ...(typeof payload.clientMessageId === 'string'
      ? { clientMessageId: payload.clientMessageId }
      : {}),
    ...(typeof source?.extensionId === 'string' && source.extensionId.length <= 128
      ? { extensionId: source.extensionId }
      : {})
  };
}
