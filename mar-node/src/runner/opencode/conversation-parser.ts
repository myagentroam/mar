import type { NodeAgentSession } from '../../session/contracts.js';
import type { NodeConversationItem, NodeConversationTurn } from '../../runtime-model.js';
import { boundedConversationItemId, compactRunnerText } from '../normalization.js';
import { publicGoalHistoryText } from '../../service/goal-runtime.js';
import { normalizeOpenCodeTool } from './tool-normalizer.js';
import {
  RunnerUsageTracker,
  usageToken,
  usageTokenSum,
  type RunnerUsageFact
} from '../../service/runner-usage-tracker.js';

/** Owns native OpenCode request usage and purpose; shared consumers never inspect native events. */
export class OpenCodeUsageNormalizer {
  private readonly tracker: RunnerUsageTracker;
  private readonly messages = new Map<
    string,
    { model?: string; provider?: string; compact: boolean }
  >();
  constructor(identity: string, publish: (value: RunnerUsageFact) => void) {
    this.tracker = new RunnerUsageTracker(identity, publish);
  }
  observe(value: unknown, startedAt: number | undefined): void {
    if (startedAt === undefined) return;
    const event = record(value),
      properties = record(event?.properties),
      info = record(properties?.info);
    if (
      event?.type === 'message.updated' &&
      info?.role === 'assistant' &&
      typeof info.id === 'string' &&
      typeof record(info.time)?.created === 'number' &&
      Number(record(info.time)?.created) >= startedAt
    )
      this.messages.set(info.id, {
        compact: info.summary === true,
        ...(typeof info.modelID === 'string' ? { model: info.modelID } : {}),
        ...(typeof info.providerID === 'string' ? { provider: info.providerID } : {})
      });
    const part = record(properties?.part);
    if (
      event?.type !== 'message.part.updated' ||
      part?.type !== 'step-finish' ||
      typeof part.id !== 'string' ||
      typeof part.messageID !== 'string'
    )
      return;
    const model = this.messages.get(part.messageID);
    if (!model) return;
    const tokens = record(part.tokens),
      cache = record(tokens?.cache);
    const input = usageToken(tokens?.input),
      output = usageToken(tokens?.output),
      read = usageToken(cache?.read),
      write = usageToken(cache?.write),
      reasoning = usageToken(tokens?.reasoning);
    const inputTokens =
      input === undefined ? undefined : usageTokenSum(input, read ?? '0', write ?? '0');
    const outputTokens = output === undefined ? undefined : usageTokenSum(output, reasoning ?? '0');
    this.tracker.snapshot(
      part.id,
      {
        purpose: model.compact ? 'compact' : 'conversation',
        agentRole: 'root',
        ...(model.model ? { actualModel: model.model, modelConfigurationId: model.model } : {}),
        ...(model.provider ? { provider: model.provider } : {}),
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(read === undefined ? {} : { cacheReadTokens: read }),
        ...(write === undefined ? {} : { cacheWriteTokens: write }),
        ...(reasoning === undefined ? {} : { reasoningTokens: reasoning })
      },
      true,
      'partial'
    );
  }
  finish(state: 'succeeded' | 'failed' | 'cancelled'): void {
    this.tracker.finish(state);
  }
}

export function openCodeUserMessagePreview(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    const entry = record(message);
    const info = record(entry?.info);
    if (info?.role !== 'user' || typeof info.id !== 'string') continue;
    const parts = array(entry?.parts);
    if (parts.some((part) => record(part)?.type === 'compaction')) continue;
    const text = parts
      .flatMap((part) => {
        const value = record(part);
        return value?.type === 'text' &&
          value.synthetic !== true &&
          value.ignored !== true &&
          typeof value.text === 'string'
          ? [value.text]
          : [];
      })
      .join('\n');
    const preview = publicGoalHistoryText(text).trim().replace(/\s+/gu, ' ').slice(0, 160);
    if (preview) return preview;
  }
  return undefined;
}

export function openCodeConversationPage(
  session: NodeAgentSession,
  messages: readonly unknown[],
  input: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly olderHistoryTruncated?: boolean;
  },
  managedTurn: (nativeTurnId: string) => NodeConversationTurn | undefined
): {
  readonly turns: readonly NodeConversationTurn[];
  readonly nextCursor: string | null;
  readonly olderHistoryTruncated?: boolean;
} {
  const records = messages.flatMap<OpenCodeHistoryRecord>((value) => {
    const entry = record(value);
    const info = record(entry?.info);
    return info === undefined || typeof info.id !== 'string'
      ? []
      : [{ id: info.id, info, parts: array(entry?.parts) }];
  });
  const assistantsByParent = new Map<string, OpenCodeHistoryRecord[]>();
  const inputs: OpenCodeHistoryTurn[] = [];
  const memberships = new Map<string, { turn: OpenCodeHistoryTurn; compaction: boolean }>();
  let current: OpenCodeHistoryTurn | undefined;
  let automaticChain = false;
  let afterOverflowCompaction = false;
  for (const [index, entry] of records.entries()) {
    if (entry.info.role === 'assistant' && typeof entry.info.parentID === 'string') {
      const siblings = assistantsByParent.get(entry.info.parentID) ?? [];
      siblings.push(entry);
      assistantsByParent.set(entry.info.parentID, siblings);
    }
    if (entry.info.role !== 'user') continue;
    const managed = managedTurn(entry.id);
    const parts = entry.parts.map(record);
    const compaction = parts.some((part) => part?.type === 'compaction');
    const automatic =
      compaction && parts.every((part) => part?.type === 'compaction' && part.auto === true);
    // Overflow recovery can copy the original user parts without the synthetic
    // marker. A matching managed Turn is the proof that this is not new input.
    const replay: boolean =
      afterOverflowCompaction &&
      !compaction &&
      managed !== undefined &&
      current?.managed?.id === managed.id;
    const continuation =
      replay || (automaticChain && parts.length > 0 && parts.every(isCompactionContinuation));
    // Native maintenance and its marked follow-up are not new user Turns. Do
    // not attach them across an explicit execution boundary or a manual command.
    const sameExecution = managed === undefined || current?.managed?.id === managed.id;
    if (
      current === undefined ||
      !sameExecution ||
      !(continuation || (automatic && !current.compaction))
    ) {
      current = { user: entry, managed, compaction, timeline: [], lastIndex: index };
      inputs.push(current);
      automaticChain = automatic;
    } else if (automatic) automaticChain = true;
    afterOverflowCompaction = automatic && parts.some((part) => part?.overflow === true);
    memberships.set(entry.id, { turn: current, compaction });
  }
  for (const [index, entry] of records.entries()) {
    const userId = entry.info.role === 'user' ? entry.id : entry.info.parentID;
    if (
      typeof userId !== 'string' ||
      (entry.info.role !== 'assistant' && entry.info.role !== 'user' && entry.info.role !== 'idle')
    )
      continue;
    const membership = memberships.get(userId);
    if (membership === undefined) continue;
    if (entry.info.role === 'idle') {
      membership.turn.lastIndex = index;
      if (entry.info.error !== undefined) membership.turn.timeline.push(entry);
      continue;
    }
    membership.turn.lastIndex = index;
    if (
      entry.info.role === 'user'
        ? membership.compaction
        : !membership.compaction && !isOpenCodeCompactionSummary(entry.info)
    )
      membership.turn.timeline.push(entry);
  }
  const turns = inputs.flatMap(({ user, managed, timeline, lastIndex }, sequence) => {
    const turn = openCodeTurn(session, user, timeline, assistantsByParent, sequence, managed);
    if (turn === undefined) return [];
    const next = records[lastIndex + 1]?.id;
    return [
      {
        ...turn,
        rewind: {
          before: `before:${user.id}`,
          after: next === undefined ? `tip:${records[lastIndex]!.id}` : `before:${next}`
        }
      }
    ];
  });
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 500);
  const before = readPageBoundary(input.cursor, session.id);
  // The native window can slide between requests; an array offset no longer names the same Turn.
  const end =
    before === undefined ? turns.length : turns.findIndex((turn) => turn.rewind.before === before);
  if (end < 0)
    throw new Error(
      input.olderHistoryTruncated ? 'NATIVE_TRANSCRIPT_INCOMPLETE' : 'EVENT_CURSOR_INVALID'
    );
  const start = Math.max(0, end - limit);
  return {
    turns: turns.slice(start, end),
    nextCursor:
      start === 0
        ? null
        : Buffer.from(
            JSON.stringify({ sessionId: session.id, before: turns[start]!.rewind.before })
          ).toString('base64url'),
    // A successful empty projection still proves coverage within the official window.
    ...(input.olderHistoryTruncated ? { olderHistoryTruncated: true } : {})
  };
}

interface OpenCodeHistoryRecord {
  readonly id: string;
  readonly info: Record<string, unknown>;
  readonly parts: readonly unknown[];
}

interface OpenCodeHistoryTurn {
  readonly user: OpenCodeHistoryRecord;
  readonly managed: NodeConversationTurn | undefined;
  readonly compaction: boolean;
  readonly timeline: OpenCodeHistoryRecord[];
  lastIndex: number;
}

function isCompactionContinuation(part: Record<string, unknown> | undefined): boolean {
  return (
    part?.type === 'text' &&
    part.synthetic === true &&
    record(part.metadata)?.compaction_continue === true
  );
}

/** Native summary messages are private even when their parent Part is not in the window. */
export function isOpenCodeCompactionSummary(info: Record<string, unknown>): boolean {
  return info.role === 'assistant' && info.summary === true;
}

function openCodeTurn(
  session: NodeAgentSession,
  { id: nativeTurnId, info: user, parts: userParts }: OpenCodeHistoryRecord,
  timeline: readonly OpenCodeHistoryRecord[],
  assistantsByParent: ReadonlyMap<string, readonly OpenCodeHistoryRecord[]>,
  sequence: number,
  managed: NodeConversationTurn | undefined
): NodeConversationTurn | undefined {
  const startedAt = number(record(user.time)?.created);
  const items: NodeConversationItem[] = [];
  const userText = userParts
    .flatMap((part) => {
      const value = record(part);
      return value?.type === 'text' &&
        value.synthetic !== true &&
        value.ignored !== true &&
        typeof value.text === 'string'
        ? [value.text]
        : [];
    })
    .join('\n');
  const localUser = managed?.items.find((item) => item.kind === 'user_message');
  if (localUser !== undefined) items.push({ ...localUser, turnId: managed!.id });
  else if (publicGoalHistoryText(userText).length > 0)
    items.push(
      item(
        session,
        nativeTurnId,
        `user-${nativeTurnId}`,
        'user_message',
        'COMPLETED',
        {
          // A real user message in official history was already delivered, even without a local item.
          clientMessageId: null,
          text: compactRunnerText(publicGoalHistoryText(userText), 20_000),
          attachments: [],
          delivery: 'ACCEPTED'
        },
        startedAt,
        startedAt,
        sequence
      )
    );
  const assistants = timeline.flatMap((entry) =>
    entry.info.role === 'assistant' || entry.info.role === 'idle'
      ? [entry]
      : (assistantsByParent.get(entry.id) ?? [])
  );
  for (const assistant of timeline) {
    if (assistant.info.role === 'user') {
      const start = number(record(assistant.info.time)?.created);
      const end =
        Math.max(
          0,
          ...(assistantsByParent.get(assistant.id) ?? []).map(
            ({ info }) => number(record(info.time)?.completed) ?? 0
          )
        ) || null;
      for (const part of assistant.parts) {
        if (record(part)?.type !== 'compaction') continue;
        const projected = partItem(session, nativeTurnId, part, false, start, end, sequence);
        if (projected !== undefined) items.push(projected);
      }
      continue;
    }
    const completedAt = number(record(assistant.info.time)?.completed);
    for (const part of assistant.parts) {
      const projected = partItem(
        session,
        nativeTurnId,
        part,
        assistant.info.mode === 'plan',
        startedAt,
        completedAt,
        sequence
      );
      if (projected !== undefined)
        items.push({
          ...projected,
          ...(typeof assistant.info.id === 'string' && typeof record(part)?.id === 'string'
            ? { sourceItemId: openCodeSourceItemId(assistant.info.id, record(part)!.id as string) }
            : {})
        });
    }
  }
  if (items.length === 0) return undefined;
  const completedAt =
    Math.max(
      startedAt ?? 0,
      ...assistants.map(({ info }) => number(record(info.time)?.completed) ?? 0)
    ) || startedAt;
  const id = managed?.id ?? `${session.id}:official:${nativeTurnId}`;
  const runId = managed?.runId ?? null;
  const officialAssistantIds = new Set(
    assistants.flatMap(({ parts }) =>
      parts.flatMap((part) => {
        const value = record(part);
        return value?.type === 'text' && typeof value.id === 'string'
          ? [`${managed?.runId}:${boundedConversationItemId('opencode', value.id)}`]
          : [];
      })
    )
  );
  const pendingOfficialReply = managed?.items.some(
    (item) => item.kind === 'assistant_message' && !officialAssistantIds.has(item.id)
  );
  const projectedItems = pendingOfficialReply ? managed!.items : items;
  return {
    id,
    sessionId: session.id,
    runId,
    userItemId: items.find((value) => value.kind === 'user_message')?.id ?? null,
    status:
      assistants.some(({ info }) => info.error !== undefined) ||
      items.some((item) => item.kind === 'context_compaction' && item.status === 'FAILED')
        ? 'FAILED'
        : 'SUCCEEDED',
    model:
      (assistants.find(({ info }) => typeof info.modelID === 'string')?.info.modelID as
        string | undefined) ?? null,
    effort: managed?.effort ?? null,
    access: managed?.access ?? null,
    items: projectedItems.map((value) => ({ ...value, turnId: id, runId })),
    startedAt,
    completedAt
  };
}

export function openCodeCompactionTrigger(auto: unknown): 'MANUAL' | 'AUTOMATIC' | undefined {
  return typeof auto === 'boolean' ? (auto ? 'AUTOMATIC' : 'MANUAL') : undefined;
}

function partItem(
  session: NodeAgentSession,
  turnId: string,
  raw: unknown,
  planMode: boolean,
  startedAt: number | null,
  completedAt: number | null,
  sequence: number
): NodeConversationItem | undefined {
  const part = record(raw);
  if (typeof part?.id !== 'string' || typeof part.type !== 'string') return undefined;
  if (part.type === 'reasoning' && (typeof part.text !== 'string' || !part.text.trim()))
    return undefined;
  if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string')
    return item(
      session,
      turnId,
      part.id,
      part.type === 'text' ? (planMode ? 'plan' : 'assistant_message') : 'reasoning',
      completedAt === null ? 'IN_PROGRESS' : 'COMPLETED',
      part.type === 'text'
        ? planMode
          ? { explanation: compactRunnerText(part.text, 20_000), steps: [] }
          : { text: compactRunnerText(part.text, 20_000), format: 'markdown', model: null }
        : {
            representation: 'unspecified',
            sections: [{ index: 0, text: compactRunnerText(part.text, 10_000) }]
          },
      startedAt,
      completedAt,
      sequence
    );
  if (part.type === 'tool' && typeof part.tool === 'string') {
    const state = record(part.state);
    if (part.tool === 'question' && typeof part.callID === 'string') {
      const questions = openCodeQuestions(record(state?.input)?.questions);
      if (questions.length > 0)
        return item(
          session,
          turnId,
          part.id,
          'user_input_request',
          'COMPLETED',
          { requestId: `native:${part.callID}`, questions },
          startedAt,
          completedAt,
          sequence
        );
    }
    const status =
      state?.status === 'completed'
        ? 'COMPLETED'
        : state?.status === 'error'
          ? 'FAILED'
          : 'IN_PROGRESS';
    const normalized = normalizeOpenCodeTool(part.tool, state);
    return item(
      session,
      turnId,
      part.id,
      normalized.kind,
      status,
      normalized.payload,
      startedAt,
      completedAt,
      sequence
    );
  }
  if (part.type === 'compaction') {
    const trigger = openCodeCompactionTrigger(part.auto);
    return item(
      session,
      turnId,
      part.id,
      'context_compaction',
      part.failed === true ? 'FAILED' : completedAt === null ? 'IN_PROGRESS' : 'COMPLETED',
      {
        phase: completedAt === null && part.failed !== true ? 'STARTED' : 'COMPLETED',
        summary: null,
        ...(trigger === undefined ? {} : { trigger })
      },
      startedAt,
      completedAt,
      sequence
    );
  }
  if (part.type === 'patch')
    return item(
      session,
      turnId,
      part.id,
      'tool_call',
      'COMPLETED',
      openCodePatchToolPayload(),
      startedAt,
      completedAt,
      sequence
    );
  if (part.type === 'step-start' || part.type === 'step-finish') return undefined;
  if (part.type === 'text' || part.type === 'reasoning') return undefined;
  return item(
    session,
    turnId,
    part.id,
    'unknown',
    completedAt === null ? 'IN_PROGRESS' : 'COMPLETED',
    {
      sourceEventType: `opencode:${part.type}`,
      label: `OpenCode ${compactRunnerText(part.type, 128)}`
    },
    startedAt,
    completedAt,
    sequence
  );
}

export function openCodeQuestions(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return [];
  return value.flatMap((value, index) => {
    const question = record(value);
    if (typeof question?.question !== 'string') return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((value) => {
      const option = record(value);
      const label = typeof option?.label === 'string' ? compactRunnerText(option.label, 500) : '';
      return label.length === 0
        ? []
        : [
            {
              value: label,
              label,
              description:
                typeof option?.description === 'string'
                  ? compactRunnerText(option.description, 1_000)
                  : null
            }
          ];
    });
    const multiSelect = question.multiple === true;
    return [
      {
        id: `question-${index + 1}`,
        prompt: compactRunnerText(question.question, 5_000),
        input: options.length === 0 ? 'SHORT_TEXT' : multiSelect ? 'MULTI_SELECT' : 'SINGLE_SELECT',
        options,
        allowOther: true,
        multiSelect
      }
    ];
  });
}

export function openCodePatchToolPayload() {
  return {
    namespace: 'opencode',
    toolName: 'patch',
    title: 'patch',
    inputSummary: null,
    outputSummary: 'OpenCode applied the patch',
    outputSummaryCode: 'OPENCODE_PATCH_APPLIED',
    progressLabel: null,
    errorCode: null,
    truncated: false
  };
}

export function openCodeSourceItemId(messageId: string, partId: string): string {
  return JSON.stringify(['opencode', messageId, partId]);
}

function item(
  session: NodeAgentSession,
  turnId: string,
  nativeId: string,
  kind: string,
  status: string,
  payload: unknown,
  startedAt: number | null,
  completedAt: number | null,
  sequence: number
): NodeConversationItem {
  return {
    id: boundedConversationItemId(`${session.id}:official:${turnId}`, nativeId),
    sessionId: session.id,
    turnId: `${session.id}:official:${turnId}`,
    runId: null,
    parentItemId: null,
    sourceSequence: sequence + 1,
    revision: 1,
    kind,
    status,
    payload,
    startedAt,
    completedAt
  };
}

function readPageBoundary(cursor: string | undefined, sessionId: string): string | undefined {
  if (cursor === undefined) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new Error('EVENT_CURSOR_INVALID');
  }
  if (parsed?.sessionId !== sessionId || typeof parsed.before !== 'string')
    throw new Error('EVENT_CURSOR_INVALID');
  return parsed.before;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
