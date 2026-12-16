import {
  createEnvelope,
  executionPrepareResponseSchema,
  executionPrepareRequestSchema,
  automationPrepareSchema,
  automationBeginSchema,
  automationSessionPinCheckSchema,
  automationSessionPinStatusSchema,
  scopedAutomationToolSchema,
  automationToolResponseSchema,
  type AutomationPrepare,
  type ExecutionPrepareRequest,
  type NodeEnvelope,
  type ExecutionPrepareResponse
} from '@myagentroam/protocol';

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
  #sessionPin = false;
  #conversation = false;
  supportsConversation() {
    return this.#connected && this.#conversation;
  }

  constructor(private readonly send: (envelope: NodeEnvelope) => void) {}

  connected(): void {
    this.disconnected();
    this.#connected = true;
  }

  setFeatures(payload: unknown): void {
    this.#conversation =
      (payload as { conversationAutomation?: { apiVersion?: unknown } } | null)
        ?.conversationAutomation?.apiVersion === 1;
    this.#sessionPin =
      (payload as { automationSessionPin?: { apiVersion?: unknown } } | null)?.automationSessionPin
        ?.apiVersion === 1;
  }

  disconnected(): void {
    this.#connected = false;
    this.#sessionPin = false;
    this.#conversation = false;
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
      envelope.type !== 'automation.tool.call.response' &&
      envelope.type !== 'automation.conversation.cleanup.response' &&
      envelope.type !== 'automation.session.pin.status.response' &&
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

  canCleanConversation(conversationId: string): Promise<boolean> {
    return this.exchange(
      'automation.conversation.cleanup',
      { conversationId },
      'SCHEDULE',
      (payload) => {
        const response = automationSessionPinStatusSchema.parse(payload);
        return 'allowed' in response && response.allowed;
      }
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

  invokeAutomationTool(input: unknown, signal: AbortSignal) {
    return this.exchange(
      'automation.tool.call',
      scopedAutomationToolSchema.parse(input),
      'SCHEDULE',
      (payload) => {
        const parsed = automationToolResponseSchema.safeParse(payload);
        if (!parsed.success) throw new Error('SCHEDULE_TOOL_RESPONSE_INVALID');
        if ('error' in parsed.data) throw new Error(parsed.data.error.code);
        return parsed.data.result;
      },
      signal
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
    decode: (payload: unknown) => T,
    signal?: AbortSignal
  ): Promise<T> {
    if (!this.#connected || this.#closed)
      return Promise.reject(new Error(`${prefix}_SERVER_UNAVAILABLE`));
    if (signal?.aborted) return Promise.reject(signal.reason);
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
      const abort = () => settle(() => reject(signal?.reason));
      const timer = setTimeout(
        () => settle(() => reject(new Error(`${prefix}_AUTH_TIMEOUT`))),
        15_000
      );
      timer.unref();
      this.#pending.set(envelope.id, {
        generation: this.#generation,
        responseType: `${type}.response`,
        prefix,
        timer,
        receive: (payload) =>
          settle(() => {
            try {
              resolve(decode(payload));
            } catch (error) {
              reject(error);
            }
          }),
        reject: (error) => settle(() => reject(error))
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.send(envelope);
      } catch {
        settle(() => reject(new Error(`${prefix}_SERVER_UNAVAILABLE`)));
      }
    });
  }
}
