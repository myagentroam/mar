import { randomUUID } from 'node:crypto';
import { boundToolEvidence } from '../../session/tool-result-projection.js';
import { truncateModelText, countModelTokens } from '../../runtime/token-budget.js';
import type { CodeObservation } from '../../session/code-observation-contract.js';
import { visibleObservationText } from '../../session/code-observation-projection.js';

/** Bound the structured observations using their model-visible text, without encoding an envelope. */
export function boundObservations(values: readonly CodeObservation[], maximumTokens: number) {
  let remaining = Math.max(0, maximumTokens - 2);
  let truncated = false;
  const observations: CodeObservation[] = [];
  const selected: Array<{ original: CodeObservation; overhead: number }> = [];
  let overheadBudget = 0;
  for (const original of values) {
    const empty =
      original.type === 'tool_result'
        ? { ...original, result: { ...original.result, content: '', truncated: true } }
        : { ...original, value: '', truncated: true };
    const overhead = countModelTokens(visibleObservationText(empty)) + 8;
    if (overheadBudget + overhead > remaining) {
      truncated = true;
      break;
    }
    selected.push({ original, overhead });
    overheadBudget += overhead;
  }
  for (const { original, overhead } of selected) {
    let bodyBudget = Math.max(0, remaining - overheadBudget - 12);
    const available = remaining - (overheadBudget - overhead);
    let value: CodeObservation = original;
    let cost = countModelTokens(visibleObservationText(original)) + 1;
    // Budget the actual view. Only shrink evidence when the rendered item cannot fit.
    while (cost > available) {
      value =
        original.type === 'tool_result'
          ? {
              ...original,
              result: {
                ...original.result,
                content: boundToolEvidence(
                  original.source.toolName,
                  original.result,
                  bodyBudget,
                  original.outcome === 'failed'
                ),
                truncated: true
              }
            }
          : {
              ...original,
              value: truncateModelText(original.value, bodyBudget).content,
              truncated: true
            };
      cost = countModelTokens(visibleObservationText(value)) + 1;
      if (bodyBudget === 0) break;
      bodyBudget = Math.floor(bodyBudget / 2);
    }
    overheadBudget -= overhead;
    observations.push(
      value.type === 'value' ? { ...value, truncated: value.truncated === true } : value
    );
    remaining -= cost;
    truncated ||=
      value !== original ||
      (original.type === 'tool_result'
        ? original.result.truncated === true
        : original.truncated === true);
  }
  return { observations, truncated };
}

export function newObservationId(): string {
  return randomUUID();
}
