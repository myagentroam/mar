import { dirname } from 'node:path';
import { AgentError } from '../../../error.js';
import { toolResourcePruneGuard } from '../../tool-result-resources.js';
import type { SessionHistoryPruneOptions, SessionHistoryPruneResult } from '../contracts.js';
import {
  isCompactCheckpoint,
  isNativeUserTurn,
  indexedExecutionModel
} from '../execution-state.js';
import { stateBaselineFromCheckpoint } from '../state-baseline.js';
import type { SessionMeta, SessionRecord } from '../types.js';
import { readRecordsFromHead, readRecordsFromTail, segmentNumberFromPath } from './records.js';

/** Prefix deletion is physical maintenance, not a new model checkpoint. Keep all surviving
 * identities and the original creation record. Never read resource bodies to choose a cut. */
export function historyBytes(meta: SessionMeta): number {
  return meta.segments?.reduce((sum, segment) => sum + segment.bytes, 0) ?? 0;
}
export function skipPrune(
  bytes: number,
  reason: NonNullable<SessionHistoryPruneResult['reason']>
): SessionHistoryPruneResult {
  return {
    pruned: false,
    previousBytes: bytes,
    retainedBytes: bytes,
    removedResourceCount: 0,
    reason
  };
}

/** A missing derived index must go through writer recovery rather than silently skipping. */
export function indexedPruneSkip(meta: SessionMeta, maxBytes: number) {
  const segments = meta.segments;
  if (!segments?.length) return;
  const bytes = historyBytes(meta);
  if (bytes <= maxBytes) return skipPrune(bytes, 'below_threshold');
  if (meta.stateFormat !== 1 || !meta.resume?.state) return;
  if (!meta.resume.compactSequence) return skipPrune(bytes, 'no_eligible_boundary');
  // When even the newest checkpoint is outside the budget, no older one can help.
  const latest = meta.resume.compactSequence;
  const position = meta.resume.state.positions[latest];
  if (position) {
    let suffix = 0;
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i]!;
      suffix += segment.bytes;
      if (segment.firstSequence <= latest) {
        if (suffix - position.offset >= maxBytes) return skipPrune(bytes, 'no_eligible_boundary');
        break;
      }
    }
  }
}

/** Walk backward only until an earlier checkpoint cannot improve the distance to the target.
 * A missing non-model baseline cannot restore Code Mode, extensions or Todo by itself. */
export async function selectPruneTail(
  meta: SessionMeta,
  paths: readonly string[],
  options: SessionHistoryPruneOptions,
  loadCount: () => Promise<number>
): Promise<SessionRecord[] | undefined> {
  const segments = meta.segments;
  const { retainBytes, maxBytes } = options;
  if (!segments || segments.length !== paths.length)
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session segments do not match the journal.');
  let laterBytes = 0;
  let bytes = 0;
  let protectedInputSeen = options.requiredClientMessageId === undefined;
  let selected = 0;
  let distance = Infinity;
  const newest: SessionRecord[] = [];
  if (!paths.length) return;
  const retainsTools = toolResourcePruneGuard(dirname(paths[0]!));
  let next = meta.nextSequence;
  for (let i = paths.length - 1; i >= 0; i--) {
    const segment = segments[i]!;
    if (segmentNumberFromPath(paths[i]!) !== segment.number)
      throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session segment is missing.');
    // An oversized single row is a segment of its own. Do not load its body just to
    // discover that every possible boundary here is too far back.
    if (
      segment.firstSequence === segment.lastSequence &&
      (laterBytes + segment.bytes >= maxBytes ||
        laterBytes + segment.bytes > retainBytes + distance)
    )
      break;
    const offsetOf = (offset: number) => {
      bytes = laterBytes + segment.bytes - offset;
    };
    for await (const record of readRecordsFromTail(
      paths[i]!,
      undefined,
      2,
      offsetOf,
      segment.bytes
    )) {
      if (record.sessionId !== meta.id || record.sequence >= next)
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session suffix is out of order.');
      next = record.sequence;
      if (bytes >= maxBytes || bytes > retainBytes + distance) break;
      newest.push(record);
      if (
        !protectedInputSeen &&
        record.type === 'turn.user' &&
        (record.payload as { clientMessageId?: unknown })?.clientMessageId ===
          options.requiredClientMessageId
      )
        protectedInputSeen = true;
      if (
        !protectedInputSeen ||
        bytes < retainBytes / 2 ||
        !isCompactCheckpoint(record) ||
        !stateBaselineFromCheckpoint(record) ||
        !(await retainsTools(newest, record.sequence))
      )
        continue;
      selected = newest.length;
      distance = Math.abs(bytes - retainBytes);
      if (bytes >= retainBytes) break;
    }
    if (bytes >= maxBytes || bytes >= retainBytes + distance) break;
    laterBytes += segment.bytes;
  }
  if (!selected) return;
  newest.length = selected;
  const tail = newest.reverse();
  const head = readRecordsFromHead(paths[0]!, 2);
  let created: SessionRecord | undefined;
  for await (const record of head) {
    created = record;
    break;
  }
  if (
    created?.type !== 'session.created' ||
    created.sessionId !== meta.id ||
    created.sequence !== 1
  )
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session creation record is missing.');
  const previous = created.payload as { firstRetainedSequence?: number };
  const firstRetainedSequence = tail[0]!.sequence;
  if (firstRetainedSequence <= (previous.firstRetainedSequence ?? 2)) return;
  let userTurns = meta.resume?.userTurns ?? (await loadCount());
  for (const record of tail) if (isNativeUserTurn(record)) userTurns--;
  if (userTurns < 0)
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session user count is inconsistent.');
  // A Compact can bisect an Execution. Its header may be gone even though its model is current.
  tail.unshift({
    ...created,
    payload: {
      ...previous,
      title: meta.title,
      automaticTitle: meta.automaticTitlePending === true,
      prunedUserTurns: userTurns,
      firstRetainedSequence,
      ...indexedExecutionModel(meta.resume)
    }
  });
  return tail;
}
