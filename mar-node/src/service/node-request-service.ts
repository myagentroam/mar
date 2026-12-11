import { projectPreparedExecution } from './node-prepared-execution.js';
import {
  automationDispatchSchema,
  automationFenceSchema,
  automationSessionPinSchema,
  isFileRelayOperation,
  preparedExecutionSchema,
  type AutomationDispatch,
  type AutomationSessionPinRequest,
  type NodeEnvelope
} from '@myagentroam/protocol';
import { nodeLog } from '../operational.js';
import { validUserAuthorization } from '../connection/authorization.js';
import { safePublicError } from '../util/safe-error.js';

interface NodeRequestServiceOptions {
  readonly nodeId: () => string | undefined;
  readonly databaseAvailable: () => boolean;
  readonly execute: (operation: string, data: unknown) => Promise<unknown>;
  readonly executeAutomation?: (
    dispatch: AutomationDispatch,
    signal: AbortSignal
  ) => Promise<unknown>;
  readonly fenceAutomation?: (executionId: string) => unknown;
  readonly pinAutomationSession?: (pin: AutomationSessionPinRequest) => Promise<void>;
  readonly resolveMarctlCaller?: (caller: unknown, userId: number, data: unknown) => unknown;
  readonly authorizeMarctlOperation?: (
    caller: unknown,
    operation: string,
    data: unknown,
    userId: number
  ) => Promise<void>;
  readonly send: (type: string, payload: unknown, replyTo?: string) => void;
}

/** Validates and executes the closed Admin-facing Node operation envelope. */
export class NodeRequestService {
  private readonly cancellableRequests = new Map<string, AbortController>();

  constructor(private readonly options: NodeRequestServiceOptions) {}

  cancelWait(requestId: string): void {
    this.cancellableRequests.get(requestId)?.abort();
  }

  disconnect(): void {
    for (const controller of this.cancellableRequests.values()) controller.abort();
    this.cancellableRequests.clear();
  }

  async handle(
    envelope: NodeEnvelope,
    fileReply?: NodeRequestServiceOptions['send']
  ): Promise<void> {
    const send = fileReply ?? this.options.send;
    const payload = envelope.payload as {
      operation?: unknown;
      data?: unknown;
      userAuthorization?: unknown;
    };
    if (
      !payload ||
      typeof payload.operation !== 'string' ||
      !this.options.databaseAvailable() ||
      isFileRelayOperation(payload.operation, payload.data) !== (fileReply !== undefined)
    ) {
      this.sendError(send, envelope.id, new Error('MESSAGE_INVALID'), 'MESSAGE_INVALID');
      return;
    }
    if (
      !validUserAuthorization(
        payload.userAuthorization,
        envelope,
        payload.operation,
        this.options.nodeId()
      )
    ) {
      this.sendError(
        send,
        envelope.id,
        new Error('USER_AUTHORIZATION_REQUIRED'),
        'USER_AUTHORIZATION_REQUIRED'
      );
      return;
    }
    const startedAt = performance.now();
    const cancellable =
      payload.operation === 'automation.execution.dispatch' ||
      (payload.operation === 'agent.network' &&
        payload.data !== null &&
        typeof payload.data === 'object' &&
        (payload.data as { action?: unknown }).action === 'wait');
    const controller = cancellable ? new AbortController() : undefined;
    if (controller) this.cancellableRequests.set(envelope.id, controller);
    try {
      if (payload.operation === 'automation.session.pin') {
        if (this.options.pinAutomationSession === undefined)
          throw new Error('OPERATION_UNSUPPORTED');
        await this.options.pinAutomationSession(automationSessionPinSchema.parse(payload.data));
        send('node.response', { result: null }, envelope.id);
        return;
      }
      if (payload.operation === 'automation.execution.fence') {
        const fence = automationFenceSchema.parse(payload.data);
        if (this.options.fenceAutomation === undefined) throw new Error('OPERATION_UNSUPPORTED');
        send(
          'node.response',
          { result: this.options.fenceAutomation(fence.executionId) },
          envelope.id
        );
        return;
      }
      if (payload.operation === 'automation.execution.dispatch') {
        const dispatch = automationDispatchSchema.safeParse(payload.data);
        if (
          !dispatch.success ||
          this.options.executeAutomation === undefined ||
          controller === undefined
        )
          throw new Error('SCHEDULE_DISPATCH_INVALID');
        const result = await this.options.executeAutomation(dispatch.data, controller.signal);
        send('node.response', { result }, envelope.id);
        return;
      }
      const authorization = payload.userAuthorization as {
        userId: number;
        marctlCaller?: unknown;
        preparedExecution?: unknown;
        sessionHash: string;
      };
      const marctlCaller =
        authorization.marctlCaller === undefined
          ? undefined
          : this.options.resolveMarctlCaller?.(
              authorization.marctlCaller,
              authorization.userId,
              payload.data
            );
      if (authorization.marctlCaller !== undefined && marctlCaller === undefined)
        throw new Error('MARCTL_EXECUTION_CREDENTIAL_INVALID');
      if (marctlCaller !== undefined) {
        if (!this.options.authorizeMarctlOperation)
          throw new Error('MARCTL_EXECUTION_CREDENTIAL_INVALID');
        await this.options.authorizeMarctlOperation(
          marctlCaller,
          payload.operation,
          payload.data,
          authorization.userId
        );
      }
      const prepared = preparedExecutionSchema
        .optional()
        .safeParse(authorization.preparedExecution);
      if (!prepared.success) throw new Error('MESSAGE_INVALID');
      const usageGrant = prepared.data?.usageGrant;
      const data =
        payload.data !== null && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (() => {
              const {
                __marctlCaller: _untrustedCaller,
                __usageGrant: _untrustedGrant,
                __marctlExecutionResources: _untrustedExecutionResources,
                __requestAbortSignal: _untrustedSignal,
                __browserUseEnabled: _untrustedBrowserUse,
                preparedExecution: _untrustedPreparation,
                ...input
              } = payload.data as Record<string, unknown>;
              return {
                ...projectPreparedExecution(
                  payload.operation as string,
                  input,
                  prepared.data,
                  marctlCaller
                ),
                __workspaceWatchSessionHash: authorization.sessionHash,
                __requestUserId: authorization.userId,
                ...(marctlCaller === undefined ? {} : { __marctlCaller: marctlCaller }),
                ...(usageGrant === undefined ? {} : { __usageGrant: usageGrant }),
                ...(controller === undefined ? {} : { __requestAbortSignal: controller.signal })
              };
            })()
          : payload.data;
      const result = await this.options.execute(payload.operation, data);
      send('node.response', { result }, envelope.id);
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs >= 250)
        nodeLog('node.operation.completed', {
          nodeId: this.options.nodeId(),
          operation: payload.operation,
          requestId: envelope.id,
          durationMs
        });
    } catch (error) {
      const failure = safePublicError(error, 'INTERNAL_ERROR');
      nodeLog('node.operation.failed', {
        nodeId: this.options.nodeId(),
        operation: payload.operation,
        requestId: envelope.id,
        durationMs: Math.round(performance.now() - startedAt),
        error: failure.code,
        ...(failure.details === undefined ? {} : { errorDetails: failure.details })
      });
      send('node.response', nodeResponseFailure(failure), envelope.id);
    } finally {
      if (controller && this.cancellableRequests.get(envelope.id) === controller)
        this.cancellableRequests.delete(envelope.id);
    }
  }

  private sendError(
    send: NodeRequestServiceOptions['send'],
    replyTo: string,
    error: unknown,
    fallback: string
  ): void {
    const failure = safePublicError(error, fallback);
    send('node.response', nodeResponseFailure(failure), replyTo);
  }
}

function nodeResponseFailure(failure: ReturnType<typeof safePublicError>): object {
  const { code, ...metadata } = failure;
  return { error: code, ...metadata };
}
