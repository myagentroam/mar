import type { MiniAppToolRequest } from '@myagentroam/protocol';
import { z } from 'zod';
import { AgentError } from '@myagentroam/agent';
import type { ConversationCleanupCandidate } from '@myagentroam/protocol';
import {
  createEnvelope,
  temporaryEnvironmentRequestSchema,
  type TemporaryEnvironmentRequest,
  executionPrepareResponseSchema,
  executionPrepareRequestSchema,
  publicErrorMessage,
  personalAgentReadOnly,
  personalAgentResponseSchema,
  automationPrepareSchema,
  automationBeginSchema,
  automationSessionPinCheckSchema,
  conversationRetentionResultSchema,
  automationSessionPinStatusSchema,
  scopedAutomationToolSchema,
  automationToolResponseSchema,
  type AutomationPrepare,
  type ExecutionPrepareRequest,
  type NodeEnvelope,
  type ExecutionPrepareResponse
} from '@myagentroam/protocol';

function unconfirmedDecision(requestId: string) {
  return new AgentError(
    'APPROVAL_DECISION_OUTCOME_UNKNOWN',
    publicErrorMessage('APPROVAL_DECISION_OUTCOME_UNKNOWN'),
    { details: { requestId } }
  );
}

// Server-generated task IDs must be usable by the subsequent get/update commands.
const createdTaskId = z.uuid();

function scheduleCreationNotSent() {
  return new AgentError(
    'SCHEDULE_SERVER_UNAVAILABLE',
    'The server is unavailable. The task creation request was not sent.'
  );
}

function unconfirmedScheduleCreation(requestId: string) {
  return new AgentError(
    'SCHEDULE_OUTCOME_UNKNOWN',
    `The task may already exist. List tasks in this conversation before retrying. Request ID: ${requestId}`,
    { details: { requestId } }
  );
}

interface Pending {
  readonly generation: number;
  readonly responseType: string;
  readonly prefix: string;
  readonly receive: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export class RunAuthorizationControl {
  readonly #pending = new Map<string, Pending>();
  #generation = 0;
  #connected = false;
  #closed = false;
  #temporaryEnvironment = false;
  #sessionPin = false;
  #conversation = false;
  #miniApps = false;
  miniAppChanged() {
    if (this.supportsMiniApps()) this.send(createEnvelope('miniApp.delivery.changed', {}));
  }
  supportsMiniApps() {
    return this.#connected && this.#miniApps;
  }
  supportsConversation() {
    return this.#connected && this.#conversation;
  }

  constructor(private readonly send: (envelope: NodeEnvelope) => boolean) {}

  connected(): void {
    this.disconnected();
    this.#connected = true;
  }

  setFeatures(payload: unknown): void {
    this.#miniApps =
      (payload as { miniApps?: { apiVersion?: unknown } } | null)?.miniApps?.apiVersion === 1;
    this.#temporaryEnvironment =
      (payload as { temporaryEnvironment?: { apiVersion?: unknown } } | null)?.temporaryEnvironment
        ?.apiVersion === 1;
    this.#conversation =
      (payload as { conversationAutomation?: { apiVersion?: unknown } } | null)
        ?.conversationAutomation?.apiVersion === 1;
    this.#sessionPin =
      (payload as { automationSessionPin?: { apiVersion?: unknown } } | null)?.automationSessionPin
        ?.apiVersion === 1;
  }

  disconnected(): void {
    this.#connected = false;
    this.#temporaryEnvironment = false;
    this.#sessionPin = false;
    this.#conversation = false;
    this.#miniApps = false;
    this.#generation++;
    for (const pending of [...this.#pending.values()])
      pending.reject(new Error(`${pending.prefix}_SERVER_UNAVAILABLE`));
  }

  close(): void {
    this.#closed = true;
    this.disconnected();
  }

  handle(envelope: NodeEnvelope): boolean {
    if (
      envelope.type !== 'automation.execution.prepare.response' &&
      envelope.type !== 'automation.execution.begin.response' &&
      envelope.type !== 'work.signal.response' &&
      envelope.type !== 'work.approval.register.response' &&
      envelope.type !== 'personal-agent.call.response' &&
      envelope.type !== 'miniApp.tool.call.response' &&
      envelope.type !== 'automation.tool.call.response' &&
      envelope.type !== 'automation.conversation.cleanup.response' &&
      envelope.type !== 'automation.session.pin.status.response' &&
      envelope.type !== 'execution.temporary-environment.response' &&
      envelope.type !== 'execution.prepare.response'
    )
      return false;
    const pending =
      envelope.replyTo === undefined ? undefined : this.#pending.get(envelope.replyTo);
    if (
      pending === undefined ||
      pending.generation !== this.#generation ||
      pending.responseType !== envelope.type
    )
      return true;
    pending.receive(envelope.payload);
    return true;
  }

  async temporaryEnvironment(request: TemporaryEnvironmentRequest) {
    if (!this.#temporaryEnvironment) return undefined;
    const context = await this.request(
      'execution.temporary-environment',
      temporaryEnvironmentRequestSchema.parse(request),
      'TEMPORARY_ENVIRONMENT'
    );
    return context.secretEnvironment;
  }
  prepare(
    request: ExecutionPrepareRequest
  ): Promise<Extract<ExecutionPrepareResponse, { context: unknown }>['context']> {
    return this.request(
      'execution.prepare',
      executionPrepareRequestSchema.parse(request),
      'EXECUTION'
    );
  }

  prepareAutomation(request: AutomationPrepare, signal: AbortSignal) {
    return this.request(
      'automation.execution.prepare',
      automationPrepareSchema.parse(request),
      'SCHEDULE',
      signal
    );
  }

  async beginAutomation(executionId: string, signal: AbortSignal): Promise<void> {
    await this.request(
      'automation.execution.begin',
      automationBeginSchema.parse({ executionId }),
      'SCHEDULE',
      signal
    );
  }

  allowedConversationCleanup(candidates: ConversationCleanupCandidate[]): Promise<string[]> {
    return this.exchange(
      'automation.conversation.cleanup',
      { candidates },
      'SCHEDULE',
      (payload) => conversationRetentionResultSchema.parse(payload).allowedIds
    );
  }

  checkSessionPin(workspaceId: string, sessionId: string, receiptId?: string): Promise<boolean> {
    if (receiptId === undefined && !this.#sessionPin) return Promise.resolve(true);
    return this.exchange(
      'automation.session.pin.status',
      automationSessionPinCheckSchema.parse({ workspaceId, sessionId, receiptId }),
      'SCHEDULE',
      (payload) => {
        const parsed = automationSessionPinStatusSchema.safeParse(payload);
        if (!parsed.success) throw new Error('SCHEDULE_DISPATCH_INVALID');
        if ('error' in parsed.data) throw new Error(parsed.data.error.code);
        return parsed.data.allowed;
      }
    );
  }

  workSignal: import('./work-signals.js').WorkTransport = (type, data) =>
    this.exchange(type, data, 'WORK_SIGNAL', (payload) => {
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('accepted' in payload) ||
        payload.accepted !== true
      )
        throw new Error('NODE_RESPONSE_INVALID');
      return payload;
    });

  invokePersonalAgent(
    input: import('@myagentroam/protocol').PersonalAgentRequest,
    signal: AbortSignal
  ) {
    const { command } = input;
    const writing = command.action === 'approval.decide';
    const remoteWrite = command.action === 'terminal' || command.action === 'question.answer';
    const missing = writing
      ? unconfirmedDecision
      : personalAgentReadOnly(command) || command.action === 'approval.show'
        ? undefined
        : (requestId: string) =>
            new AgentError(
              remoteWrite ? 'REMOTE_OPERATION_OUTCOME_UNKNOWN' : 'MESSAGE_INPUT_NOT_CONFIRMED',
              remoteWrite
                ? publicErrorMessage('REMOTE_OPERATION_OUTCOME_UNKNOWN')
                : 'The operation could not be confirmed. Check the target before retrying.',
              { details: { requestId } }
            );
    return this.exchange(
      'personal-agent.call',
      input,
      'PERSONAL_AGENT',
      (payload, requestId) => {
        const parsed = personalAgentResponseSchema.safeParse(payload);
        if (!parsed.success) {
          if (missing) throw missing(requestId);
          throw new AgentError('NODE_RESPONSE_INVALID', 'Invalid Personal Agent response.', {
            details: { requestId }
          });
        }
        if (parsed.data.error) {
          const { code, message, ...details } = parsed.data.error;
          throw new AgentError(code, message, { details: { ...details, requestId } });
        }
        const { result } = parsed.data;
        if (!writing) return result;
        const { sessionId, runId, approvalId } = command;
        const decision = command.decision === 'approve' ? 'APPROVED' : 'REJECTED';
        if (
          result.sessionId !== sessionId ||
          result.runId !== runId ||
          result.approvalId !== approvalId ||
          result.decision !== decision
        )
          throw unconfirmedDecision(requestId);
        return { sessionId, runId, approvalId, decision };
      },
      signal,
      missing
    );
  }

  invokeMiniAppTool(input: MiniAppToolRequest, signal: AbortSignal, origin?: string) {
    if (!this.supportsMiniApps()) throw Error('APP_SERVER_UNAVAILABLE');
    return this.exchange(
      'miniApp.tool.call',
      input,
      'APP',
      (payload, requestId) => {
        const reply = z
          .union([
            z.object({ result: z.record(z.string(), z.unknown()) }),
            z.object({
              error: z.object({
                code: z.string(),
                message: z.string(),
                parameters: z
                  .object({
                    currentRevision: z.coerce.number().int().safe().nonnegative().optional(),
                    draftSnapshotId: z.string().uuid().optional(),
                    publishedSnapshotId: z
                      .union([z.string().uuid(), z.literal('').transform(() => null)])
                      .optional()
                  })
                  .optional()
              })
            })
          ])
          .parse(payload);
        if ('error' in reply)
          throw new AgentError(reply.error.code, reply.error.message, {
            details: { ...reply.error.parameters, requestId }
          });
        if (input.command.action === 'preview') {
          const path = reply.result['url'];
          // Only the connected Node knows which origin its own browser can reach.
          const prefix = `/apps/${input.command.appId}/snapshots/${input.command.snapshotId}/#preview=`;
          if (!origin || typeof path !== 'string' || !path.startsWith(prefix))
            throw new AgentError('NODE_RESPONSE_INVALID', 'Invalid Mini App preview address.');
          return { ...reply.result, url: origin + path };
        }
        return reply.result;
      },
      signal,
      (requestId) =>
        new AgentError(
          'APP_OUTCOME_UNKNOWN',
          'The Mini App operation could not be confirmed. Read current state before retrying.',
          { details: { requestId } }
        )
    );
  }

  invokeAutomationTool(input: unknown, signal: AbortSignal) {
    const request = scopedAutomationToolSchema.parse(input);
    const creating = request.command.action === 'create';
    const missing = creating ? unconfirmedScheduleCreation : undefined;
    return this.exchange(
      'automation.tool.call',
      request,
      'SCHEDULE',
      (payload, requestId) => {
        const parsed = automationToolResponseSchema.safeParse(payload);
        if (!parsed.success) {
          if (missing) throw missing(requestId);
          throw new Error('SCHEDULE_TOOL_RESPONSE_INVALID');
        }
        if ('error' in parsed.data) {
          const { code, message } = parsed.data.error;
          if (missing && !code.trim()) throw missing(requestId);
          // Hosted tools report SDK diagnostics; Workspace MCP retains its code-only contract.
          if ('conversationId' in request)
            throw new AgentError(code, message, { details: { requestId } });
          throw new Error(code);
        }
        if (missing && !createdTaskId.safeParse(parsed.data.result['taskId']).success)
          throw missing(requestId);
        return parsed.data.result;
      },
      signal,
      missing,
      {
        cancellationLosesReceipt: creating,
        ...(creating && 'conversationId' in request ? { notSent: scheduleCreationNotSent } : {})
      }
    );
  }

  private request(
    type: string,
    request: unknown,
    prefix: string,
    signal?: AbortSignal
  ): Promise<Extract<ExecutionPrepareResponse, { context: unknown }>['context']> {
    return this.exchange(
      type,
      request,
      prefix,
      (payload) => {
        const parsed = executionPrepareResponseSchema.safeParse(payload);
        if (!parsed.success) throw new Error(`${prefix}_AUTH_RESPONSE_INVALID`);
        if ('error' in parsed.data) throw new Error(parsed.data.error.code);
        return parsed.data.context;
      },
      signal
    );
  }

  private exchange<T>(
    type: string,
    request: unknown,
    prefix: string,
    decode: (payload: unknown, requestId: string) => T,
    signal?: AbortSignal,
    missingReceipt?: (requestId: string) => Error,
    {
      notSent = () => new Error(`${prefix}_SERVER_UNAVAILABLE`),
      cancellationLosesReceipt = false
    }: {
      notSent?: () => Error;
      cancellationLosesReceipt?: boolean;
    } = {}
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.#connected || this.#closed) return Promise.reject(notSent());
    const envelope = createEnvelope(type, request);
    return new Promise((resolve, reject) => {
      const settle = (action: () => void) => {
        const pending = this.#pending.get(envelope.id);
        if (pending === undefined) return;
        this.#pending.delete(envelope.id);
        clearTimeout(pending.timer);
        signal?.removeEventListener('abort', abort);
        action();
      };
      // Only an outstanding request may have taken effect; preflight failures remain definite.
      const lost = (error: Error) => settle(() => reject(missingReceipt?.(envelope.id) ?? error));
      const abort = () =>
        cancellationLosesReceipt ? lost(signal?.reason) : settle(() => reject(signal?.reason));
      const timer = setTimeout(() => lost(new Error(`${prefix}_AUTH_TIMEOUT`)), 15000);
      timer.unref();
      this.#pending.set(envelope.id, {
        generation: this.#generation,
        responseType: `${type}.response`,
        prefix,
        timer,
        receive: (payload) =>
          settle(() => {
            try {
              resolve(decode(payload, envelope.id));
            } catch (error) {
              reject(error);
            }
          }),
        reject: lost
      });
      let accepted = false;
      try {
        accepted = this.send(envelope);
      } catch {
        // A synchronous refusal or exception means the channel did not accept the request.
      }
      // The channel can synchronously cancel or settle while accepting the request.
      if (!accepted) return settle(() => reject(notSent()));
      if (!this.#pending.has(envelope.id)) return;
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }
}
