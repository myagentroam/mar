import type { PersonalAgentCommand } from '@myagentroam/protocol';
import { z } from 'zod';
import type { SessionInputService, SessionExecutionContext } from './session-input-service.js';
import { NodeRequestError } from './node-request-error.js';

const id = z.string().min(1).max(160);
const goal = z.object({
  sessionId: id,
  objective: z.string().max(20000),
  status: z.enum(['active', 'completed', 'blocked'])
});
type Command = Extract<
  PersonalAgentCommand,
  { action: 'goal.get' | 'goal.set' | 'goal.clear' | 'stop' }
>;
type WorkCall = (operation: string, data: Record<string, unknown>) => Promise<unknown>;
export type WorkInputs = Pick<SessionInputService, 'submitMessage' | 'executeCommand'>;
/** Adapt explicit session selectors to the normal work entrypoints. Never replay a write on missing acknowledgement. */
export async function personalAgentWork(
  command: Command,
  context: SessionExecutionContext,
  inputs: WorkInputs,
  call: WorkCall,
  view: (
    id: string
  ) => Promise<{ session: { runId: string | null; runner: string; modelId: string | null } }>
) {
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
  const session = (await view(command.sessionId)).session;
  const model =
    session?.runner === 'mar-agent' && session.modelId ? { modelId: session.modelId } : {};
  try {
    if (command.action === 'stop') {
      const { sessionId, runId } = command;
      if (!runId || session?.runId !== runId) throw new Error('RUN_STATE_CONFLICT');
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
  } catch (error) {
    if (error instanceof NodeRequestError && error.source === 'transport')
      throw error.unconfirmedWrite('MESSAGE_INPUT_NOT_CONFIRMED');
    throw error;
  }
}
