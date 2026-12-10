import type { MessageFeedback } from '../model/message-feedback.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import { getCurrentScope, onScopeDispose, type ComputedRef, type Ref } from 'vue';
import type { AgentRun, GoalExitSummary } from '../model/workbench.js';
import type { createRunService } from './run-service.js';
import { translate } from './locale-preference-service.js';
import { errorCode } from '../util/api-error.js';
import { createWorkbenchSubmissionOwner } from './workbench-submission-service.js';

const STOP_SUBMISSION_TIMEOUT_MS = 5_000;

interface WorkbenchRunControlServiceOptions {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly selectedRunId: Ref<string | undefined>;
  readonly activeRun: ComputedRef<AgentRun | undefined>;
  readonly notice: MessageFeedback;
  readonly runService: ReturnType<typeof createRunService>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly sessionPathId: (sessionId: string) => string;
  readonly errorMessage: (error: unknown) => string;
  readonly currentRevision: () => number;
  readonly submissions?: ReturnType<typeof createWorkbenchSubmissionOwner>;
}

/** Owns interrupt admission and Run reconciliation, independently of Composer sends. */
export function createWorkbenchRunControlService(options: WorkbenchRunControlServiceOptions) {
  const scope = getCurrentScope();
  const submissions = options.submissions ?? createWorkbenchSubmissionOwner();
  if (scope !== undefined && options.submissions === undefined) onScopeDispose(submissions.clear);
  // Both panes bind Stop to the same Session, without taking its Composer submission slot.
  const stop = submissions.bind(() => {
    const workspace = options.workspaceTarget.value;
    const sessionId = options.selectedSessionId.value;
    if (workspace === undefined || sessionId === undefined) return undefined;
    return submissions.forTarget({ ...workspace, kind: 'session', sessionId }, 'stop');
  });
  const missingRunError = (error: unknown) => errorCode(error) === 'RUN_NOT_FOUND';

  async function stopActiveRun(): Promise<void> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    const workspaceId = options.workspaceTarget.value?.workspaceId;
    const sessionId = options.selectedSessionId.value;
    if (nodeId === undefined || workspaceId === undefined || sessionId === undefined) return;
    const revision = options.currentRevision();
    const current = () =>
      scope?.active !== false &&
      options.workspaceTarget.value?.nodeId === nodeId &&
      options.workspaceTarget.value.workspaceId === workspaceId &&
      options.selectedSessionId.value === sessionId &&
      options.currentRevision() === revision;
    const run = options.activeRun.value;
    const finishSubmission = stop.begin(undefined, undefined, STOP_SUBMISSION_TIMEOUT_MS);
    if (finishSubmission === undefined) return;
    if (run === undefined) {
      try {
        const result = await options.request<{ run: AgentRun; goalExit?: GoalExitSummary }>(
          `/api/agent-sessions/${options.sessionPathId(sessionId)}/interrupt`,
          { method: 'POST', body: JSON.stringify({ nodeId }) }
        );
        if (current()) {
          options.runService.mergeSnapshots([result.run]);
          options.selectedRunId.value = result.run.id;
        }
      } catch (error) {
        const completedInSubmissionWindow = finishSubmission();
        if (current() && !missingRunError(error) && completedInSubmissionWindow) {
          options.notice(
            translate('generated.workbenchRunControlService.runOperationDenied', {
              value0: options.errorMessage(error)
            }),
            'error',
            error
          );
        }
      } finally {
        finishSubmission();
      }
      return;
    }
    try {
      const result = await options.request<{ run?: AgentRun; goalExit?: GoalExitSummary }>(
        `/api/agent-runs/${encodeURIComponent(run.id)}/interrupt`,
        { method: 'POST', body: JSON.stringify({ nodeId }) }
      );
      if (current() && result.run !== undefined) options.runService.replaceExistingRun(result.run);
    } catch (error) {
      const completedInSubmissionWindow = finishSubmission();
      if (current() && !missingRunError(error) && completedInSubmissionWindow) {
        options.notice(
          translate('generated.workbenchRunControlService.runOperationDenied2', {
            value0: options.errorMessage(error)
          }),
          'error',
          error
        );
      }
    } finally {
      finishSubmission();
    }
  }

  return { stopActiveRun, pending: stop.pending };
}
