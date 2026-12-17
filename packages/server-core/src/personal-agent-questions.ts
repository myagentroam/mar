import { z } from 'zod';
import type { PersonalAgentCommand } from '@myagentroam/protocol';
import { NodeRequestError } from './node-request-error.js';

const questionSchema = z.object({
  id: z.string().min(1).max(128),
  prompt: z.string().max(5000),
  input: z.enum(['SINGLE_SELECT', 'MULTI_SELECT', 'SHORT_TEXT']),
  options: z.array(
    z.object({
      value: z.string().max(500),
      label: z.string().max(500),
      description: z.string().max(1000).nullable()
    })
  ),
  allowOther: z.boolean(),
  multiSelect: z.boolean().optional()
});

export const personalAgentQuestionsResponseSchema = z.object({
  view: z.literal('questions'),
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1).nullable(),
  requests: z.array(
    z.object({
      requestId: z.string().min(1).max(128),
      itemId: z.string().min(1).max(128),
      questions: z.array(questionSchema).min(1)
    })
  )
});
export type PersonalAgentQuestionsResponse = z.infer<typeof personalAgentQuestionsResponseSchema>;

const answerReceiptSchema = z.object({ accepted: z.literal(true) });
export type PersonalAgentQuestionAnswerReceipt = z.infer<typeof answerReceiptSchema>;
export type PersonalAgentQuestionsCommand = Extract<
  PersonalAgentCommand,
  { action: 'questions' | 'question.answer' }
>;

export type PersonalAgentQuestionCall = (
  operation: string,
  data: Record<string, unknown>
) => Promise<unknown>;

/** Routes PA question operations to Node and returns only the bounded public projection. */
export async function personalAgentQuestions(
  command: PersonalAgentQuestionsCommand,
  call: PersonalAgentQuestionCall,
  attention?: { runId: string; id: string }
): Promise<PersonalAgentQuestionsResponse | PersonalAgentQuestionAnswerReceipt> {
  const expectedItemId = attention?.id;
  if (expectedItemId !== undefined && (expectedItemId.length === 0 || expectedItemId.length > 128))
    throw new Error('USER_INPUT_INVALID');
  if (command.action === 'questions') {
    const raw = await call('session.get', {
      workspaceId: command.workspaceId,
      sessionId: command.sessionId,
      view: 'questions'
    });
    const parsed = personalAgentQuestionsResponseSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.workspaceId !== command.workspaceId ||
      parsed.data.sessionId !== command.sessionId ||
      (parsed.data.requests.length > 0 && parsed.data.runId === null)
    )
      throw new Error('NODE_RESPONSE_INVALID');
    const requestIds = new Set<string>();
    const itemIds = new Set<string>();
    for (const request of parsed.data.requests) {
      if (requestIds.has(request.requestId) || itemIds.has(request.itemId))
        throw new Error('NODE_RESPONSE_INVALID');
      requestIds.add(request.requestId);
      itemIds.add(request.itemId);
      const questionIds = new Set<string>();
      for (const question of request.questions) {
        if (questionIds.has(question.id)) throw new Error('NODE_RESPONSE_INVALID');
        questionIds.add(question.id);
      }
    }
    return attention === undefined
      ? parsed.data
      : {
          ...parsed.data,
          requests:
            parsed.data.runId === attention.runId
              ? parsed.data.requests.filter((request) => request.itemId === attention.id)
              : []
        };
  }

  if (command.action !== 'question.answer') throw new Error('PERSONAL_AGENT_COMMAND_UNSUPPORTED');
  const raw = await call('run.user-input.respond', {
    workspaceId: command.workspaceId,
    sessionId: command.sessionId,
    runId: command.runId,
    requestId: command.requestId,
    answers: command.answers,
    ...(expectedItemId === undefined ? {} : { expectedItemId })
  }).catch((error: unknown) => {
    if (error instanceof NodeRequestError)
      throw error.unconfirmedWrite('REMOTE_OPERATION_OUTCOME_UNKNOWN');
    throw error;
  });
  const receipt = answerReceiptSchema.safeParse(raw);
  if (!receipt.success) throw new Error('REMOTE_OPERATION_OUTCOME_UNKNOWN');
  return receipt.data;
}
