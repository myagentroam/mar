import { prepareRunnerProfileContext } from './runner-profile-context.js';
import { randomUUID } from 'node:crypto';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import type {
  SessionRunNodeControl,
  ProcessSecretResolver,
  PersonalInstructionReader,
  MarAgentModelService,
  MarAgentRuntimeModelService
} from './session-run-contracts.js';
import type { MarctlServerUrlForNode, MarctlUserCredentials } from './marctl-user-credentials.js';
import type { PreparedExecution } from '@myagentroam/protocol';
import {
  preparedSessionResources,
  prepareSessionExecutionContext
} from './session-execution-context.js';
import {
  recordSharedConversationAudit,
  sharedConversationFailureResult,
  type ConversationAuditObserver
} from './conversation-audit.js';
import { safeErrorCode } from './http-errors.js';
import { NodeRequestError } from './node-request-error.js';

// Allow history replacement and reader drain to finish without extending admission grants.
export const SESSION_HISTORY_MUTATION_TIMEOUT_MS = 60_000;

export interface SessionExecutionContext {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly user: Pick<UserNodeAuthorization, 'userId' | 'sessionHash' | 'marctlCaller'> & {
    readonly username?: string;
    readonly channel?: boolean;
    readonly scheduled?: boolean;
    readonly marctlExpiresAt?: number;
  };
}

export interface SessionInputContext extends SessionExecutionContext {
  readonly sessionId: string;
}

type SessionControlContext = Omit<SessionInputContext, 'workspaceId'> & {
  readonly workspaceId?: string;
};

/** Server-validated caller metadata, never merged from a browser body. */
export interface SessionExecutionOrigin {
  readonly delegatedWork?: import('@myagentroam/protocol').DelegatedWork;
  readonly marctlOrigin?: { readonly sessionId?: string; readonly name?: string };
  readonly suppressNotifications?: boolean;
}

export interface SessionStartInput {
  readonly runner: string;
  readonly cwd: string;
  readonly clientMessageId: string;
  readonly content: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly access?: string;
  readonly title?: string;
  readonly customTitle?: string;
  readonly parentSessionId?: string;
  readonly attachments?: SessionMessageInput['attachments'];
  readonly attachmentIds?: readonly string[];
  readonly deferredCommands?: readonly { readonly commandId: string; readonly input: string }[];
  readonly computerUse?: boolean;
}

export interface SessionMessageInput {
  readonly clientMessageId: string;
  readonly content: string;
  readonly attachments?: readonly {
    readonly name: string;
    readonly mime: string;
    readonly dataBase64: string;
  }[];
  readonly attachmentIds?: readonly string[];
  readonly deliveryIntent?: 'SEND' | 'QUEUE' | 'REPLACE_CURRENT';
  readonly modelId?: string;
  readonly computerUse?: boolean;
}

interface Options {
  readonly nodeControl: Pick<SessionRunNodeControl, 'requestNode'>;
  readonly secrets: ProcessSecretResolver;
  readonly userCredentials?: MarctlUserCredentials;
  readonly personalInstructions?: PersonalInstructionReader;
  readonly marAgentModels?: MarAgentModelService;
  readonly marAgentRuntimeModels?: MarAgentRuntimeModelService;
  readonly searchBackendAvailable?: () => boolean;
  readonly intelligentUiEnabled?: (userId: number) => Promise<boolean>;
  readonly audits?: ConversationAuditObserver;
  /** Legacy Browser commands use Workspace only for preparation and authorization. */
  readonly commandWorkspaceInPayload?: boolean;
  readonly publicOrigin: string | undefined;
  readonly marctlServerUrlForNode?: MarctlServerUrlForNode;
}

function rethrowInputReceiptFailure(error: unknown): never {
  // Losing the reply does not reject the input. Preserve actual Node and admission rejections.
  if (
    error instanceof NodeRequestError &&
    error.source === 'transport' &&
    error.code !== 'NODE_REQUEST_TIMEOUT'
  )
    throw error.unconfirmedWrite('MESSAGE_INPUT_NOT_CONFIRMED');
  throw error;
}

/** Shared execution entry; the broker owns relay/authorization, Node owns input admission. */
export class SessionInputService {
  constructor(private readonly options: Options) {}

  profileContext({ nodeId, workspaceId, user }: SessionExecutionContext) {
    return prepareRunnerProfileContext({
      userId: user.userId,
      nodeId,
      workspaceId,
      secrets: this.options.secrets,
      ...(this.options.marAgentModels ? { models: this.options.marAgentModels } : {})
    });
  }

  async startSession(
    context: SessionExecutionContext,
    input: SessionStartInput,
    origin: SessionExecutionOrigin = {}
  ): Promise<unknown> {
    const { nodeId, workspaceId } = context;
    let result: unknown;
    try {
      // Node validates the requested access in the start operation itself.
      result = await this.options.nodeControl
        .requestNode(
          nodeId,
          'session.start',
          {
            ...input,
            workspaceId,
            ...this.originPayload(origin)
          },
          this.authorization(
            context,
            await this.prepareExecution(
              context,
              input.runner === 'mar-agent' ? input.modelId : undefined,
              this.options.intelligentUiEnabled,
              true,
              origin.delegatedWork,
              input.content
            )
          ),
          undefined
        )
        .catch(rethrowInputReceiptFailure);
    } catch (error) {
      await this.auditRejection(
        context,
        input.clientMessageId,
        { inputMode: 'NEW_SESSION' },
        error
      );
      throw error;
    }
    await this.auditAccepted(context, input, result);
    return result;
  }

  async submitMessage(
    context: SessionInputContext,
    message: SessionMessageInput,
    origin: SessionExecutionOrigin = {}
  ): Promise<unknown> {
    const { nodeId, workspaceId, sessionId } = context;
    const { nodeControl } = this.options;
    let result: unknown;
    try {
      const { modelId, ...messageInput } = message;
      const prepared = await this.prepareExecution(
        context,
        modelId,
        this.options.intelligentUiEnabled,
        true,
        origin.delegatedWork,
        message.content
      );
      if (prepared.environment?.MAR_CTL_USER_TOKEN && this.options.userCredentials) {
        // Send the usable credential with the input. Do not introduce a Node exchange or
        // assign an Execution ID here; Node binds this dispatch only if the input starts work.
        const bindingId = randomUUID();
        prepared.marctl = {
          bindingId,
          token: this.options.userCredentials.issue(
            context.user,
            { nodeId, workspaceId },
            { type: 'execution', sessionId, bindingId },
            context.user.marctlExpiresAt
          )
        };
      }
      result = await nodeControl
        .requestNode(
          nodeId,
          'session.message',
          {
            ...messageInput,
            sessionId,
            workspaceId,
            ...this.originPayload(origin)
          },
          this.authorization(context, prepared),
          undefined
        )
        .catch(rethrowInputReceiptFailure);
    } catch (error) {
      await this.auditRejection(
        context,
        message.clientMessageId,
        {
          sessionId,
          inputMode: message.deliveryIntent ?? 'SEND'
        },
        error
      );
      throw error;
    }
    await this.auditAccepted(context, message, result);
    return result;
  }

  interrupt(context: SessionControlContext): Promise<unknown> {
    return this.options.nodeControl.requestNode(
      context.nodeId,
      'session.interrupt',
      { sessionId: context.sessionId, ...this.workspaceScope(context.workspaceId) },
      this.authorization(context),
      undefined
    );
  }

  async executeCommand(
    context: SessionControlContext,
    input: { commandId: string; input: string; modelId?: string },
    origin: SessionExecutionOrigin = {}
  ): Promise<unknown> {
    return this.options.nodeControl.requestNode(
      context.nodeId,
      'session.command.execute',
      {
        sessionId: context.sessionId,
        ...(this.options.commandWorkspaceInPayload === false
          ? {}
          : this.workspaceScope(context.workspaceId)),
        commandId: input.commandId,
        input: input.input,
        ...this.originPayload(origin)
      },
      this.authorization(
        context,
        await this.prepareExecution(context, input.modelId, undefined, input.commandId === 'goal')
      ),
      input.commandId === 'prune' ? SESSION_HISTORY_MUTATION_TIMEOUT_MS : undefined
    );
  }

  private workspaceScope(workspaceId: string | undefined) {
    return workspaceId === undefined ? {} : { workspaceId };
  }

  private authorization(
    context: Pick<SessionControlContext, 'user' | 'workspaceId'>,
    preparedExecution?: PreparedExecution
  ) {
    return {
      userId: context.user.userId,
      sessionHash: context.user.sessionHash,
      ...(context.user.marctlCaller === undefined
        ? {}
        : { marctlCaller: context.user.marctlCaller }),
      ...(preparedExecution === undefined ? {} : { preparedExecution }),
      ...this.workspaceScope(context.workspaceId)
    };
  }

  private originPayload(origin: SessionExecutionOrigin) {
    return {
      ...(origin.marctlOrigin === undefined ? {} : { __marctlOrigin: origin.marctlOrigin }),
      ...(origin.suppressNotifications === undefined
        ? {}
        : { __suppressNotifications: origin.suppressNotifications })
    };
  }

  private async prepareExecution(
    context: Omit<SessionControlContext, 'sessionId'> & { readonly sessionId?: string },
    modelId: string | undefined,
    intelligentUiEnabled?: Options['intelligentUiEnabled'],
    connectorsEnabled = true,
    delegatedWork?: SessionExecutionOrigin['delegatedWork'],
    content?: string
  ): Promise<PreparedExecution> {
    const serverUrl =
      (await this.options.marctlServerUrlForNode?.(context.nodeId)) ?? this.options.publicOrigin;
    const prepared = await prepareSessionExecutionContext({
      user: context.user,
      nodeId: context.nodeId,
      workspaceId: context.workspaceId,
      secrets: this.options.secrets,
      credentials: this.options.userCredentials,
      instructions: this.options.personalInstructions,
      serverUrl,
      ...(this.options.searchBackendAvailable === undefined
        ? {}
        : { searchBackendAvailable: this.options.searchBackendAvailable() }),
      ...(modelId === undefined
        ? {}
        : {
            model: {
              ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
              selectedModelId: modelId,
              connectorsEnabled,
              ...(this.options.marAgentModels === undefined
                ? {}
                : { marAgentModels: this.options.marAgentModels }),
              ...(this.options.marAgentRuntimeModels === undefined
                ? {}
                : { marAgentRuntimeModels: this.options.marAgentRuntimeModels })
            }
          })
    });
    const resources = preparedSessionResources(prepared);
    if (
      content &&
      context.workspaceId &&
      !context.user.channel &&
      !context.user.scheduled &&
      !context.user.marctlCaller
    ) {
      const temporary = this.options.secrets.composerSecrets?.resolve(
        context.user.userId,
        { nodeId: context.nodeId, workspaceId: context.workspaceId },
        resources.environment ?? {},
        content
      );
      if (temporary) resources.temporarySecrets = temporary;
    }
    if (intelligentUiEnabled !== undefined) {
      // The authenticated account's decision is a snapshot for this submission, not user input.
      resources.dispatchHints = {
        ...resources.dispatchHints,
        intelligentUi: await intelligentUiEnabled(context.user.userId)
      };
    }
    if (delegatedWork) resources.dispatchHints = { ...resources.dispatchHints, delegatedWork };
    return resources;
  }

  private auditRejection(
    context: SessionExecutionContext,
    clientMessageId: string,
    receipt: {
      sessionId?: string;
      inputMode: 'NEW_SESSION' | 'SEND' | 'QUEUE' | 'REPLACE_CURRENT';
    },
    error: unknown
  ) {
    const errorCode = safeErrorCode(error);
    return recordSharedConversationAudit({
      audits: this.options.audits,
      eventType: 'shared_conversation_input_rejected',
      actorUserId: context.user.userId,
      nodeId: context.nodeId,
      workspaceId: context.workspaceId,
      clientMessageId,
      errorCode,
      result: sharedConversationFailureResult(errorCode),
      fallbackReceipt: receipt
    });
  }

  private auditAccepted(
    context: SessionExecutionContext,
    input: { clientMessageId: string; content: string },
    result: unknown
  ) {
    return recordSharedConversationAudit({
      audits: this.options.audits,
      eventType: 'shared_conversation_input_accepted',
      actorUserId: context.user.userId,
      nodeId: context.nodeId,
      workspaceId: context.workspaceId,
      clientMessageId: input.clientMessageId,
      userMessage: input.content,
      nodeResult: result
    });
  }
}
