import { z } from 'zod';
import { AgentError } from '@myagentroam/agent';
import {
  personalAgentCommandSchema,
  type PersonalAgentCommand,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
export type PersonalAgentRelay = (
  request: PersonalAgentRequest,
  signal: AbortSignal
) => Promise<unknown>;
export type Marctl = (command: PersonalAgentCommand, signal: AbortSignal) => Promise<unknown>;
/** A single command boundary for every process in the Agent Run. */
export function createMarctl(invoke: Marctl) {
  const attempts = new Map<string, 'inspected' | 'attempted'>();
  return async (request: unknown, signal: AbortSignal) => {
    signal.throwIfAborted();
    const command = personalAgentCommandSchema.safeParse(request).data;
    // Terminal grants are consumed by the host byte bridge only, never returned as JSON.
    if (
      !command ||
      command.action === 'computer' ||
      command.action === 'terminal' ||
      command.action === 'receipt.check'
    )
      throw new AgentError(
        'MAR_AGENT_TOOL_INPUT_INVALID',
        'Invalid marctl command. Use marctl --help.'
      );
    if (
      command.action === 'questions' ||
      command.action === 'question.answer' ||
      command.action === 'approval.show' ||
      command.action === 'approval.decide'
    ) {
      const key = (kind: string, runId: string, id: string) =>
        JSON.stringify([kind, command.nodeId, command.workspaceId, command.sessionId, runId, id]);
      const inspect = (id: string) => {
        if (!attempts.has(id)) attempts.set(id, 'inspected');
      };
      let answerKey: string | undefined;
      if (command.action === 'question.answer' || command.action === 'approval.decide') {
        const question = command.action === 'question.answer';
        const id = question
          ? key('question', command.runId, command.requestId)
          : key('approval', command.runId, command.approvalId);
        const state = attempts.get(id);
        if (state !== 'inspected')
          throw new AgentError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            state === 'attempted'
              ? 'Decision already attempted. Check work history instead of retrying.'
              : question
                ? 'Inspect this request with agents view --questions first.'
                : 'Inspect this pending approval with agents approval show first.'
          );
        // Losing the response does not mean that the target did not execute the write.
        if (question) answerKey = id;
        attempts.set(id, 'attempted');
      }
      let result: unknown;
      try {
        result = await invoke(command, signal);
      } catch (error) {
        // Only a structured validation rejection establishes that no answer was consumed.
        if (answerKey && error instanceof AgentError && error.code === 'USER_INPUT_INVALID')
          attempts.set(answerKey, 'inspected');
        throw error;
      }
      if (command.action === 'approval.show')
        inspect(key('approval', command.runId, command.approvalId));
      if (command.action === 'questions') {
        const page = z
          .object({
            workspaceId: z.literal(command.workspaceId),
            sessionId: z.literal(command.sessionId),
            runId: z.string(),
            requests: z.array(z.object({ requestId: z.string() }))
          })
          .safeParse(result).data;
        if (page) for (const r of page.requests) inspect(key('question', page.runId, r.requestId));
      }
      return JSON.stringify(result);
    }
    return JSON.stringify(await invoke(command, signal));
  };
}
