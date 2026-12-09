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

/** Classify cross-session follow-ups, not the input that started the Turn. */
export function isAgentCollaborationMessage(
  item: NodeConversationItem,
  userItemId: NodeConversationTurn['userItemId']
): boolean {
  if (item.kind !== 'user_message' || item.id === userItemId || item.permissionStop !== undefined)
    return false;
  const payload = record(item.payload);
  if (payload.source === 'SCHEDULED' || typeof payload.text !== 'string') return false;
  const parts = parseComposerTags(payload.text);
  const origin = parts.find((part) => part.kind === 'mar_session_origin');
  return Boolean(
    origin?.payload.sessionId &&
    origin.payload.sessionId !== item.sessionId &&
    !parts.some(({ kind }) =>
      [
        'mar_channel',
        'mar_goal_start',
        'mar_goal_continue',
        'mar_restart',
        'mar_schedule'
      ].includes(kind)
    )
  );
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

/** Project complete public input before transport segmentation, without clocks or stored groups. */
export function projectConversationWorkProcesses(turn: NodeConversationTurn): NodeConversationTurn {
  const positions = new Map(turn.items.map((item, index) => [item.id, index]));
  const anchored = new Map<string, NodeConversationItem[]>();
  const relocated = new Set<string>();
  for (const item of turn.items) {
    const payload = record(item.payload);
    if (
      item.kind !== 'context_compaction' ||
      payload.trigger === 'MANUAL' ||
      !['BACKGROUND', 'BLOCKING'].includes(String(payload.mode)) ||
      typeof payload.anchorItemId !== 'string' ||
      !positions.has(payload.anchorItemId) ||
      payload.anchorItemId === item.id ||
      turn.items[positions.get(payload.anchorItemId)!]?.kind === 'context_compaction'
    )
      continue;
    const list = anchored.get(payload.anchorItemId) ?? [];
    list.push(item);
    anchored.set(payload.anchorItemId, list);
    relocated.add(item.id);
  }
  const ordered = turn.items.flatMap((item) =>
    relocated.has(item.id) ? [] : [item, ...(anchored.get(item.id) ?? [])]
  );
  let knownBoundary = turn.runId !== null || turn.items.some((item) => item.id === turn.userItemId);
  let current: string | undefined;
  let beforeReply: string | undefined;
  let afterReply = false;
  const assigned = new Map<string, string>();
  const items = ordered.map((item) => {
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
      const collaboration = isAgentCollaborationMessage(item, turn.userItemId);
      const independent =
        !collaboration &&
        (boundaries.has(item.kind) || (item.kind === 'error' && item.parentItemId === null));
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
            group = `process:${createHash('sha256')
              .update(`${turn.sessionId}\0${sourceIdentity(item)}`)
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
