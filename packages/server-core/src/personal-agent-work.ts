import type { PersonalAgentWake } from './personal-agent-wake.js';
import type { PersonalAgentCommand, WorkOrigin } from '@myagentroam/protocol';
import { z } from 'zod';
import type { SessionInputService, SessionExecutionContext } from './session-input-service.js';
import { NodeRequestError } from './node-request-error.js';

const id = z.string().min(1).max(160);
const receipt = z.object({
  session: z.object({ id, workspaceId: id }),
  delivery: z.enum(['STARTED', 'QUEUED', 'ACCEPTED']),
  queueItemId: id.optional(),
  run: z.object({ id }).nullish(),
  idempotent: z.boolean().optional()
});
const goal = z.object({
  sessionId: id,
  objective: z.string().max(20000),
  status: z.enum(['active', 'completed', 'blocked'])
});
type Command = Extract<
  PersonalAgentCommand,
  { action: 'start' | 'send' | 'goal.get' | 'goal.set' | 'goal.clear' | 'stop' }
>;
type WorkCall = (operation: string, data: Record<string, unknown>) => Promise<unknown>;
export interface WorkInputs extends Pick<
  SessionInputService,
  'startSession' | 'submitMessage' | 'executeCommand'
> {
  profileContext(context: SessionExecutionContext): Promise<object>;
}
/** Adapt PA selectors to the normal work entrypoints. Never replay a write on missing acknowledgement. */
export async function personalAgentWork(
  command: Command,
  context: SessionExecutionContext,
  inputs: WorkInputs,
  origin: WorkOrigin,
  wake: PersonalAgentWake,
  call: WorkCall,
  view: (
    id: string
  ) => Promise<{ session: { runId: string | null; runner: string; modelId: string | null } }>
) {
  const { workspaceId } = context;
  if (command.action === 'goal.get') {
    const { sessionId } = command;
    const result = z
      .object({ goal: goal.nullable() })
      .safeParse(await call('session.goal.get', { sessionId }));
    if (!result.success || (result.data.goal && result.data.goal.sessionId !== sessionId))
      throw new Error('NODE_RESPONSE_INVALID');
    const value = result.data.goal;
    return { sessionId, goal: value ? { objective: value.objective, status: value.status } : null };
  }
  const session = command.action === 'start' ? undefined : (await view(command.sessionId)).session;
  const model =
    session?.runner === 'mar-agent' && session.modelId ? { modelId: session.modelId } : {};
  // Discovery failures precede both subscription registration and any write.
  const start =
    command.action === 'start'
      ? await prepareStart(command.runner, context, inputs, call)
      : undefined;
  try {
    if (command.action === 'stop') {
      const { sessionId, runId } = command;
      if (session?.runId !== runId) throw new Error('RUN_STATE_CONFLICT');
      const result = z
        .object({
          run: z.object({
            id: z.literal(runId),
            sessionId: z.literal(sessionId),
            status: z.string()
          })
        })
        .safeParse(await call('run.cancel', { sessionId, runId }));
      if (!result.success) throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
      return { sessionId, runId, status: result.data.run.status };
    }
    if (command.action === 'goal.set' || command.action === 'goal.clear') {
      const { sessionId } = command;
      const raw = await inputs.executeCommand(
        { ...context, sessionId },
        {
          commandId: 'goal',
          input: '/goal ' + (command.action === 'goal.set' ? command.content : '--clear'),
          ...model
        }
      );
      const result = z
        .object({
          session: z.object({ id: z.literal(sessionId) }),
          cleared: z.boolean().optional(),
          goalAccessChanged: z.boolean().optional()
        })
        .safeParse(raw);
      if (!result.success) throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
      const { session: _, ...publicResult } = result.data;
      return { sessionId, ...publicResult };
    }
    const { content, clientMessageId } = command;
    const targetRef = {
      origin,
      workspaceId,
      clientMessageId,
      ...(command.action === 'send' ? { sessionId: command.sessionId } : { started: true }),
      ...(command.reason ? { reason: command.reason } : {})
    };
    const binding = command.wake ? await wake.register(context.nodeId, targetRef) : undefined;
    if (binding && !binding.created)
      return {
        clientMessageId,
        subscriptionId: binding.notifyId,
        bound: binding.bound,
        settled: binding.settled,
        duplicate: true
      };
    const delegatedWork = {
      origin,
      ...(binding ? { binding: { notifyId: binding.notifyId, expiresAt: binding.expiresAt } } : {})
    };
    let raw: unknown;
    try {
      if (command.action === 'start') {
        raw = await inputs.startSession(
          context,
          { ...start!, content, clientMessageId },
          { delegatedWork }
        );
      } else {
        raw = await inputs.submitMessage(
          { ...context, sessionId: command.sessionId },
          { content, clientMessageId, deliveryIntent: command.deliveryIntent, ...model },
          { delegatedWork }
        );
      }
    } catch (error) {
      if (
        binding &&
        !(
          error instanceof NodeRequestError &&
          (error.source === 'transport' || error.code === 'MESSAGE_INPUT_NOT_CONFIRMED')
        )
      )
        await wake.subscriptions.cancel(origin.userId, binding.notifyId);
      throw error;
    }
    const result = receipt.safeParse(raw);
    if (
      !result.success ||
      result.data.session.workspaceId !== workspaceId ||
      (command.action === 'send' && result.data.session.id !== command.sessionId)
    )
      throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
    const { session: target, run, ...publicResult } = result.data;
    if (binding && result.data.idempotent) {
      // A pre-existing work input did not accept this new listener.
      await wake.subscriptions.cancel(origin.userId, binding.notifyId);
      throw new Error('RUN_STATE_CONFLICT');
    }
    if (binding) {
      try {
        await wake.bind(binding.notifyId, context.nodeId, { ...targetRef, sessionId: target.id });
      } catch {
        throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
      }
    }
    return {
      workspaceId,
      sessionId: target.id,
      clientMessageId,
      ...(binding ? { subscriptionId: binding.notifyId } : {}),
      ...publicResult,
      ...(run && result.data.delivery !== 'QUEUED' ? { runId: run.id } : {})
    };
  } catch (error) {
    if (error instanceof NodeRequestError && error.source === 'transport')
      throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
    throw error;
  }
}

async function prepareStart(
  runner: Extract<Command, { action: 'start' }>['runner'],
  context: SessionExecutionContext,
  inputs: WorkInputs,
  call: WorkCall
) {
  const { workspaceId } = context;
  // Existing sessions already supply their model. The broker checks delegated input support.
  const location = z
    .object({
      workSignals: z.literal(1),
      workspace: z.object({ id: z.literal(workspaceId), path: z.string().min(1) })
    })
    .safeParse(await call('session.cli.context', {}));
  if (!location.success) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
  const profiles = z
    .object({
      profiles: z.array(
        z.object({
          runner: id,
          models: z.array(z.object({ id, isDefault: z.boolean().optional() })).optional()
        })
      ),
      defaults: z.array(z.object({ runner: id, modelId: id.nullish() })).optional()
    })
    .safeParse(
      await call('runner.profiles.list', {
        ...(await inputs.profileContext(context)),
        waitForRefresh: true
      })
    );
  if (!profiles.success) throw new Error('NODE_RESPONSE_INVALID');
  const profile = profiles.data.profiles.find((p) => p.runner === runner);
  if (!profile) throw new Error('RUNNER_UNAVAILABLE');
  const modelId =
    profiles.data.defaults?.find((p) => p.runner === runner)?.modelId ??
    profile.models?.find((m) => m.isDefault)?.id;
  if (!modelId && runner === 'mar-agent') throw new Error('MODEL_ID_REQUIRED');
  return { runner, cwd: location.data.workspace.path, ...(modelId ? { modelId } : {}) };
}
