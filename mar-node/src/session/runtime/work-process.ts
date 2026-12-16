import { createHash } from 'node:crypto';
import { parseComposerTags } from '@myagentroam/protocol';
import type { NodeConversationItem, NodeConversationTurn } from '../../runtime-model.js';

const members = new Set([
  'reasoning',
  'tool_call',
  'command_execution',
  'file_change',
  'todo_list'
]);
const boundaries = new Set([
  'user_message',
  'assistant_message',
  'approval_request',
  'user_input_request',
  'plan',
  'turn_summary'
]);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Turn boundaries alone cannot distinguish a new Run from a Goal continuation. */
function collaborationOrigin(
  item: NodeConversationItem,
  userItemId: NodeConversationTurn['userItemId']
) {
  if (item.kind !== 'user_message' || item.permissionStop !== undefined) return undefined;
  const payload = record(item.payload);
  if (payload.source === 'SCHEDULED' || typeof payload.text !== 'string') return undefined;
  const parts = parseComposerTags(payload.text);
  const origin = parts.find((part) => part.kind === 'mar_session_origin');
  if (
    !origin?.payload.sessionId ||
    origin.payload.sessionId === item.sessionId ||
    parts.some(({ kind }) =>
      [
        'mar_channel',
        'mar_goal_start',
        'mar_goal_continue',
        'mar_restart',
        'mar_automation',
        'mar_schedule'
      ].includes(kind)
    )
  )
    return undefined;
  const { delivery, relation, sendId } = origin.payload;
  if (delivery !== undefined) return delivery === 'continue' ? origin.payload : undefined;
  if (item.id === userItemId) {
    // Older sends to ancestors required an active Run. Keep ambiguous openers visible.
    const legacyContinuation =
      sendId !== undefined &&
      (relation === 'child' ||
        relation === 'descendant' ||
        parts.some((part) => part.kind === 'mar_steer'));
    if (!legacyContinuation) return undefined;
  }
  return origin.payload;
}

export function isAgentCollaborationMessage(
  item: NodeConversationItem,
  userItemId: NodeConversationTurn['userItemId']
): boolean {
  return collaborationOrigin(item, userItemId) !== undefined;
}

function visible(item: NodeConversationItem): boolean {
  const payload = record(item.payload);
  if (item.kind === 'assistant_message')
    return typeof payload.text === 'string' && !!payload.text.trim();
  if (item.kind === 'reasoning')
    return (
      Array.isArray(payload.sections) &&
      payload.sections.some((part) => {
        const text = record(part).text;
        return typeof text === 'string' && !!text.trim();
      })
    );
  return true;
}

/** Runtime owns this exact prefix; native history already carries the unprefixed identity. */
function sourceIdentity(item: NodeConversationItem): string {
  if (item.sourceItemId !== undefined) return item.sourceItemId;
  const prefix = item.runId === null ? undefined : `${item.runId}:`;
  return prefix !== undefined && item.id.startsWith(prefix)
    ? item.id.slice(prefix.length)
    : item.id;
}

/** MAR Agent's staged notices keep their identity, but the cut belongs to the install event. */
export function installsBlockedCompaction(
  previous: NodeConversationItem,
  next: NodeConversationItem
): boolean {
  if (
    previous.kind !== 'context_compaction' ||
    next.kind !== 'context_compaction' ||
    next.status !== 'COMPLETED'
  )
    return false;
  const { phase, stage } = record(previous.payload);
  return (
    phase === 'STARTED' &&
    (stage === 'GENERATING' || stage === 'WAITING') &&
    record(next.payload).phase === 'COMPLETED'
  );
}

/** Project complete public input before transport segmentation, without clocks or stored groups. */
export function projectConversationWorkProcesses(turn: NodeConversationTurn): NodeConversationTurn {
  let knownBoundary = turn.runId !== null || turn.items.some((item) => item.id === turn.userItemId);
  let current: string | undefined;
  let beforeReply: string | undefined;
  let afterReply = false;
  const assigned = new Map<string, string>();
  const items = turn.items.map((item) => {
    if (item.kind === 'context_compaction') {
      const { trigger, mode, phase } = record(item.payload);
      // A Run can finalize an unfinished candidate. Only an installed automatic
      // Compact (or a completed legacy marker) cuts the work interval.
      if (
        trigger !== 'MANUAL' &&
        item.status === 'COMPLETED' &&
        (phase === 'COMPLETED' || (phase === undefined && typeof mode !== 'string'))
      ) {
        current = undefined;
        beforeReply = undefined;
        afterReply = false;
        knownBoundary = true;
        // New derived entries must not bridge this cut via an earlier parent.
        assigned.clear();
      }
      return withProcessGroup(item, undefined, false);
    }
    let group: string | undefined;
    let isStart = false;
    if (visible(item)) {
      const collaboration = collaborationOrigin(item, turn.userItemId);
      // Sent notices must remain visible even when the surrounding work is folded.
      const presentation =
        item.kind === 'tool_call' ? record(record(item.payload).toolPresentation) : undefined;
      const sentNotice =
        presentation?.kind === 'EXTENSION' && presentation.name === 'sent_notification';
      const independent =
        !collaboration &&
        (sentNotice ||
          boundaries.has(item.kind) ||
          (item.kind === 'error' && item.parentItemId === null));
      if (!collaboration) {
        // Collaboration may still join the previous work, but ordinary work must start fresh.
        if (item.kind === 'assistant_message') beforeReply ??= current;
        else beforeReply = undefined;
        if (afterReply) current = undefined;
        afterReply = item.kind === 'assistant_message';
      }
      if (independent) {
        current = undefined;
        knownBoundary = true;
      } else if (
        collaboration ||
        members.has(item.kind) ||
        ['warning', 'error', 'unknown'].includes(item.kind)
      ) {
        group = item.parentItemId === null ? undefined : assigned.get(item.parentItemId);
        if (group === undefined) {
          group = current ?? (collaboration ? beforeReply : undefined);
          if (group === undefined && knownBoundary && (collaboration || members.has(item.kind))) {
            // Runtime and native history assign different item IDs to the same admitted send.
            const source = collaboration?.sendId
              ? `send:${collaboration.sendId}`
              : sourceIdentity(item);
            group = `process:${createHash('sha256')
              .update(`${turn.sessionId}\0${source}`)
              .digest('hex')}`;
            current = group;
            isStart = true;
          }
        }
        if (group !== undefined) assigned.set(item.id, group);
      }
    }
    return withProcessGroup(item, group, isStart);
  });
  return items.every((item, index) => item === turn.items[index]) ? turn : { ...turn, items };
}

function withProcessGroup(
  item: NodeConversationItem,
  group: string | undefined,
  isStart: boolean
): NodeConversationItem {
  if (item.processGroup?.id === group && (item.processGroup?.isStart === true) === isStart)
    return item;
  const { processGroup: _previous, ...rest } = item;
  return group === undefined
    ? rest
    : { ...rest, processGroup: { id: group, ...(isStart ? { isStart: true as const } : {}) } };
}
