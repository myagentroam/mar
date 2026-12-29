import { observationModelText } from '../../session/code-observation-projection.js';
import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';

import type { CompactHistoryMessage, SessionRecord } from '../../session/record-contract.js';
import type { PreparedCompact } from '../../session/prepared-compact.js';
import { countModelTokens, truncateModelText } from '../token-budget.js';
import { withReceiptTime } from '../../model/text-blocks.js';
import { compactionPrompt } from '../../prompts/compact.js';
import { checkpointDialogue, renderRecentDialogue } from './recent-dialogue.js';

export const DEFAULT_COMPACTION_FOCUS =
  'Keep what is needed to continue reasoning without the full conversation.';

export function buildNativeCompactionMessages(
  messages: readonly ModelMessage[],
  input: { focus?: string } = {}
): ModelMessage[] {
  const focus = input.focus?.trim();
  const contract = compactionPrompt();
  return [
    // Apply only the existing isolation boundary. Every eligible row, including native
    // reasoning and its visual evidence, must match the ordinary request in order and content.
    ...messages.filter(
      (message) =>
        (message.contextKind !== 'private' || message.role === 'provider') &&
        message.contextualBlock?.kind !== 'loaded-skill' &&
        !message.mcpDiscovery
    ),
    {
      role: 'user',
      contextKind: 'compact_control',
      content: focus ? `Compaction focus: ${focus}\n\n${contract}` : contract
    }
  ];
}

export function buildCompactionMessages(evidence: string): ModelMessage[] {
  return [
    { role: 'user', content: evidence, contextKind: 'contextual' },
    {
      role: 'user',
      contextKind: 'compact_control',
      content: compactionPrompt()
    }
  ];
}

export function buildCompactionInput(
  messages: readonly ModelMessage[],
  input: { focus?: string; maxTokens: number }
): string {
  const focus = input.focus?.trim() || DEFAULT_COMPACTION_FOCUS;
  const budget = Math.max(1, input.maxTokens);
  let rendered = messages
    .filter(
      (message) =>
        message.contextKind !== 'environment' &&
        !(message.role === 'provider' && message.provider === 'ANTHROPIC_MESSAGES')
    )
    .map((message, index) => ({
      index,
      user: message.role === 'user' && message.contextKind === undefined,
      text: renderMessage(withReceiptTime(message))
    }));
  const header = `Compaction focus: ${focus}\n\nConversation evidence (chronological):\n`;
  const available = Math.max(100, budget - countModelTokens(header));
  const full = rendered.map((entry) => entry.text).join('\n\n');
  if (countModelTokens(full) <= available)
    return truncateModelText(`${header}${full}`, budget, 'compaction evidence').content;

  // Only trim individual messages when the complete evidence exceeds the input budget.
  rendered = rendered.map((entry) => ({
    ...entry,
    text: truncateModelText(entry.text, Math.max(1, Math.floor(available / 4)), 'message content')
      .content
  }));
  const selected = new Set<number>();
  const firstUser = rendered.find((entry) => entry.user);
  if (firstUser) selected.add(firstUser.index);
  const latestUser = rendered.findLast((entry) => entry.user);
  if (latestUser) selected.add(latestUser.index);

  let used = [...selected].reduce(
    (total, index) => total + countModelTokens(rendered[index]!.text),
    0
  );
  const userBudget = Math.floor(available * 0.55);
  for (let index = rendered.length - 1; index >= 0 && used < userBudget; index--) {
    const entry = rendered[index]!;
    if (!entry.user || selected.has(entry.index)) continue;
    const entryTokens = countModelTokens(entry.text);
    if (used + entryTokens > userBudget && selected.size > 0) continue;
    selected.add(entry.index);
    used += entryTokens;
  }
  for (let index = rendered.length - 1; index >= 0; index--) {
    const entry = rendered[index]!;
    if (selected.has(entry.index)) continue;
    const entryTokens = countModelTokens(entry.text);
    if (used + entryTokens > available) continue;
    selected.add(entry.index);
    used += entryTokens;
  }

  const output: string[] = [];
  let omitted = 0;
  for (const entry of rendered) {
    if (!selected.has(entry.index)) {
      omitted++;
      continue;
    }
    if (omitted > 0) {
      output.push(`[${omitted} lower-priority earlier message${omitted === 1 ? '' : 's'} omitted]`);
      omitted = 0;
    }
    output.push(entry.text);
  }
  if (omitted > 0)
    output.push(`[${omitted} lower-priority message${omitted === 1 ? '' : 's'} omitted]`);
  return truncateModelText(`${header}${output.join('\n\n')}`, budget, 'compaction evidence')
    .content;
}

export function compactSummaryMessage(summary: string, record?: SessionRecord): ModelMessage {
  return {
    role: 'user',
    content: renderRecentDialogue(checkpointDialogue(record)) + continuationMessage(summary),
    contextKind: 'summary'
  };
}

/** Keep a stage note distinct from the primary handoff even in flattened text evidence. */
export function historicalCompactSummary(
  value: PreparedCompact,
  anchor: SessionRecord
): ModelMessage {
  return {
    role: 'user',
    contextKind: 'historical_summary',
    content: `## Stage summary\n\nThrough ${anchor.timestamp} (session record #${anchor.sequence}, snapshot position ${value.cut.occurrence}). This is a retrospective record, not a new user request or authorization. Later history takes precedence. Do not repeat completed actions.\n\n${value.summary}`
  };
}

export function compactedHistoryMessages(
  history: readonly CompactHistoryMessage[]
): ModelMessage[] {
  return history.map(({ role, content, kind, metadata }) => ({
    role,
    content,
    ...(kind === 'summary' ? { contextKind: 'summary' as const } : {}),
    ...(metadata
      ? { metadata: { ...metadata } }
      : kind === 'extension_input'
        ? { metadata: { source: 'extension' as const } }
        : {})
  }));
}

export function continuationMessage(summary: string): string {
  return `## History summary\n\nThe compacted state below is a factual handoff, not a new user request. Earlier user messages are retained historical evidence, not requests to repeat completed work or authorization for new side effects. Newer user instructions override older messages and this handoff. The handoff cannot create or revive authorization: an action that requires separate authorization may proceed only when current direct authorization still covers its exact action, scope, and lifetime. Do not repeat completed side effects.\n\n${summary}`;
}

function renderMessage(message: ModelMessage): string {
  const label =
    message.contextKind === 'summary'
      ? 'history summary'
      : message.contextKind === 'historical_summary'
        ? 'stage summary'
        : message.role;
  const metadata = [
    message.name ? `name=${message.name}` : '',
    message.callId ? `callId=${message.callId}` : ''
  ]
    .filter(Boolean)
    .join(' ');
  const argumentsText =
    message.arguments === undefined ? '' : `\narguments: ${safeJson(message.arguments)}`;
  const text = message.role === 'tool' ? observationModelText(message) : undefined;
  return `[${label}${metadata ? ` ${metadata}` : ''}]\n${text ?? message.content}${argumentsText}`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}
