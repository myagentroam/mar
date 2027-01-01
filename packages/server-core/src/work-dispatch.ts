import { watchReceipt, type PersonalAgentWake } from './personal-agent-wake.js';
import type { PersonalAgentCommand, WorkOrigin } from '@myagentroam/protocol';
import { z } from 'zod';
import type { DelegatedWork } from '@myagentroam/protocol';
import { definiteNodeRejection, NodeRequestError } from './node-request-error.js';

const id = z.string().min(1).max(160);
const receipt = z.object({
  delivery: z.enum(['STARTED', 'QUEUED', 'ACCEPTED']),
  queueItemId: id.optional(),
  run: z.object({ id }).nullish(),
  idempotent: z.boolean().optional()
});

export type ReceiptRequest = {
  command: Extract<PersonalAgentCommand, { action: 'start' | 'send' }>;
  origin: WorkOrigin;
  wake: PersonalAgentWake;
};
const accepted = z.object({
  agentId: id,
  message: z.object({ status: z.literal('accepted'), result: receipt })
});
const created = z.object({ agentId: id, start: receipt.extend({ clientMessageId: z.string() }) });

/** Check the original input before either auditing acceptance or binding a watch. */
export function confirmedStart(raw: unknown, clientMessageId: unknown) {
  const parsed = created.safeParse(raw);
  if (!parsed.success || parsed.data.start.clientMessageId !== clientMessageId)
    throw Error('MESSAGE_INPUT_NOT_CONFIRMED');
  return parsed.data;
}

/** Decorate one prepared Network dispatch. A lost or malformed reply cannot prove rejection. */
export async function dispatchWithReceipt(
  { command, origin, wake }: ReceiptRequest,
  dispatch: (
    binding?: DelegatedWork['binding']
  ) => Promise<{ result: unknown; started: ReturnType<typeof confirmedStart> | undefined }>
) {
  const { workspaceId, nodeId, clientMessageId } = command;
  const target = {
    origin,
    workspaceId,
    clientMessageId,
    ...(command.action === 'send' ? { sessionId: command.sessionId } : { started: true }),
    ...(command.reason ? { reason: command.reason } : {})
  };
  const binding = command.wake ? await wake.register(nodeId, target) : undefined;
  if (binding && !binding.created)
    return { clientMessageId, ...watchReceipt(binding), duplicate: true };
  let response: Awaited<ReturnType<typeof dispatch>>;
  try {
    response = await dispatch(
      binding ? { notifyId: binding.notifyId, expiresAt: binding.expiresAt } : undefined
    );
  } catch (error) {
    const rejected = definiteNodeRejection(error);
    if (binding && rejected && rejected !== 'MESSAGE_INPUT_NOT_CONFIRMED')
      await wake.subscriptions.cancel(origin.userId, binding.notifyId);
    if (error instanceof NodeRequestError) throw error;
    if (!rejected) throw Error('MESSAGE_INPUT_NOT_CONFIRMED');
    throw error;
  }
  let sessionId: string;
  let result: z.infer<typeof receipt>;
  if (command.action === 'start') {
    if (!response.started) throw Error('MESSAGE_INPUT_NOT_CONFIRMED');
    sessionId = response.started.agentId;
    result = response.started.start;
  } else {
    const parsed = accepted.safeParse(response.result);
    if (!parsed.success || parsed.data.agentId !== command.sessionId)
      throw Error('MESSAGE_INPUT_NOT_CONFIRMED');
    sessionId = command.sessionId;
    result = parsed.data.message.result;
  }
  if (binding && result.idempotent) {
    await wake.subscriptions.cancel(origin.userId, binding.notifyId);
    throw Error('RUN_STATE_CONFLICT');
  }
  const { run, ...publicResult } = result;
  try {
    const watch = binding ? await wake.bind(binding, nodeId, { ...target, sessionId }) : undefined;
    return {
      workspaceId,
      sessionId,
      clientMessageId,
      ...watch,
      ...publicResult,
      ...(run && result.delivery !== 'QUEUED' ? { runId: run.id } : {})
    };
  } catch {
    throw Error('MESSAGE_INPUT_NOT_CONFIRMED');
  }
}
