import type { NodeRuntimeState } from '../runtime-state.js';
import type { NativeSessionProjectionService } from '../session/native-session-projection-service.js';
import type {
  ScheduledMessageAdmission,
  SessionMessageService
} from '../session/session-message-service.js';
import type { SessionLifecycleService } from '../session/session-lifecycle-service.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';
import type { GitOperationService } from '../service/git-operation-service.js';
import type {
  AutomationDispatch,
  ExecutionPrepareResponse,
  ScheduledNewSession
} from '@myagentroam/protocol';
import type { RunnerExecutionContext } from '../runner/execution-context.js';
type Prepared = Extract<ExecutionPrepareResponse, { context: unknown }>['context'];
type ScheduledRunContext = Prepared & {
  readonly sessionId: string;
  readonly executionContext: RunnerExecutionContext;
  readonly release?: () => void;
  readonly awaitIdentity?: () => Promise<string | undefined>;
};
type ScheduledSubmissionReceipt = (
  { readonly runId: string } | { readonly queueItemId: string }
) & {
  readonly sessionIdentity?: Promise<string | undefined>;
};

export interface ScheduledExecutionTarget {
  readonly id: string;
  readonly revision: number;
  readonly workspaceId: string;
  readonly ownerUserId: number;
  readonly sessionId: string | null;
  readonly runner: ScheduledNewSession['runner'];
  readonly newSession: ScheduledNewSession | null;
  readonly objective: string;
  readonly webhookContext?: AutomationDispatch['webhookContext'];
}

/** Prepares and submits scheduled input through existing Session/Runner owners.
 * Server owns scheduling and history; Node admission owns the execution receipt.
 * this application service owns no timers or alternate execution pipeline.
 */
export class ScheduledExecutionService {
  constructor(
    private readonly options: {
      readonly runtime: Pick<NodeRuntimeState, 'getAgentSession'>;
      readonly projection: Pick<
        NativeSessionProjectionService,
        'resolveCurrent' | 'ensureResumedConfiguration'
      >;
      readonly runners: Pick<RunnerRegistry, 'require'>;
      readonly git: Pick<GitOperationService, 'execute'>;
      readonly messages: Pick<SessionMessageService, 'submitScheduled'>;
      readonly lifecycle: Pick<SessionLifecycleService, 'reserveScheduled'>;
    }
  ) {}

  readonly prepare = async (
    task: ScheduledExecutionTarget,
    prepare: (
      request: Pick<ScheduledExecutionTarget, 'runner'> & {
        readonly sessionId: string;
        readonly modelId: string | null;
      }
    ) => Promise<Prepared>
  ): Promise<ScheduledRunContext> => {
    const reserved =
      task.newSession === null
        ? undefined
        : await this.options.lifecycle.reserveScheduled(task.workspaceId, task.newSession);
    const session =
      reserved?.session ??
      (task.sessionId === null
        ? undefined
        : (this.options.runtime.getAgentSession(task.sessionId) ??
          (await this.options.projection.resolveCurrent(task.sessionId))));
    try {
      if (
        session === undefined ||
        session.workspaceId !== task.workspaceId ||
        session.runner !== task.runner
      )
        throw new Error('SCHEDULE_SESSION_NOT_FOUND');
      const configured =
        reserved === undefined
          ? this.options.projection.ensureResumedConfiguration(session)
          : session;
      const context = await prepare({
        sessionId: task.sessionId ?? session.id,
        runner: task.runner,
        modelId: configured.modelId
      });
      const connectors = task.runner === 'mar-agent' ? (context.connectors ?? []) : [];
      // The Session owner resolves Plan after the permit and pins that exact selection before begin().
      return {
        sessionId: session.id,
        ...(reserved === undefined ? {} : { awaitIdentity: reserved.awaitIdentity }),
        ...(reserved === undefined ? {} : { release: () => reserved.release() }),
        ...(context.gitConfiguration === undefined
          ? {}
          : { gitConfiguration: context.gitConfiguration }),
        secretEnvironment: context.secretEnvironment,
        personalInstructions: context.personalInstructions,
        usageGrant: context.usageGrant,
        executionContext: this.options.runners.require(task.runner).prepareExecutionContext({
          ...context,
          marAgentConnectors: connectors
        })
      };
    } catch (error) {
      reserved?.release();
      throw error;
    }
  };

  readonly submit = async (
    task: ScheduledExecutionTarget,
    occurrenceId: string,
    context: ScheduledRunContext,
    begin: () => void,
    webhook = false,
    admission?: ScheduledMessageAdmission
  ): Promise<ScheduledSubmissionReceipt> => {
    const { sessionId } = context;
    let identity: Promise<string | undefined> | undefined;
    const result = (await this.options.git.execute(
      'session.message',
      {
        sessionId,
        workspaceId: task.workspaceId,
        __requestUserId: task.ownerUserId,
        secretEnvironment: context.secretEnvironment,
        ...(context.gitConfiguration === undefined
          ? {}
          : { gitConfiguration: context.gitConfiguration })
      },
      async (data) =>
        this.options.messages.submitScheduled({
          sessionId,
          occurrenceId,
          webhook,
          objective: task.objective,
          webhookContext: task.webhookContext,
          initiatedByUserId: task.ownerUserId,
          ...(admission === undefined ? {} : { admission }),
          begin: () => {
            begin();
            // From admission onward, the Session identity owner handles promotion and cleanup.
            identity = context.awaitIdentity?.().catch(() => undefined);
          },
          secretEnvironment: (data as { secretEnvironment: Record<string, string> })
            .secretEnvironment,
          personalInstructions: context.personalInstructions,
          ...(context.usageGrant === undefined ? {} : { usageGrant: context.usageGrant }),
          executionContext: context.executionContext
        })
    )) as { run?: { id: string }; queueItemId?: string };
    // Identity failure does not erase the Run receipt or authorize another submission.
    return {
      ...(result.queueItemId === undefined
        ? { runId: result.run!.id }
        : { queueItemId: result.queueItemId }),
      ...(identity === undefined ? {} : { sessionIdentity: identity })
    };
  };
}
