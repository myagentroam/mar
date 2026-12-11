import { parseComposerTags, serializeComposerTag } from '@myagentroam/protocol';
import type { NodeAgentSession } from '../session/contracts.js';
import type { NodeRuntimeState } from '../runtime-state.js';
import type { CommandStateStore } from '../runner-command-engine.js';
import { parseMessageAttachments } from '../session/attachments.js';
import type {
  ContinuousRunCoordinator,
  PreparedExecutionInput
} from './continuous-run-coordinator.js';
import type { GoalRuntime, GoalState } from './goal-runtime.js';
import type { SessionMessageService } from '../session/session-message-service.js';
import { RUNNER_EXECUTION_CONTEXT } from '../runner/execution-context.js';
import { resolvedPersonalInstructions } from '../runner/personal-instructions.js';
import type { RestartExecution } from './restart-execution-state.js';
import {
  RESTART_NOTICE,
  type RestartSession,
  type RestartMessage
} from './planned-restart-handoff.js';

export type PreparedRestartExecution = RestartExecution &
  Pick<
    PreparedExecutionInput,
    'executionContext' | 'secretEnvironment' | 'personalInstructions' | 'usageGrant'
  >;

interface Options {
  readonly runtime: NodeRuntimeState;
  readonly goals: GoalRuntime;
  readonly commands: CommandStateStore;
  readonly coordinator: ContinuousRunCoordinator<unknown>;
  readonly messages: SessionMessageService;
  readonly resolve: (id: string) => Promise<NodeAgentSession>;
  readonly inputState: (
    entry: RestartSession,
    message: RestartMessage
  ) => Promise<'missing' | 'completed' | 'interrupted' | 'paused'>;
  readonly withExecution: (
    session: NodeAgentSession,
    checkpoint: RestartExecution,
    work: (context: PreparedRestartExecution) => Promise<unknown>
  ) => Promise<unknown>;
  readonly goalReference: (sessionId: string) => {
    readonly id: string;
    readonly revision: number;
    readonly epoch: number;
  };
  readonly publishGoal: (session: NodeAgentSession, goal: GoalState) => void;
  readonly publishQueue: (session: NodeAgentSession) => void;
}

/** Rebuild inputs through the existing preparation and FIFO boundary. */
export class RestartSessionRestorer {
  constructor(private readonly options: Options) {}

  async restore(entry: RestartSession, handoffId: string): Promise<void> {
    const execution = (context: RestartExecution | undefined): RestartExecution => {
      if (context === undefined) throw new Error('RESTART_EXECUTION_CONTEXT_UNAVAILABLE');
      return context;
    };
    const current =
      entry.current &&
      entry.goal?.goal.status !== 'active' &&
      !entry.queue.some((item) => item.immediate)
        ? entry.current
        : undefined;
    const currentState = current && (await this.options.inputState(entry, current));
    const inputs = [...entry.queue, ...(current && currentState !== 'completed' ? [current] : [])];
    for (const input of inputs) parseMessageAttachments(input.attachments);
    for (const input of inputs) execution(input.execution);
    if (entry.goal?.goal.status === 'active') execution(entry.execution);
    let session = await this.options.resolve(entry.session.id);
    if (
      session.runner !== 'mar-agent' ||
      session.workspaceId !== entry.session.workspaceId ||
      session.cwd !== entry.session.cwd ||
      session.externalSessionId !== entry.session.id
    )
      throw new Error('RESTART_SESSION_MISMATCH');
    session = this.options.runtime.updateAgentSessionConfiguration({
      sessionId: session.id,
      modelId: entry.session.modelId ?? session.modelId!,
      effort: entry.session.effort ?? session.effort!,
      access: entry.session.access ?? session.access!
    });
    const { runtime, coordinator, goals, commands } = this.options;
    runtime.pauseSessionQueue(session.id);
    if (entry.plan)
      commands.set(session.id, {
        commandId: 'plan',
        active: true,
        label: 'Plan',
        detail: null,
        closable: true,
        closeInput: '/plan'
      });
    if (entry.goal) {
      if (entry.goal.goal.sessionId !== session.id)
        throw new Error('RESTART_GOAL_SESSION_MISMATCH');
      goals.restoreRestartState(entry.goal);
      this.options.publishGoal(session, entry.goal.goal);
    } else if (entry.awaitingGoal)
      commands.set(session.id, {
        commandId: 'goal',
        active: true,
        label: 'Goal',
        detail: null,
        closable: true,
        closeInput: '/goal --clear'
      });
    const submit = async (input: RestartMessage, content = input.content) => {
      await this.options.withExecution(session, execution(input.execution), (context) =>
        this.options.messages.restoreQueued(
          {
            sessionId: session.id,
            content,
            clientMessageId: input.clientMessageId,
            ...(parseComposerTags(content)[0]?.kind === 'mar_restart'
              ? { __runnerContent: `${content}${RESTART_NOTICE}` }
              : {}),
            attachments: input.attachments,
            __queueItemId: input.id,
            ...(context.initiatedByUserId === undefined
              ? {}
              : { __requestUserId: context.initiatedByUserId }),
            __suppressNotifications: input.suppressNotifications === true,
            __intelligentUi: input.intelligentUi,
            secretEnvironment: context.secretEnvironment,
            ...(context.personalInstructions === undefined
              ? {}
              : {
                  personalInstructions: resolvedPersonalInstructions(context.personalInstructions)
                }),
            [RUNNER_EXECUTION_CONTEXT]: context.executionContext,
            __usageGrant: context.usageGrant
          },
          context.configuration
        )
      );
      if (input.immediate) coordinator.restoreImmediate(input.id);
    };
    try {
      if (current) {
        if (currentState === 'paused') entry.paused = true;
        if (currentState === 'missing') await submit(current);
        else if (currentState !== 'completed')
          await submit(
            {
              ...current,
              id: `restart:${handoffId}:${session.id}`,
              clientMessageId: `restart:${handoffId}:${session.id}`,
              attachments: []
            },
            serializeComposerTag('mar_restart', {})
          );
      }
      for (const input of entry.queue) await submit(input);
      if (entry.goal?.goal.status === 'active') {
        await this.options.withExecution(session, execution(entry.execution), (context) =>
          this.options.messages.submitGoal({
            sessionId: session.id,
            kind: 'continue',
            deliveryIntent: 'QUEUE',
            content: `${goals.prompt(session.id, 'continue')}
${RESTART_NOTICE}`,
            goal: this.options.goalReference(session.id),
            ...(context.initiatedByUserId === undefined
              ? {}
              : { initiatedByUserId: context.initiatedByUserId }),
            suppressNotifications: entry.suppressNotifications === true,
            secretEnvironment: context.secretEnvironment,
            restoreQueued: true,
            ...(context.configuration === undefined
              ? {}
              : { restartConfiguration: context.configuration }),
            ...(context.usageGrant === undefined ? {} : { usageGrant: context.usageGrant }),
            ...(typeof context.personalInstructions === 'string'
              ? { personalInstructions: context.personalInstructions }
              : {}),
            executionContext: context.executionContext
          })
        );
      }
      if (!entry.paused) await coordinator.resume(session.id);
      this.options.publishQueue(session);
    } catch (error) {
      runtime.pauseSessionQueue(session.id);
      this.options.publishQueue(session);
      throw error;
    }
  }
}
