import { conversationPayload } from './conversation-history.js';

export function isCompletedContextCompaction(item: unknown): item is {
  kind: 'context_compaction';
  status: 'COMPLETED';
  payload?: unknown;
} {
  const value = conversationPayload(item);
  if (value?.kind !== 'context_compaction' || value.status !== 'COMPLETED') return false;
  return isInstalled(conversationPayload(value.payload));
}

function isInstalled(payload: Record<string, unknown> | undefined): boolean {
  // A Run may finalize an unfinished item without installing its candidate.
  return (
    payload?.phase === 'COMPLETED' ||
    (payload?.phase === undefined && typeof payload?.mode !== 'string')
  );
}

export function showsContextCompaction(
  payload: Record<string, unknown> | undefined,
  status: string | undefined
): boolean {
  const pending = status === 'PENDING' || status === 'IN_PROGRESS';
  if (pending && payload?.stage === 'READY') return false;
  if (status === 'COMPLETED') return isInstalled(payload);
  return payload?.mode !== 'BACKGROUND' || (pending && payload.stage === 'WAITING');
}
