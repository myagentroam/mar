import type { SessionStoreCompactInput } from './contracts.js';
import type { SessionRecord } from '../record-contract.js';
import { latestValidContextGcCheckpoint, contextGcBaseSequence } from '../context-gc-checkpoint.js';
import type { ContextGcBase } from '../context-gc-contract.js';
import {
  retainedScope,
  retainedGcRecords,
  retainedGcMessages,
  reclaimedFragments,
  type RetainedGcEntry
} from '../context-gc-tail.js';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function evidence(record: SessionRecord): RetainedGcEntry | undefined {
  const { type, payload } = record;
  if (!object(payload)) return;
  if (type === 'code.cell.completed')
    return {
      ...retainedScope(record),
      type,
      payload: { cellId: payload.cellId, status: payload.status }
    };
  if (type === 'tool.early_admitted' && typeof payload.callId === 'string')
    return { ...retainedScope(record), type, payload: { callId: payload.callId } };
  if (!['tool.started', 'tool.completed', 'tool.failed'].includes(type)) return;
  const { toolName, callId, parentCallId, truncated, code, data } = payload;
  if (typeof callId !== 'string' || typeof toolName !== 'string') return;
  const fact: Record<string, unknown> = {
    type: payload.type,
    toolName,
    callId,
    parentCallId,
    truncated,
    code
  };
  if (type === 'tool.started' && (parentCallId || toolName === 'todo')) fact.input = payload.input;
  if (object(data)) {
    if (toolName === 'run_code' || toolName === 'run_code_wait')
      fact.data = { cellId: data.cellId, status: data.status };
    else if (toolName === 'run_command' || toolName === 'run_command_wait') {
      const { stdout: _out, stderr: _err, executionSource: _src, ...metadata } = data;
      fact.data = metadata;
    } else if (toolName === 'apply_patch' || toolName.startsWith('agent_')) fact.data = data;
    else if (toolName === 'todo' || toolName === 'todo_write')
      fact.data = { revision: data.revision };
  }
  return { ...retainedScope(record), type, payload: fact };
}

/** Keep only facts belonging to retained calls, in their original order. The
 * index in the retained message array replaces the original message payload. */
export async function captureRetainedGcEvidence(
  input: SessionStoreCompactInput,
  checkpointBase: ContextGcBase,
  newestFirst: AsyncIterable<SessionRecord>
): Promise<RetainedGcEntry[]> {
  const { retainedGcSources: sources, retainedModelContext: tail } = input;
  if (!tail || !sources || tail.length !== sources.length) return [];
  const base = contextGcBaseSequence(checkpointBase);
  const start = sources.reduce<number>(
    (n, s) => (s !== null && Number.isSafeInteger(s) && s >= base ? Math.min(n, s) : n),
    Infinity
  );
  if (!Number.isFinite(start)) return [];
  // Streaming commands may settle before even the first retained model item is journaled.
  const includeDispatch =
    start > base && tail.some((m) => m.role === 'tool_call' && m.name === 'run_command');
  const records: SessionRecord[] = [];
  for await (const r of newestFirst) {
    if (
      r.sequence < start &&
      (!includeDispatch ||
        r.sequence <= base ||
        r.type === 'execution.header' ||
        (r.type === 'model.attempt' && object(r.payload) && r.payload.state === 'STARTED'))
    )
      break;
    records.push(r);
    if (r.sequence === base || (!includeDispatch && r.sequence === start)) break;
  }
  records.reverse();
  const previous = records[0]?.type === 'compact.completed' ? retainedGcRecords(records[0]) : [];
  const bySequence = new Map(records.map((r) => [r.sequence, r]));
  const rows = new Map<number, RetainedGcEntry>();
  const reclaimed = new Map<string, Set<string>>();
  // A preview retained across another Compact is not an original observation.
  for (const r of previous) {
    const prior = reclaimedFragments(r);
    if (prior.length) reclaimed.set(r.recordId, new Set(prior));
  }
  // The suffix can omit the physical base. Use its indexed identity and the same
  // checkpoint selection as restore, including fallback to an older valid generation.
  const latest = latestValidContextGcCheckpoint(records, undefined, checkpointBase);
  for (const replacement of latest?.payload.replacements ?? []) {
    if (replacement.kind === 'READ_OUTPUT_ITEMS') continue;
    const { recordId, observationId } = replacement.target;
    const fragments = reclaimed.get(recordId) ?? new Set<string>();
    fragments.add(observationId ?? '');
    reclaimed.set(recordId, fragments);
  }
  const calls = new Set<string>();
  const cells = new Set<string>();
  const key = (executionId: string | undefined, id: unknown) => JSON.stringify([executionId, id]);
  const priorMessages = previous.length ? retainedGcMessages(records[0]!, previous) : [];
  let cursor = priorMessages.length;
  // Repeated Compact can retain a suffix of a former tail. Resolve reused IDs
  // from the end without reading records preceding the last checkpoint.
  for (let index = tail.length - 1; index >= 0; index--) {
    const sequence = sources[index];
    if (!sequence) continue;
    const message = tail[index]!;
    const matches = (r: SessionRecord) =>
      r.type === 'model.context' &&
      object(r.payload) &&
      r.payload.role === message.role &&
      (message.role === 'provider'
        ? object(r.payload.item) && r.payload.item.call_id === message.item?.call_id
        : r.payload.callId === message.callId && r.payload.name === message.name);
    let source = bySequence.get(sequence);
    if (source?.type === 'compact.completed') {
      source = undefined;
      for (let position = cursor - 1; position >= 0; position--) {
        const candidate = priorMessages[position];
        if (!candidate || !matches(candidate)) continue;
        source = candidate;
        cursor = position;
        break;
      }
    }
    if (!source || !matches(source)) continue;
    const fragments = reclaimed.get(source.recordId);
    rows.set(source.sequence, {
      ...retainedScope(source),
      index,
      ...(fragments ? { reclaimed: [...fragments] } : {})
    });
    if (message.role === 'tool_call') calls.add(key(source.executionId, message.callId));
  }
  const facts = [...previous, ...records];
  for (const r of facts) {
    const p = r.payload;
    if (!object(p) || !calls.has(key(r.executionId, p.parentCallId ?? p.callId))) continue;
    const event = evidence(r);
    if (!event) continue;
    rows.set(r.sequence, event);
    if (object(p.data) && typeof p.data.cellId === 'string') cells.add(p.data.cellId);
  }
  for (const r of facts)
    if (
      r.type === 'code.cell.completed' &&
      object(r.payload) &&
      typeof r.payload.cellId === 'string' &&
      cells.has(r.payload.cellId)
    )
      rows.set(r.sequence, evidence(r)!);
  return [...rows].sort(([a], [b]) => a - b).map(([, row]) => row);
}
