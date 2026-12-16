import type { SessionRecord } from './record-contract.js';

// Ordered rows are local to this checkpoint. Tool bodies live only in retainedModelContext.
export type RetainedGcEntry = { executionId?: string; turnId?: string } & (
  | { index: number; reclaimed?: readonly string[] }
  | { type: string; payload: Record<string, unknown> }
);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function retainedScope(record: Pick<SessionRecord, 'executionId' | 'turnId'>) {
  return {
    ...(record.executionId ? { executionId: record.executionId } : {}),
    ...(record.turnId ? { turnId: record.turnId } : {})
  };
}

type RetainedRecord = SessionRecord & { reclaimed?: readonly string[] };
export function reclaimedFragments(record: SessionRecord): readonly string[] {
  const ids = (record as RetainedRecord).reclaimed;
  return Array.isArray(ids) ? ids : [];
}

export function retainedGcId(compact: SessionRecord, index: number) {
  return `${compact.recordId}:retained:${index}`;
}

/** Compact-local order occupies the discarded prefix, never the live record range.
 * No attempts are carried forward, so all retained rows age from installation. */
export function retainedGcRecords(compact: SessionRecord): SessionRecord[] {
  if (compact.type !== 'compact.completed' || !object(compact.payload)) return [];
  const { retainedModelContext: tail, retainedGcEvidence } = compact.payload;
  if (!Array.isArray(tail)) return [];
  const saved: RetainedGcEntry[] = Array.isArray(retainedGcEvidence) ? retainedGcEvidence : [];
  const rows: RetainedRecord[] = [];
  const known = new Set<number>();
  for (const entry of saved) {
    if (!object(entry)) return [];
    const isMessage = 'index' in entry;
    const isFact = 'type' in entry;
    if (isMessage === isFact) return [];
    const index = isMessage ? entry.index : undefined;
    if (index !== undefined) {
      if (!Number.isSafeInteger(index) || !object(tail[index]) || known.has(index)) return [];
      known.add(index);
    } else if (
      !('type' in entry) ||
      ![
        'tool.started',
        'tool.completed',
        'tool.failed',
        'tool.early_admitted',
        'code.cell.completed'
      ].includes(entry.type) ||
      !object(entry.payload)
    )
      return [];
    const { executionId: _execution, turnId: _turn, ...base } = compact;
    rows.push({
      ...base,
      ...retainedScope(entry),
      ...('index' in entry && entry.reclaimed ? { reclaimed: entry.reclaimed } : {}),
      recordId:
        index !== undefined
          ? retainedGcId(compact, index)
          : `${compact.recordId}:fact:${rows.length}`,
      type: 'type' in entry ? entry.type : 'model.context',
      payload: 'index' in entry ? tail[entry.index] : entry.payload
    });
  }
  // Old checkpoints can prove independent Code Mode values from the paired
  // messages alone. Never invent a success event for evidence-dependent tools.
  const pending = new Map<string, number>();
  for (const [index, item] of tail.entries()) {
    if (known.has(index) || !item || typeof item.callId !== 'string') continue;
    if (item.role === 'tool_call') {
      pending.set(item.callId, index);
      continue;
    }
    if (item.role !== 'tool') continue;
    const start = pending.get(item.callId);
    pending.delete(item.callId);
    if (
      start === undefined ||
      !['run_code', 'run_code_wait'].includes(tail[start].name) ||
      (item.name !== undefined && item.name !== tail[start].name)
    )
      continue;
    for (const slot of [start, index])
      rows.push({
        ...compact,
        type: 'model.context',
        executionId: retainedGcId(compact, start),
        recordId: retainedGcId(compact, slot),
        payload: tail[slot]
      });
  }
  return rows
    .map((r, i) => ({ ...r, sequence: compact.sequence - rows.length + i }))
    .filter((r) => r.sequence > 0);
}

/** The model keeps tail order even when older rows lack physical event evidence. */
export function retainedGcMessages(
  compact: SessionRecord,
  rows = retainedGcRecords(compact)
): SessionRecord[] {
  if (!object(compact.payload) || !Array.isArray(compact.payload.retainedModelContext)) return [];
  const byId = new Map(rows.map((r) => [r.recordId, r]));
  return compact.payload.retainedModelContext.flatMap(
    (_, index) => byId.get(retainedGcId(compact, index)) ?? []
  );
}

export function gcEvidenceRecords(records: readonly SessionRecord[]): readonly SessionRecord[] {
  const index = records.findLastIndex((r) => r.type === 'compact.completed');
  return index < 0 ? records : [...retainedGcRecords(records[index]!), ...records.slice(index)];
}
