import type { CompactCut } from '../../session/prepared-compact.js';
import type { SessionModelMessage } from '../../session/model-request.js';
import type { SessionRecord } from '../../session/record-contract.js';

type Sources = WeakMap<SessionModelMessage, SessionRecord>;

/** A record can project a group of messages (including a prior Compact checkpoint). */
export function compactCut(
  prefix: readonly SessionModelMessage[],
  sources: Sources,
  end = prefix.length
): CompactCut | undefined {
  const last = prefix[end - 1];
  const recordId = last && sources.get(last)?.recordId;
  if (!recordId) return undefined;
  let occurrence = 0;
  for (let index = 0; index < end; index++)
    if (sources.get(prefix[index]!)?.recordId === recordId) occurrence++;
  return { recordId, occurrence };
}

export function prefixAtCompactCut(
  messages: readonly SessionModelMessage[],
  sources: Sources,
  cut: CompactCut
): SessionModelMessage[] | undefined {
  const end = indexAtCompactCut(messages, sources, cut);
  return end === -1 ? undefined : messages.slice(0, end + 1);
}

export function indexAtCompactCut(
  messages: readonly SessionModelMessage[],
  sources: Sources,
  cut: CompactCut
): number {
  let remaining = cut.occurrence;
  return messages.findIndex(
    (message) => sources.get(message)?.recordId === cut.recordId && --remaining === 0
  );
}
