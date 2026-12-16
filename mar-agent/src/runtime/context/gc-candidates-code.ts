import { retainedCodeInputs } from '../../session/context-gc-observations.js';

import {
  contextGcTargetKey,
  type ContextGcReplacement,
  type ContextGcTarget
} from '../../session/context-gc-checkpoint.js';

import {
  codeCellCompletionSequence,
  contextGcCodeModeInputReplacement,
  contextGcCodeModeOutputReplacement,
  contextGcCodePreview,
  contextGcCodeValueReplacement,
  normalizeContextGcCodeModeInput
} from '../../session/context-gc-replacements.js';

import {
  CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS,
  contextGcProtectionMature
} from '../../session/context-gc-protection.js';

import {
  type ContextGcPlannerInput,
  type ContextCandidate,
  type CandidateSavings,
  type ToolGroup
} from './gc-contracts.js';

import { targetFor, isRecord } from './gc-candidates.js';

export function collectCodeModeCandidates(
  input: ContextGcPlannerInput,
  groups: ReadonlyMap<string, ToolGroup>,
  existingTargets: ReadonlySet<string>,
  candidateSavings: CandidateSavings
): { eligible: ContextCandidate[]; protectedTokens: number; retryAfterRollouts: number } {
  const eligible: ContextCandidate[] = [];
  let protectedTokens = 0;
  let retryAfterRollouts = Infinity;
  for (const group of [...groups.values()].filter((item) =>
    ['run_code', 'run_code_wait'].includes(item.toolName)
  )) {
    if (
      !group.call ||
      !group.result ||
      group.call.message.role !== 'tool_call' ||
      group.result.message.role !== 'tool' ||
      typeof group.result.message.content !== 'string'
    )
      continue;
    for (const observation of group.result.message.observations ?? []) {
      if (observation.type !== 'value') continue;
      const target = targetFor(group.result.record, {
        ...group.result.message,
        observationId: observation.id
      });
      if (!target || existingTargets.has(contextGcTargetKey(target))) continue;
      const replacementContent = contextGcCodeValueReplacement(
        observation.value,
        observation.truncated === true
      );
      if (replacementContent === undefined) continue;
      const evidenceSequence = group.result.record.sequence;
      const protection = input.protection!.after(evidenceSequence);
      const candidate: ContextCandidate = {
        replacements: [
          {
            kind: 'CODE_MODE_OUTPUT',
            callId: group.callId,
            target,
            replacementContent,
            evidenceSequence
          }
        ],
        observedRollouts: protection,
        evidenceSequence
      };
      const reclaimedTokens = candidateSavings(candidate);
      if (reclaimedTokens <= 0) continue;
      if (contextGcProtectionMature(protection)) eligible.push(candidate);
      else if (candidate.observedRollouts < CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS) {
        protectedTokens += reclaimedTokens;
        retryAfterRollouts = Math.min(
          retryAfterRollouts,
          CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS - candidate.observedRollouts
        );
      }
    }
    if (group.failed || !group.completed) continue;
    const code = normalizeContextGcCodeModeInput(group.call.message.arguments);
    const completedPayload = group.completed.payload;
    const completionSequence = codeCellCompletionSequence(input.records, group.completed);
    if (
      (group.toolName !== 'run_code_wait' && !code) ||
      completionSequence === undefined ||
      !isRecord(completedPayload) ||
      typeof completedPayload.truncated !== 'boolean'
    )
      continue;
    const callTarget = targetFor(group.call.record, group.call.message);
    const resultTarget = targetFor(group.result.record, group.result.message);
    if (!callTarget || !resultTarget) continue;
    const evidenceSequence = group.result.record.sequence;
    const replacements: ContextGcReplacement[] = [];
    const preview =
      group.toolName === 'run_code' &&
      !group.hasRecordedThought &&
      code &&
      !existingTargets.has(contextGcTargetKey(callTarget)) &&
      contextGcCodePreview(code.code);
    if (preview)
      replacements.push({
        kind: 'TOOL_CALL_INPUT',
        toolName: 'run_code',
        codePreview: 'quickjs-v1',
        callId: group.callId,
        target: callTarget,
        replacementArguments: contextGcCodeModeInputReplacement(
          code,
          group.result.message.observations
            ? retainedCodeInputs(
                input.records,
                { callId: group.callId, executionId: group.call.record.executionId },
                (original, successor) => {
                  const maturity = input.protection!.after(
                    Math.max(
                      evidenceSequence,
                      completionSequence,
                      original.sequence,
                      successor.sequence
                    )
                  );
                  return contextGcProtectionMature(maturity);
                },
                {
                  inputMode: code.inputMode,
                  activeProcessIds: input.activeProcessIds,
                  evidenceMature: (sequence) => {
                    const maturity = input.protection!.after(
                      Math.max(evidenceSequence, completionSequence, sequence)
                    );
                    return contextGcProtectionMature(maturity);
                  }
                }
              )
            : [],
          preview
        ),
        providerAliasTargets: group.aliases
          .map(({ record, message }) => targetFor(record, message))
          .filter((target): target is ContextGcTarget => target !== undefined),
        evidenceSequence
      });
    if (
      !group.result.message.observations &&
      !existingTargets.has(contextGcTargetKey(resultTarget))
    )
      replacements.push({
        kind: 'CODE_MODE_OUTPUT',
        callId: group.callId,
        target: resultTarget,
        replacementContent: contextGcCodeModeOutputReplacement(
          group.result.message.content,
          completedPayload.truncated
        ),
        evidenceSequence
      });
    if (replacements.length === 0) continue;
    const protection = input.protection!.after(Math.max(evidenceSequence, completionSequence));
    const observedRollouts = protection;
    // A legacy text cell shares completion evidence, not savings between source and output.
    const retained =
      replacements.length === 1
        ? replacements
        : replacements.filter(
            (replacement) =>
              candidateSavings({
                replacements: [replacement],
                observedRollouts,
                evidenceSequence
              }) > 0
          );
    if (!retained.length) continue;
    const candidate: ContextCandidate = {
      replacements: retained,
      observedRollouts,
      evidenceSequence
    };
    const reclaimedTokens = candidateSavings(candidate);
    if (reclaimedTokens <= 0) continue;
    if (contextGcProtectionMature(protection)) eligible.push(candidate);
    else if (observedRollouts < CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS) {
      protectedTokens += reclaimedTokens;
      retryAfterRollouts = Math.min(
        retryAfterRollouts,
        CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS - observedRollouts
      );
    }
  }
  return { eligible, protectedTokens, retryAfterRollouts };
}
