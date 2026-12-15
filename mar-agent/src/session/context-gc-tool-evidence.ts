import type { SessionRecord } from './record-contract.js';

/** Early exec can finish before the model batch is journaled; only its own durable dispatch proves the earlier event. */
export function findEarlyExecCompletion(
  records: readonly SessionRecord[],
  call: SessionRecord,
  result: SessionRecord
): SessionRecord | undefined {
  if (
    call.type !== 'model.context' ||
    result.type !== 'model.context' ||
    !call.executionId ||
    result.executionId !== call.executionId ||
    result.turnId !== call.turnId ||
    result.sequence <= call.sequence ||
    !isRecord(call.payload) ||
    call.payload.role !== 'tool_call' ||
    call.payload.name !== 'run_command' ||
    typeof call.payload.callId !== 'string' ||
    !isRecord(result.payload) ||
    result.payload.role !== 'tool' ||
    result.payload.name !== 'run_command' ||
    result.payload.callId !== call.payload.callId
  )
    return undefined;

  let low = 0;
  let high = records.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (records[mid]!.sequence < call.sequence) low = mid + 1;
    else high = mid;
  }
  let completed: SessionRecord | undefined;
  let admitted = false;
  for (let index = low - 1; index >= 0; index--) {
    const record = records[index]!;
    const payload = record.payload;
    if (
      record.executionId !== call.executionId ||
      record.turnId !== call.turnId ||
      !isRecord(payload) ||
      payload.callId !== call.payload.callId
    )
      continue;
    // Do not borrow evidence from an earlier use of the same call ID.
    if (record.type === 'model.context') return undefined;
    if (record.type === 'tool.early_admitted') {
      if (!completed || admitted) return undefined;
      admitted = true;
    } else if (payload.parentCallId === undefined) {
      if (record.type === 'tool.started')
        return payload.type === 'tool.started' && payload.toolName === 'run_command' && admitted
          ? completed
          : undefined;
      if (record.type === 'tool.failed') return undefined;
      if (record.type === 'tool.completed') {
        if (payload.type !== 'tool.completed' || payload.toolName !== 'run_command' || completed)
          return undefined;
        completed = record;
      }
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
