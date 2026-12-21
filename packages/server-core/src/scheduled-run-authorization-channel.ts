import {
  executionPrepareRequestSchema,
  temporaryEnvironmentRequestSchema,
  type TemporaryEnvironmentRequest,
  type ExecutionPrepareRequest,
  type ExecutionPrepareResponse,
  type NodeEnvelope
} from '@myagentroam/protocol';
import type { ZodType } from 'zod';

export type ExecutionPreparer = (
  nodeId: string,
  request: ExecutionPrepareRequest
) => Promise<Extract<ExecutionPrepareResponse, { context: unknown }>['context']>;

interface AuthorizationInput<Request> {
  readonly nodeId: string;
  readonly envelope: NodeEnvelope;
  readonly isCurrentConnection: () => boolean;
  readonly authorize:
    ((nodeId: string, request: Request) => ReturnType<ExecutionPreparer>) | undefined;
  readonly respond: (payload: ExecutionPrepareResponse) => void;
}

export type TemporaryEnvironmentPreparer = (
  nodeId: string,
  request: TemporaryEnvironmentRequest
) => ReturnType<ExecutionPreparer>;
export async function resolveTemporaryEnvironment(
  input: AuthorizationInput<TemporaryEnvironmentRequest>
) {
  return resolveAuthorization(
    input,
    temporaryEnvironmentRequestSchema,
    'TEMPORARY_ENVIRONMENT',
    'temporary environment'
  );
}
export async function resolveExecutionPreparation(
  input: AuthorizationInput<ExecutionPrepareRequest>
): Promise<void> {
  return resolveAuthorization(input, executionPrepareRequestSchema, 'EXECUTION', 'execution');
}

async function resolveAuthorization<Request>(
  input: AuthorizationInput<Request>,
  schema: ZodType<Request>,
  prefix: string,
  description: string
): Promise<void> {
  const error = (code: string, message: string) => ({ error: { code, message } }) as const;
  if (!input.isCurrentConnection()) {
    input.respond(error(`${prefix}_SERVER_UNAVAILABLE`, 'The Node connection is no longer valid.'));
    return;
  }
  const parsed = schema.safeParse(input.envelope.payload);
  if (!parsed.success) {
    input.respond(
      error(`${prefix}_AUTH_REQUEST_INVALID`, `The ${description} request is invalid.`)
    );
    return;
  }
  if (input.authorize === undefined) {
    input.respond(error(`${prefix}_UNSUPPORTED`, `The ${description} is unavailable.`));
    return;
  }
  try {
    const context = await input.authorize(input.nodeId, parsed.data);
    input.respond(
      input.isCurrentConnection()
        ? { context }
        : error(`${prefix}_SERVER_UNAVAILABLE`, 'The Node connection is no longer valid.')
    );
  } catch (cause) {
    const code =
      cause instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/.test(cause.message)
        ? cause.message
        : `${prefix}_AUTH_DENIED`;
    input.respond(error(code, `The ${description} could not be authorized.`));
  }
}
