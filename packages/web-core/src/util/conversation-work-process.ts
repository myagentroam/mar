import { workspacePathWithinRoot } from './file-preview.js';
import { sliced } from '../../../../shared/run-sliced.js';
import type { FileDelivery } from '@myagentroam/protocol';
import type { AgentRun, ConversationItem, ConversationTurn } from '../model/workbench.js';
import { translate } from '../service/locale-preference-service.js';
import { toolPresentation } from './tool-presentation.js';
import {
  CONVERSATION_INITIAL_RENDER_CHARACTERS,
  conversationPayload
} from './conversation-history.js';
import { isTerminalRunStatus } from './run-state.js';
import { isCompletedContextCompaction, showsContextCompaction } from './conversation-compaction.js';
import { selectReasoningPreview, type ReasoningPreview } from './conversation-reasoning.js';
import {
  aggregateConversationDisplayItems,
  conversationFileChangeEntries,
  conversationDisplayItem,
  conversationProcessItemFacts,
  isSubagentToolCall,
  type ConversationDisplayItem
} from './conversation-presentation.js';
import {
  whiteboardOperation,
  whiteboardOperationTitle
} from './whiteboard-operation-presentation.js';

export interface ConversationProcessBlock {
  readonly id: string;
  readonly entries: {
    readonly turn: ConversationTurn;
    readonly displayItem: ConversationDisplayItem;
  }[];
  readonly groupId?: string;
  runId?: string | null;
  partial: boolean;
  sealed: boolean;
  active: boolean;
  startedAt?: number;
  durationMs?: number;
  latestWork?: ConversationItem;
  status?:
    'running' | 'executing' | 'stopping' | 'completed' | 'stopped' | 'incomplete' | 'history';
  preview?: ReasoningPreview;
  /** Undefined selects reasoning; null reserves the line for an intentionally absent action. */
  activity?: string | null;
  readonly footerTurnId?: string;
  readonly forkMarker?: true;
}

/** No reasoning fallback while this process uses action descriptions. */
export function visibleProcessPreview(block: ConversationProcessBlock, synchronized: boolean) {
  if (!block.active || !synchronized) return;
  return block.activity === undefined ? block.preview?.text : (block.activity ?? undefined);
}

/** Consume authoritative membership; never infer a group from text, time, or Item type. */
export function conversationWorkProcessBlocks(
  turns: readonly ConversationTurn[],
  runs: readonly Pick<AgentRun, 'id' | 'status'>[] = [],
  footerTurnIds: ReadonlySet<string> = new Set(),
  workspaceRoot?: string
): ConversationProcessBlock[] {
  return conversationWorkProcessProjection(turns, turns, runs, footerTurnIds, workspaceRoot).blocks;
}

/** Materialize the mounted window while retaining facts from the received history. */
export function conversationWorkProcessVisibleBlocks(
  renderedTurns: readonly ConversationTurn[],
  readMetadata: () => readonly ConversationProcessBlock[],
  footerTurnIds: ReadonlySet<string> = new Set(),
  runs: readonly Pick<AgentRun, 'id' | 'status'>[] = [],
  workspaceRoot?: string
): ConversationProcessBlock[] {
  const blocks = conversationWorkProcessBlocks(renderedTurns, runs, footerTurnIds, workspaceRoot);
  // The mounted suffix contains every later boundary. Only a missing group start
  // can put its activity, preview or duration outside this suffix.
  if (!blocks.some((block) => block.partial)) return blocks;
  const metadata = new Map(readMetadata().map((block) => [block.id, block]));
  return blocks.map((block) => {
    const complete = block.groupId === undefined ? undefined : metadata.get(block.id);
    return complete === undefined ? block : { ...complete, entries: block.entries };
  });
}

/** Add a temporary result after the latest ended reply without moving process records. */
export function conversationFileChangeResultBlocks(
  turns: readonly ConversationTurn[],
  blocks: ConversationProcessBlock[],
  runs: readonly Pick<AgentRun, 'id' | 'status'>[] = []
): ConversationProcessBlock[] {
  const latest = turns.at(-1);
  if (
    !latest ||
    !isTerminalRunStatus(latest.status) ||
    runs.some((run) => !isTerminalRunStatus(run.status))
  )
    return blocks;
  const reply = latest.items.findLast(
    (item) => item.kind === 'assistant_message' && item.status === 'COMPLETED'
  );
  if (!reply) return blocks;
  const target = blocks.find(
    (block) =>
      block.groupId === undefined &&
      block.entries.some(
        ({ turn, displayItem }) =>
          turn.sessionId === latest.sessionId &&
          displayItem.type === 'item' &&
          displayItem.item === reply
      )
  );
  if (!target) return blocks;
  const items = turns
    .filter(
      (turn) =>
        turn.sessionId === latest.sessionId &&
        (turn.turnId ?? turn.id) === (latest.turnId ?? latest.id)
    )
    .flatMap((turn) => turn.items.filter((item) => item.kind === 'file_change'));
  if (!conversationFileChangeEntries(items).length) return blocks;
  const result: ConversationProcessBlock['entries'][number] = {
    turn: latest,
    displayItem: {
      type: 'file_change_group',
      id: JSON.stringify(['file-change-result', latest.sessionId, latest.turnId ?? latest.id]),
      items
    }
  };
  return blocks.map((block) =>
    block === target ? { ...block, entries: [...block.entries, result] } : block
  );
}

/** Keep process facts for the received window while materializing only mounted entries. */
export function conversationWorkProcessProjection(
  turns: readonly ConversationTurn[],
  renderedTurns: readonly ConversationTurn[],
  runs: readonly Pick<AgentRun, 'id' | 'status'>[] = [],
  footerTurnIds: ReadonlySet<string> = new Set(),
  workspaceRoot?: string
): { blocks: ConversationProcessBlock[]; metadataBlocks: ConversationProcessBlock[] } {
  const steps = projectHistory(turns, renderedTurns, runs, footerTurnIds, workspaceRoot);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Prepare the virtual history off the first paint. Never publish an incomplete group. */
export function prepareConversationBlocks(
  turns: readonly ConversationTurn[],
  runs: readonly Pick<AgentRun, 'id' | 'status'>[] | undefined,
  footers: ReadonlySet<string>,
  signal: AbortSignal,
  workspaceRoot?: string
) {
  return sliced(
    async (ctx) => {
      const steps = projectHistory(turns, turns, runs ?? [], footers, workspaceRoot);
      let step = steps.next();
      while (!step.done) {
        if (ctx.shouldYield()) await ctx.yield();
        step = steps.next();
      }
      return step.value.blocks;
    },
    { signal }
  );
}
// The file relay accepts a numeric revision pair. Distinguish events sharing a
// timestamp (or missing one) without sending raw conversation IDs in resource URLs.
function deliveryRevision(turn: ConversationTurn, item: ConversationItem): string {
  const id = JSON.stringify([turn.sessionId, turn.id, item.id]);
  let token = 0;
  for (let i = 0; i < id.length; i++) token = (Math.imul(token, 31) + id.charCodeAt(i)) >>> 0;
  return `${item.completedAt ?? item.startedAt ?? turn.completedAt ?? turn.startedAt ?? 0}-${token}`;
}
function* projectHistory(
  turns: readonly ConversationTurn[],
  renderedTurns: readonly ConversationTurn[],
  runs: readonly Pick<AgentRun, 'id' | 'status'>[],
  footerTurnIds: ReadonlySet<string>,
  workspaceRoot?: string
) {
  let work = 0;
  const blocks: ConversationProcessBlock[] = [];
  const groups = new Map<string, ConversationProcessBlock>();
  const visibleGroups = new Map<string, ConversationProcessBlock>();
  const open = new Map<string, ConversationProcessBlock>();
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const activeMembers = new Set<string>();
  const complete = turns === renderedTurns;
  const visibleItems = complete ? undefined : new Set(renderedTurns.flatMap((turn) => turn.items));
  const visibleTurns = complete
    ? undefined
    : new Set(renderedTurns.map((turn) => JSON.stringify([turn.sessionId, turn.id])));
  const facts = new Map<
    string,
    {
      first?: ConversationItem;
      last?: ConversationItem;
      turn: ConversationTurn;
      executing: boolean;
    }
  >();
  // Segments share a delivery area. Keep only the latest reference for each app or file in the view.
  const files = new Map<string, FileDelivery>();
  // Delivery cards reference live paths. Share the final revision across cards in this
  // projection, before grouping or synthetic change summaries can reorder file events.
  const revisionsBySession = new Map<string, Map<string, string>>();
  const windowsRoot = workspaceRoot && /^[a-z]:[\\/]/iu.test(workspaceRoot);
  const pathKey = (path: string) => {
    if (!workspaceRoot) return path;
    const normalized = (windowsRoot ? path.replaceAll('\\', '/') : path).replace(/^(\.\/)+/u, '');
    if (workspaceRoot === '/') return normalized.replace(/^\//u, '');
    const relative = workspacePathWithinRoot(normalized, workspaceRoot);
    return windowsRoot ? relative.toLowerCase() : relative;
  };
  let lastFile:
    | { turn: ConversationTurn; displayItem: Extract<ConversationDisplayItem, { type: 'item' }> }
    | undefined;
  const deliveries = new Map<string, ConversationProcessBlock['entries'][number]>();
  for (const [index, turn] of turns.entries()) {
    let forkMarkerId: string | undefined;
    for (const item of turn.items) {
      if (++work % 16 === 0) yield;
      const compaction = item.kind === 'context_compaction';
      if (compaction && !showsContextCompaction(conversationPayload(item.payload), item.status))
        continue;
      const mounted = visibleItems?.has(item) ?? true;
      if (item.kind === 'fork_boundary') {
        // The boundary follows the entire inherited turn, including its duration.
        if (mounted) forkMarkerId = turn.sessionId + ':' + item.id;
        continue;
      }
      const itemFacts = conversationProcessItemFacts(item, mounted);
      if (!itemFacts.visible) continue;
      const displayItem = mounted
        ? (itemFacts.reasoning ?? conversationDisplayItem(item))
        : undefined;
      if (displayItem?.type === 'item' && displayItem.miniApp) {
        const key = displayItem.miniApp.appId;
        deliveries.delete(key);
        deliveries.set(key, { turn, displayItem });
        continue;
      }
      if (displayItem?.type === 'item' && displayItem.files) {
        for (const file of displayItem.files) {
          files.delete(file.path);
          files.set(file.path, file);
        }
        lastFile = { turn, displayItem };
        continue;
      }
      if (item.kind === 'file_change' && item.status === 'COMPLETED') {
        const revisions = revisionsBySession.get(turn.sessionId);
        if (revisions) {
          const revision = deliveryRevision(turn, item);
          for (const change of conversationFileChangeEntries([item])) {
            const key = pathKey(change.path);
            if (revisions.has(key)) revisions.set(key, revision);
          }
        }
      }
      if (!compaction && item.processGroup !== undefined) {
        const key = `${turn.sessionId}:${item.processGroup.id}`;
        let group = groups.get(key);
        if (group === undefined) {
          const previous = open.get(turn.sessionId);
          if (previous !== undefined) previous.sealed = true;
          group = {
            id: key,
            groupId: item.processGroup.id,
            runId: turn.runId,
            entries: [],
            partial: true,
            sealed: false,
            active: false,
            status: 'history'
          };
          groups.set(key, group);
          open.set(turn.sessionId, group);
          facts.set(key, { turn, executing: false });
        }
        const state = facts.get(key)!;
        state.first ??= item;
        if (item.kind !== 'user_message' || state.last === undefined) state.last = item;
        state.turn = turn;
        state.executing ||= itemFacts.executing;
        if (turn.runId != null) group.runId = turn.runId;
        if (item.processGroup.isStart) group.partial = false;
        const pending = item.status === 'PENDING' || item.status === 'IN_PROGRESS';
        if (pending) activeMembers.add(key);
        // Source order, not completion order, determines the latest step in the open process.
        if (item.kind === 'reasoning' && conversationPayload(item.payload)?.activityMode === true)
          group.activity ??= null;
        const commandRun =
          item.kind === 'command_execution' && group.runId && runsById.get(group.runId);
        if (commandRun && !isTerminalRunStatus(commandRun.status)) {
          const activity = conversationPayload(item.payload)?.activity;
          if (typeof activity === 'string' || activity === null) group.activity = activity;
        }
        if (itemFacts.preview !== undefined) {
          const preview = selectReasoningPreview(group.preview, itemFacts.preview);
          if (preview) group.preview = preview;
        }
        if (
          [
            'reasoning',
            'command_execution',
            'tool_call',
            'file_change',
            'assistant_message',
            'subagent'
          ].includes(item.kind)
        )
          group.latestWork = item;
        if (displayItem) {
          let visible = visibleGroups.get(key);
          if (!visible) {
            visible = { ...group, entries: [] };
            visibleGroups.set(key, visible);
            blocks.push(visible);
          }
          visible.entries.push({ turn, displayItem });
        }
      } else {
        const payload = conversationPayload(item.payload);
        const boundary =
          // Seal immediately on installation, even if no post-Compact work has arrived yet.
          (payload?.trigger !== 'MANUAL' && isCompletedContextCompaction(item)) ||
          [
            'user_message',
            'approval_request',
            'user_input_request',
            'plan',
            'error',
            'turn_summary'
          ].includes(item.kind) ||
          (item.kind === 'assistant_message' &&
            typeof payload?.text === 'string' &&
            !!payload.text.trim());
        if (boundary) {
          const previous = open.get(turn.sessionId);
          if (previous !== undefined) previous.sealed = true;
          open.delete(turn.sessionId);
        }
        if (displayItem)
          blocks.push({
            id: `${turn.sessionId}:${item.id}`,
            entries: [{ turn, displayItem }],
            partial: false,
            sealed: true,
            active: false
          });
      }
    }
    const next = turns[index + 1];
    if (
      (deliveries.size || lastFile) &&
      (next?.sessionId !== turn.sessionId || (next.turnId ?? next.id) !== (turn.turnId ?? turn.id))
    ) {
      const status = turn.ownerTurnStatus ?? turn.status;
      if (isTerminalRunStatus(status)) {
        const entries = [...deliveries.values()];
        if (status === 'SUCCEEDED' && lastFile) {
          const deliveryRevisions =
            revisionsBySession.get(turn.sessionId) ?? new Map<string, string>();
          revisionsBySession.set(turn.sessionId, deliveryRevisions);
          const revision = deliveryRevision(lastFile.turn, lastFile.displayItem.item);
          for (const path of files.keys()) deliveryRevisions.set(pathKey(path), revision);
          entries.push({
            turn: lastFile.turn,
            displayItem: {
              ...lastFile.displayItem,
              files: [...files.values()],
              deliveryRevision: (path: string) => deliveryRevisions.get(pathKey(path))
            }
          });
        }
        for (const entry of entries) {
          blocks.push({
            id: `${turn.sessionId}:${entry.displayItem.id}`,
            entries: [entry],
            partial: false,
            sealed: true,
            active: false
          });
        }
      }
      deliveries.clear();
      files.clear();
      lastFile = undefined;
    }
    if (
      footerTurnIds.has(turn.id) &&
      (!visibleTurns || visibleTurns.has(JSON.stringify([turn.sessionId, turn.id])))
    )
      blocks.push({
        id: `duration:${turn.id}`,
        footerTurnId: turn.id,
        entries: [],
        partial: false,
        sealed: true,
        active: false
      });
    if (forkMarkerId !== undefined)
      blocks.push({
        id: forkMarkerId,
        forkMarker: true,
        entries: [],
        partial: false,
        sealed: true,
        active: false
      });
  }
  const lastGroupByRun = new Map<string, ConversationProcessBlock>();
  for (const group of groups.values())
    if (group.runId != null) lastGroupByRun.set(group.runId, group);
  for (const group of groups.values()) {
    if (++work % 16 === 0) yield;
    const state = facts.get(group.id)!;
    const run = group.runId == null ? undefined : runsById.get(group.runId);
    group.active =
      run !== undefined &&
      !isTerminalRunStatus(run.status) &&
      (!group.sealed || activeMembers.has(group.id));
    const historicalStatus = state.turn.status;
    const endedEarlier =
      group.sealed &&
      !activeMembers.has(group.id) &&
      run !== undefined &&
      (!isTerminalRunStatus(run.status) || lastGroupByRun.get(run.id) !== group);
    group.status = group.active
      ? run?.status === 'CANCELLING'
        ? 'stopping'
        : state.executing
          ? 'executing'
          : 'running'
      : run === undefined
        ? historicalStatus === 'SUCCEEDED'
          ? 'completed'
          : historicalStatus === 'CANCELLED'
            ? 'stopped'
            : historicalStatus !== undefined && isTerminalRunStatus(historicalStatus)
              ? 'incomplete'
              : 'history'
        : endedEarlier || run.status === 'SUCCEEDED'
          ? 'completed'
          : run.status === 'CANCELLED'
            ? 'stopped'
            : isTerminalRunStatus(run.status)
              ? 'incomplete'
              : 'history';
    const start = state.first?.startedAt ?? state.first?.completedAt;
    const end = state.last?.completedAt ?? state.last?.startedAt;
    if (!group.partial && typeof start === 'number' && Number.isFinite(start) && start >= 0)
      group.startedAt = start;
    if (
      group.startedAt !== undefined &&
      typeof end === 'number' &&
      Number.isFinite(end) &&
      end >= group.startedAt
    )
      group.durationMs = end - group.startedAt;
    const visible = visibleGroups.get(group.id);
    if (visible) {
      const entries = visible.entries;
      const turnsByItem = new Map(entries.map(({ turn, displayItem }) => [displayItem.id, turn]));
      const aggregated = aggregateConversationDisplayItems(
        entries.map(({ displayItem }) => displayItem)
      );
      Object.assign(visible, group, {
        entries: aggregated.map((displayItem) => ({
          turn: turnsByItem.get(displayItem.id)!,
          displayItem
        }))
      });
    }
  }
  return { blocks, metadataBlocks: [...groups.values()] };
}

/** Advance history by visible work, including newly mounted process headings and summaries. */
export function nextConversationRenderItemCount(
  turns: readonly ConversationTurn[],
  renderedCount: number,
  blocks: readonly ConversationProcessBlock[],
  processOpen: (id: string) => boolean | undefined,
  budget: number,
  characterBudget = CONVERSATION_INITIAL_RENDER_CHARACTERS
): number {
  const groups = new Map(blocks.filter((block) => block.groupId).map((block) => [block.id, block]));
  const introduced = new Set<string>();
  let scanned = 0;
  let added = 0;
  let work = 0;
  let characters = 0;
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex--) {
    const turn = turns[turnIndex]!;
    for (let itemIndex = turn.items.length - 1; itemIndex >= 0; itemIndex--) {
      if (scanned++ < renderedCount) continue;
      const item = turn.items[itemIndex]!;
      const group = item.processGroup
        ? groups.get(`${turn.sessionId}:${item.processGroup.id}`)
        : undefined;
      let cost = 1;
      let contentVisible = true;
      if (group) {
        const open = processOpen(group.id);
        contentVisible = (open ?? group.active) || group.preview?.id === item.id;
        cost = (open ?? group.active) ? 1 : 0;
        // Previews remain outside the collapsed body, including during history backfill.
        if (group.preview?.id === item.id) cost = 1;
        if (open === undefined && !introduced.has(group.id)) cost++;
      }
      if (work + cost > budget) return renderedCount + added;
      const itemCharacters = contentVisible ? JSON.stringify(item.payload ?? null).length : 0;
      if (added > 0 && characters + itemCharacters > characterBudget) return renderedCount + added;
      work += cost;
      characters += itemCharacters;
      added++;
      if (group) introduced.add(group.id);
    }
  }
  return renderedCount + added;
}

/** Estimate displayed active time; otherwise use the recorded interval. */
export function conversationProcessDuration(
  block: ConversationProcessBlock,
  now: number | undefined,
  showActiveProgress: boolean
): number | undefined {
  if (
    !block.active ||
    !showActiveProgress ||
    block.startedAt === undefined ||
    now === undefined ||
    !Number.isFinite(now) ||
    now < block.startedAt
  )
    return block.durationMs;
  return now - block.startedAt;
}

/** Describe the last work record, not whether an individual call is still pending. */
export function conversationProcessLabel(
  block: ConversationProcessBlock,
  synchronized: boolean,
  retainKnownActivity = false
): string {
  if (block.active && !synchronized && !retainKnownActivity)
    return translate('conversationProcess.syncing');
  if (!block.active || block.status === 'stopping')
    return translate(`conversationProcess.${block.status ?? 'history'}`);
  const item = block.latestWork;
  const payload = conversationPayload(item?.payload);
  let activity = 'processing';
  let name: unknown;
  switch (item?.kind) {
    case 'reasoning':
      activity = 'thinking';
      break;
    case 'command_execution':
      activity = 'command';
      break;
    case 'file_change':
      activity = 'file';
      break;
    case 'context_compaction':
      activity = 'compact';
      break;
    case 'assistant_message':
      activity = 'reply';
      break;
    case 'subagent':
      activity = 'subagent';
      break;
    case 'tool_call': {
      const board = whiteboardOperation(payload);
      if (board) return whiteboardOperationTitle(board);
      const presentation = toolPresentation(item.payload);
      if (presentation) {
        activity = {
          READ: 'read',
          WEB_SEARCH: 'search',
          WEB_FETCH: 'fetch',
          SKILL: 'skill',
          SLEEP: 'sleep'
        }[presentation.kind];
        if (presentation.kind === 'SKILL') name = presentation.name;
      } else if (payload?.toolCategory === 'IMAGE_GENERATION') activity = 'image';
      else if (isSubagentToolCall(payload)) activity = 'subagent';
      else {
        activity = 'tool';
        name = payload?.toolName;
      }
      break;
    }
  }
  const label = translate(`conversationProcess.activity.${activity}`);
  return typeof name === 'string' && name.trim()
    ? translate('conversationProcess.namedActivity', { activity: label, name })
    : label;
}
