import type { ModelUsage } from '../model/contracts.js';
import type { SessionRecord } from './record-contract.js';
import { latestModelContextGeneration } from './record-projection.js';

export type CompactCut = { readonly recordId: string; readonly occurrence: number };

export interface PreparedCompact {
  readonly version: 1;
  readonly id: string;
  /** Publication epoch for diagnostics; replay admits the receipt by journal order. */
  readonly generation: string | null;
  readonly cut: CompactCut;
  readonly worldBoundary: readonly string[];
  readonly summary: string;
  readonly usage?: ModelUsage;
}

export function parsePreparedCompact(
  record: SessionRecord | undefined
): PreparedCompact | undefined {
  if (record?.type !== 'compact.prepared') return undefined;
  const value = record.payload as Partial<PreparedCompact> | null;
  if (
    value?.version !== 1 ||
    typeof value.id !== 'string' ||
    (value.generation !== null && typeof value.generation !== 'string') ||
    typeof value.summary !== 'string' ||
    !value.summary.trim() ||
    !Array.isArray(value.worldBoundary) ||
    value.worldBoundary.some((id) => typeof id !== 'string') ||
    typeof value.cut?.recordId !== 'string' ||
    !Number.isSafeInteger(value.cut.occurrence) ||
    value.cut.occurrence < 1
  )
    return undefined;
  return value as PreparedCompact;
}

/** Read after the supplied journal boundary, independent of the writer's model settings. */
export function latestPreparedCompact(
  records: readonly SessionRecord[],
  boundary: string | undefined
): { readonly record: SessionRecord; readonly value: PreparedCompact } | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (record.recordId === boundary) break;
    if (record.type !== 'compact.prepared') continue;
    const value = parsePreparedCompact(record);
    return value && { record, value };
  }
  return undefined;
}

/** Legacy GC receipts consume the cut, including duplicate preparations of the same cut. */
export function legacyGcAdoptedCut(
  records: readonly SessionRecord[],
  cut: CompactCut,
  receipts: readonly number[] | undefined
): boolean {
  if (!receipts?.length) return false;
  const selected = new Set(receipts);
  return records.some((record) => {
    if (!selected.has(record.sequence)) return false;
    const earlier = parsePreparedCompact(record)?.cut;
    return earlier?.recordId === cut.recordId && earlier.occurrence === cut.occurrence;
  });
}

/** Reproduce the former receipt selection rule only for historical checkpoint validation. */
export function legacyGcCompactSummaryReceipt(
  records: readonly SessionRecord[],
  baseSequence: number,
  priorReceipts: readonly number[] = []
) {
  const prepared = latestPreparedCompact(records, latestModelContextGeneration(records));
  if (!prepared) return undefined;
  const { cut } = prepared.value;
  const anchor = records.find((record) => record.recordId === cut.recordId);
  if (!anchor || anchor.sequence < baseSequence || anchor.sequence >= prepared.record.sequence)
    return undefined;
  if (legacyGcAdoptedCut(records, cut, priorReceipts)) return undefined;
  return prepared.record.sequence;
}
