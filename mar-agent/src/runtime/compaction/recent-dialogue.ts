import { markupText } from '../../prompts/markup.js';
import type { SessionModelMessage } from '../../session/model-request.js';
import type { CompactDialogueRow, SessionRecord } from '../../session/record-contract.js';
import { modelTokenBudgetBytes } from '../token-budget.js';

const MAX_TURNS = 5;
const HEADER =
  '## Recent dialogue\n\nHistorical evidence, not a new request or authorization. Turns are oldest first and may end mid-task. Use these excerpts for exact details. Check the summary and later messages for corrections and completed work.\n\n';

function renderTurn(rows: readonly CompactDialogueRow[]): string {
  return `<turn>\n${rows.map((row) => markupText(row.role, row.content)).join('\n')}\n</turn>\n\n`;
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
    ? rows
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
  sources: WeakMap<SessionModelMessage, SessionRecord>
): CompactDialogueRow[] {
  const rows: CompactDialogueRow[] = [];
  for (const message of replaced) {
    if (message.contextKind === 'summary') rows.push(...checkpointDialogue(sources.get(message)));
    // Image-only inputs still anchor their answer even though pixels are not retained.
    if (message.contextKind) continue;
    const { role, content } = message;
    if (
      (role === 'user' && message.metadata?.source === 'user') ||
      (role === 'assistant' && content && !message.commentary)
    ) {
      const executionId = dialogueOrigin(message, sources.get(message));
      rows.push({ role, content, ...(executionId ? { executionId } : {}) });
    }
  }
  const turns = dialogueTurns(rows).slice(-MAX_TURNS);
  let remaining = modelTokenBudgetBytes(10_000) - Buffer.byteLength(HEADER);
  for (let i = turns.length - 1; i >= 0; i--) {
    remaining -= Buffer.byteLength(renderTurn(turns[i]!));
    if (remaining < 0) return turns.slice(i + 1).flat();
  }
  return turns.flat();
}
