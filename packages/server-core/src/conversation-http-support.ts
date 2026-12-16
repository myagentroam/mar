import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { isAllowedOrigin } from './auth.js';
import {
  protectedAdmin,
  validCsrf,
  type SessionLookup,
  type CurrentUserSession
} from './session.js';
import { sendError } from './http-errors.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import type { ConversationNodeControl } from './conversation-contracts.js';
export function requestConversationNode(
  nodeControl: Pick<ConversationNodeControl, 'requestConversationNode'>,
  actor: UserNodeAuthorization,
  nodeId: string,
  operation: string,
  data: unknown,
  timeoutMs?: number
): Promise<unknown> {
  return nodeControl.requestConversationNode(
    nodeId,
    operation,
    data,
    {
      userId: actor.userId,
      sessionHash: actor.sessionHash,
      ...(actor.preparedExecution === undefined
        ? {}
        : { preparedExecution: actor.preparedExecution })
    },
    timeoutMs
  );
}

export function writableActor(
  database: SessionLookup,
  request: FastifyRequest,
  reply: FastifyReply,
  publicOrigin: string | undefined
): CurrentUserSession | undefined {
  if (!isAllowedOrigin(request, publicOrigin)) {
    void sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    return undefined;
  }
  const actor = protectedAdmin(database, request, reply);
  if (actor === undefined) return undefined;
  if (!validCsrf(request, actor)) {
    void sendError(reply, 403, 'CSRF_INVALID');
    return undefined;
  }
  return actor;
}

export function parseBodyWithPath<T>(
  schema: ZodType<T, import('zod').ZodTypeDef, unknown>,
  raw: unknown,
  pathFields: Readonly<Record<string, string>>
): T {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('CONVERSATION_INPUT_INVALID');
  if (Object.keys(pathFields).some((key) => Object.hasOwn(raw, key)))
    throw new Error('CONVERSATION_INPUT_INVALID');
  return parsePublic(schema, { ...raw, ...pathFields });
}

export function parsePublic<T>(
  schema: ZodType<T, import('zod').ZodTypeDef, unknown>,
  raw: unknown
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('CONVERSATION_INPUT_INVALID');
  return parsed.data;
}
