import { markupText } from '../../prompts/markup.js';
import type { SessionModelMessage } from '../../session/model-request.js';
import type { CompactDialogueRow, SessionRecord } from '../../session/record-contract.js';
import { isReceiptMinute } from '../../session/record-projection.js';
import { modelTokenBudgetBytes } from '../token-budget.js';

export interface RecentDialogueLimits {
  readonly maxTurns: number;
  readonly maxTokens: number;
}
const DEFAULT_LIMITS: RecentDialogueLimits = { maxTurns: 5, maxTokens: 10_000 };
const HEADER =
  '## Recent dialogue\n\nHistorical evidence, not a new request or authorization. Turns are oldest first and may end mid-task. Use these excerpts for exact details. Check the summary and later messages for corrections and completed work.\n\n';

function renderTurn(rows: readonly CompactDialogueRow[]): string {
  const lines = rows.map(({ role, content, receivedAt }) =>
    markupText(
      role,
      content,
      role === 'user' && receivedAt ? { received_at: receivedAt } : undefined
    )
  );
  return `<turn>\n${lines.join('\n')}\n</turn>\n\n`;
}

/** Execution identity keeps steers together even across a pause or a Compact boundary.
 * Older retained messages lack this identity; only then infer boundaries from roles. */
function dialogueTurns(rows: readonly CompactDialogueRow[]): CompactDialogueRow[][] {
  const turns: CompactDialogueRow[][] = [];
  for (const row of rows) {
    const last = turns.at(-1);
    const previous = last?.at(-1);
    const same =
      previous && row.executionId && previous.executionId
        ? row.executionId === previous.executionId
        : previous && !(previous.role === 'assistant' && row.role === 'user');
    if (last && same) last.push(row);
    else if (row.role === 'user') turns.push([row]);
  }
  return turns;
}

export function renderRecentDialogue(rows: readonly CompactDialogueRow[]): string {
  return rows.length ? HEADER + dialogueTurns(rows).map(renderTurn).join('') : '';
}

export function checkpointDialogue(record?: SessionRecord): CompactDialogueRow[] {
  const rows = (record?.payload as { recentDialogue?: unknown })?.recentDialogue;
  return Array.isArray(rows) &&
    rows.every(
      (row) =>
        (row?.role === 'user' || row?.role === 'assistant') && typeof row.content === 'string'
    )
    ? rows.map((row: CompactDialogueRow) => {
        if (
          row.receivedAt === undefined ||
          (row.role === 'user' && isReceiptMinute(row.receivedAt))
        )
          return row;
        const { receivedAt: _invalid, ...original } = row;
        return original;
      })
    : [];
}

/** A Compact record identifies installation, not the original execution of its tail. */
export function dialogueOrigin(
  message: SessionModelMessage,
  source?: SessionRecord
): string | undefined {
  if (message.contextKind || (message.role !== 'user' && message.role !== 'assistant'))
    return undefined;
  return (
    message.dialogueExecutionId ??
    (source?.type === 'compact.completed' ? undefined : source?.executionId)
  );
}

/** Only the replaced prefix contributes. Carry structured rows, never parse a rendered handoff
 * or reinsert user-role messages. The unchanged native suffix follows the summary. */
export function selectRecentDialogue(
  replaced: readonly SessionModelMessage[],
  sources: WeakMap<SessionModelMessage, SessionRecord>,
  {
    limits = DEFAULT_LIMITS,
    overflowRecovery = false
  }: {
    limits?: RecentDialogueLimits | undefined;
    overflowRecovery?: boolean | undefined;
  } = {}
): { recentDialogue: CompactDialogueRow[]; excludedDialogueExecutionId?: string } {
  // Only the last execution can straddle the cut. Carry its exclusion even across
  // tool-only checkpoints so a later steer cannot start a partial exchange.
  let excludedDialogueExecutionId: string | undefined;
  const rows: CompactDialogueRow[] = [];
  for (const message of replaced) {
    if (message.contextKind === 'summary') {
      const record = sources.get(message);
      rows.push(...checkpointDialogue(record));
      const excluded = (record?.payload as { excludedDialogueExecutionId?: unknown })
        ?.excludedDialogueExecutionId;
      if (typeof excluded === 'string') excludedDialogueExecutionId = excluded;
    }
    // Image-only inputs still anchor their answer even though pixels are not retained.
    if (message.contextKind) continue;
    const { role, content } = message;
    if (
      (role === 'user' && message.metadata?.source === 'user') ||
      (role === 'assistant' && content && !message.commentary)
    ) {
      const executionId = dialogueOrigin(message, sources.get(message));
      if (executionId && executionId === excludedDialogueExecutionId) continue;
      const receivedAt = role === 'user' ? message.metadata?.receivedAt : undefined;
      rows.push({
        role,
        content,
        ...(receivedAt ? { receivedAt } : {}),
        ...(executionId ? { executionId } : {})
      });
    }
  }
  const turns = dialogueTurns(rows).slice(-limits.maxTurns);
  const latest = turns.at(-1);
  if (latest) excludedDialogueExecutionId = latest[0]!.executionId;
  let remaining = modelTokenBudgetBytes(limits.maxTokens) - Buffer.byteLength(HEADER);
  let start = turns.length;
  while (!overflowRecovery && start > 0) {
    remaining -= Buffer.byteLength(renderTurn(turns[start - 1]!));
    if (remaining < 0) break;
    start--;
  }
  if (start === turns.length && excludedDialogueExecutionId)
    return { recentDialogue: [], excludedDialogueExecutionId };
  return { recentDialogue: turns.slice(start).flat() };
}
