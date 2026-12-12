import type { Session, RunnerCommandState, RunnerProfile } from '../model/workbench.js';
import { translate } from '../service/locale-preference-service.js';

const runnerPreference: Readonly<Record<Session['runner'], number>> = {
  'mar-agent': 0,
  codex: 1,
  'claude-code': 2,
  opencode: 3
};

export function compareRunners(left: Session['runner'], right: Session['runner']): number {
  return runnerPreference[left] - runnerPreference[right];
}

export function runnerModelCandidates(
  profile: RunnerProfile | undefined,
  session: Session | undefined
): RunnerProfile['models'] {
  const models = profile?.models ?? [];
  return profile?.runner === 'mar-agent' && session?.sessionGroup === 'CHILD'
    ? models.filter((model) => model.subagentModel === true)
    : models;
}

// Configuration IDs are environment-local. Only search the already eligible catalog.
export function resolveRunnerModel(
  candidates: RunnerProfile['models'],
  modelId: string | null | undefined,
  upstreamModelId?: string | null
): RunnerProfile['models'][number] | undefined {
  return (
    candidates.find((candidate) => candidate.id === modelId) ??
    (upstreamModelId
      ? candidates.find((candidate) => candidate.upstreamModelId === upstreamModelId)
      : undefined) ??
    candidates[0]
  );
}

export function runnerLabel(runner: Session['runner']): string {
  if (runner === 'mar-agent') return translate('common.marAgent');
  if (runner === 'claude-code') return translate('common.claudeCode');
  return runner === 'opencode' ? translate('common.openCode') : translate('common.codex');
}

export function localizedRunnerCommandState(state: RunnerCommandState): RunnerCommandState {
  if (state.commandId === 'goal') return { ...state, label: translate('goal.title') };
  if (state.commandId !== 'plan') return state;
  return {
    ...state,
    label: translate('runnerProfiles.planModeLabel'),
    detail: translate('nodeMessages.planDetail'),
    ...(state.continuation === undefined
      ? {}
      : {
          continuation:
            state.continuation === null
              ? null
              : {
                  label: translate('nodeMessages.implement'),
                  prompt: translate('nodeMessages.implementPrompt')
                }
        })
  };
}
