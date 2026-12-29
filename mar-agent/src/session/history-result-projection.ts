import { markupText } from '../prompts/markup.js';
import type { ContextGcReplacement } from './context-gc-contract.js';
import { parseContextGcExecResult } from './exec-evidence.js';
import { execModelText, incrementalProcessOutput } from './tool-result-projection.js';

/** Called only for planner output or validated replacements. Never sniff arbitrary user JSON.
 * Checkpoint text remains byte-for-byte reproducible, including legacy formats. */
export function historyResultText(
  item: Extract<ContextGcReplacement, { replacementContent: string }>,
  original?: string
) {
  const content = item.replacementContent;
  if (item.kind === 'TOOL_OUTPUT' && (item.retainedToolNames || item.supersededByCallId))
    return content;
  let saved;
  try {
    saved = JSON.parse(content);
  } catch {
    return content;
  }
  if (item.kind === 'EXEC_OUTPUT') {
    const missing = saved.modelContextTruncated === true;
    const source = parseContextGcExecResult(original);
    return (
      execModelText({
        status: saved.status,
        processId: saved.processId,
        exitCode: saved.exitCode,
        waitOutcome: saved.waitOutcome,
        reason: saved.reason,
        cached: saved.cached,
        truncated: saved.truncated,
        stdoutDroppedBytes: saved.stdoutDroppedBytes,
        stderrDroppedBytes: saved.stderrDroppedBytes,
        incremental: source?.source === 'STRUCTURED' && incrementalProcessOutput(source),
        stdout: saved.stdoutPreview ?? '',
        stderr: saved.stderrPreview ?? '',
        missing
      }) + (missing ? '\n' + markupText('fragment', saved.modelContextPreview) : '')
    );
  }
  if (item.kind === 'SUBAGENT_OUTPUT' && saved.history) {
    const { agentId, turnId, messageId, deliveryStatus, waitOutcome, history, latestMessage } =
      saved;
    return JSON.stringify({
      agentId,
      turnId,
      messageId,
      deliveryStatus,
      waitOutcome,
      sourceTurnId: latestMessage?.turnId !== turnId ? latestMessage?.turnId : undefined,
      history: {
        terminalStatus: history.terminalStatus,
        terminalTurnId: history.terminalTurnId,
        note: history.note
      }
    });
  }
  if (typeof saved?.preview !== 'string') return content;
  // The gap is already in the preview. The attribute describes loss before history folding.
  return markupText('mar_history', saved.preview, {
    type: 'output',
    tool: item.target.observationId ? undefined : saved.toolName,
    incomplete: saved.truncated === true || undefined
  });
}
