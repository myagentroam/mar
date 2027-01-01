import { registerConversationPreview } from './conversation-html-preview.js';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  parseImagePreviewQuery,
  sendImageResource,
  type ImagePreviewQuery,
  type ImageResourceResponse
} from './image-resource-response.js';
import {
  conversationFileProjectionSchema,
  toolResultResourceInputSchema,
  toolResultResourcePageSchema,
  conversationConfigUpdateInputSchema,
  conversationApprovalDecisionSchema,
  conversationTemplateSwitchInputSchema,
  conversationRuntimeTemplateSwitchResultSchema,
  conversationCreateInputSchema,
  conversationDeleteResultSchema,
  conversationDirectoryDeleteInputSchema,
  conversationDirectoryDeleteResultSchema,
  conversationFileDeleteInputSchema,
  conversationFileDeleteResultSchema,
  conversationFileReadInputSchema,
  conversationFileReadResultSchema,
  conversationFileStreamInputSchema,
  conversationFileSourceSchema,
  type ConversationFileSource,
  conversationHistoryInputSchema,
  conversationHistoryPageSchema,
  conversationIdInputSchema,
  conversationFilesInputSchema,
  conversationFilesSchema,
  conversationImageReadInputSchema,
  conversationMessageInputSchema,
  conversationQueueCommandSchema,
  conversationModelOptionsSchema,
  conversationRollbackInputSchema,
  conversationRuntimeSnapshotSchema,
  conversationUnwatchInputSchema,
  conversationUploadControlInputSchema,
  conversationUploadCreateInputSchema,
  conversationUploadPreflightInputSchema,
  conversationWatchInputSchema,
  type ConversationFileProjection,
  type ConversationFileStreamInput,
  type ConversationFileReadResult
} from '@myagentroam/protocol';
import type { CurrentUserSession, SessionLookup } from './session.js';
import type { ConversationNodeControl } from './conversation-contracts.js';
import type { ConversationTemplateService } from './conversation-template-service.js';
import {
  registerConversationDirectoryRoutes,
  type ConversationDirectory
} from './conversation-directory-routes.js';
import { displaySummary, presentConversationResponse } from './conversation-title.js';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import type { MarAgentRuntimeModelService } from './mar-agent-runtime-model-service.js';
import {
  fileContentChunks,
  fileContentType,
  parseHttpByteRange,
  sendFileContentHead,
  type FileContentChunk
} from './file-content-stream.js';
import { databaseError } from './domain-errors.js';
import { protectedAdmin } from './session.js';
import { safeErrorCode, sendError } from './http-errors.js';
import { parseBoundedInteger } from './workspace-http-support.js';
import {
  requestConversationNode,
  parseBodyWithPath,
  parsePublic,
  writableActor
} from './conversation-http-support.js';
import {
  authorizeExistingConversation,
  authorizeConversationBinding,
  assertConversationSnapshotIdentity,
  conversationOwnerSnapshot,
  conversationRuntimeModels,
  prepareConversationRuntimeResources,
  type ConversationProcessResources,
  prepareConversationMessageContext,
  prepareConversationWatchContext
} from './conversation-context.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';

/** Checks the conversation resource that permits a template-only browser to establish a carrier. */
export async function authorizeConversationRelayTarget(
  input: Pick<ConversationRouteDependencies, 'templates' | 'nodeControl'>,
  actor: UserNodeAuthorization,
  target: { readonly nodeId: string; readonly conversationId: string },
  browserTemplateId?: string
): Promise<string> {
  const { conversation, browser } = await conversationOwnerSnapshot(
    input.nodeControl,
    actor,
    target
  );
  if (
    browserTemplateId !== undefined &&
    (!browser || browserTemplateId !== conversation.templateId)
  )
    throw new Error('BROWSER_NOT_AUTHORIZED');
  return requireConversationTemplate(input, actor.userId, target.nodeId, conversation.templateId);
}

async function requireConversationTemplate(
  input: Pick<ConversationRouteDependencies, 'templates'>,
  userId: number,
  nodeId: string,
  templateId: string
): Promise<string> {
  const template = await input.templates.assertCanUse(userId, templateId);
  if (template.id !== templateId || template.nodeId !== nodeId)
    throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
  return template.id;
}

const EMPTY_BODY_SCHEMA = z.object({}).strict();
const HISTORY_QUERY_SCHEMA = z
  .object({
    limit: z.string().optional(),
    cursor: z.string().optional()
  })
  .strict();
const FILE_CONTENT_QUERY_SCHEMA = z
  .object({
    maxWidth: z.string().optional(),
    maxHeight: z.string().optional(),
    originalGif: z.literal('1').optional(),
    ts: z
      .string()
      .regex(/^\d{1,16}$/u)
      .optional(),
    revision: z
      .string()
      .regex(/^\d{1,16}-\d{1,16}$/u)
      .optional()
  })
  .strict();
const FILE_CONTENT_CHUNK_BYTES = 512 * 1024;
export type ConversationFileStreamTicket = {
  readonly nodeId: string;
  readonly user: UserNodeAuthorization;
  readonly templateId: string;
  readonly allowed: () => Promise<boolean>;
} & (
  | {
      readonly kind: 'conversation-file-upload';
      readonly conversationId: string;
      readonly uploadId: string;
    }
  | {
      readonly kind: 'conversation-file-download';
      readonly descriptor: ConversationFileStreamInput;
    }
);
const directFileSchema = z.strictObject({
  ticket: z.guid(),
  nodeId: z.string().min(1).max(512),
  connectionId: z.string().min(1).max(512),
  transportId: z.string().min(1).max(128),
  kind: z.enum(['conversation-file-upload', 'conversation-file-download'])
});
interface ConversationRouteDependencies extends ConversationProcessResources {
  readonly htmlPreviewOrigin?: { read(): Promise<string> };
  readonly directory: ConversationDirectory;
  readonly searchBackendAvailable?: () => boolean;
  readonly prepareMemory?: import('./memory/memory-runtime.js').MemoryRuntime['prepareContext'];
  readonly conversationInstructions?: (userId: number) => Promise<string>;
  readonly intelligentUiEnabled?: (userId: number) => Promise<boolean>;
  readonly app: FastifyInstance;
  readonly database: SessionLookup;
  readonly templates: ConversationTemplateService;
  readonly models: MarAgentModelService;
  readonly marAgentRuntimeModels?: MarAgentRuntimeModelService;
  readonly nodeControl: ConversationNodeControl;
  readonly directFiles?: {
    generation(
      user: UserNodeAuthorization,
      nodeId: string,
      conversationId: string
    ): Promise<string | undefined>;
    open(
      target: z.infer<typeof directFileSchema>,
      user: UserNodeAuthorization
    ): Promise<{ grant: string } | { available: false }> | { available: false };
    close(ticket: string, user: UserNodeAuthorization): void;
  };
  readonly issueFileStreamTicket?: (input: ConversationFileStreamTicket) => Promise<string>;
  readonly publicOrigin: string | undefined;
}

type ConversationFileContentChunk = FileContentChunk & ConversationFileReadResult;

// A request names one logical path or one opaque ID. Never merge query fields into an ID target.
function fileSource(params: { conversationId: string; fileId?: string }, path: unknown) {
  return parsePublic(conversationFileSourceSchema, {
    conversationId: params.conversationId,
    ...(params.fileId === undefined ? {} : { fileId: params.fileId }),
    ...(path === undefined ? {} : { path })
  });
}
function matchesSource(file: ConversationFileProjection, source: ConversationFileSource) {
  return (
    file.conversationId === source.conversationId &&
    ('path' in source
      ? file.logicalPath === source.path
      : file.id === source.fileId && file.logicalPath === undefined)
  );
}

export function registerConversationRoutes(input: ConversationRouteDependencies): void {
  if (input.htmlPreviewOrigin)
    registerConversationPreview(
      { ...input, htmlPreviewOrigin: input.htmlPreviewOrigin },
      (actor, target, templateId) =>
        templateId === undefined
          ? authorizeConversationRelayTarget(input, actor, target)
          : requireConversationTemplate(input, actor.userId, target.nodeId, templateId)
    );
  const {
    app,
    database,
    directory,
    templates,
    models,
    marAgentRuntimeModels,
    nodeControl,
    publicOrigin
  } = input;
  app.get<{
    Params: { nodeId: string; conversationId: string; resourceRef: string };
    Querystring: { cursor?: string; maxBytes?: string };
  }>(
    '/api/nodes/:nodeId/conversations/:conversationId/tool-resources/:resourceRef',
    async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      reply.header('cache-control', 'private, no-store');
      const parsed = toolResultResourceInputSchema.safeParse({
        resourceRef: request.params.resourceRef,
        ...(request.query.cursor === undefined ? {} : { cursor: request.query.cursor }),
        ...(request.query.maxBytes === undefined
          ? {}
          : { maxBytes: Number(request.query.maxBytes) })
      });
      if (!parsed.success) return sendError(reply, 400, 'TOOL_RESOURCE_INPUT_INVALID');
      try {
        await authorizeExistingConversation(input, actor, request.params);
        const result = await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.tool-resource.read',
          { conversationId: request.params.conversationId, ...parsed.data }
        );
        return reply.send(toolResultResourcePageSchema.parse(result));
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );
  registerConversationDirectoryRoutes(input);
  const readItem = directory.readItem.bind(directory);
  // Both HTTP mutations need the directory item to present their result. Don't start
  // work that would already fail presentation; a stale template is still recoverable.
  const directoryBaseline: NonNullable<ConversationProcessResources['directoryBaseline']> = async (
    userId,
    target
  ) => {
    if (!input.directoryBaseline) return undefined;
    const baseline = await input.directoryBaseline(userId, target);
    if (!baseline) throw new Error('CONVERSATION_DIRECTORY_NOT_FOUND');
    return baseline;
  };
  const prepareTemplateRuntime = async (
    actor: CurrentUserSession,
    nodeId: string,
    templateId: string,
    selectedModelId?: string
  ) => {
    const { template, workspaceId } = await templates.requireForCreate(actor.userId, templateId);
    if (template.nodeId !== nodeId || template.id !== templateId)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    const runtime = await conversationRuntimeModels({
      ...(input.searchBackendAvailable === undefined
        ? {}
        : { searchBackendAvailable: input.searchBackendAvailable() }),
      userId: actor.userId,
      nodeId,
      workspaceId,
      models,
      ...(marAgentRuntimeModels === undefined ? {} : { marAgentRuntimeModels }),
      ...(selectedModelId === undefined ? {} : { selectedModelId })
    });
    return { template, runtime };
  };

  app.get<{
    Params: { nodeId: string; templateId: string };
  }>(
    '/api/nodes/:nodeId/conversation-templates/:templateId/model-options',
    async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      reply.header('cache-control', 'private, no-store');
      try {
        const { template, runtime } = await prepareTemplateRuntime(
          actor,
          request.params.nodeId,
          request.params.templateId
        );
        const result = await requestConversationNode(
          nodeControl,
          { ...actor, preparedExecution: prepareConversationRuntimeResources(runtime) },
          request.params.nodeId,
          'conversation.runtime.model-options',
          {
            templateId: request.params.templateId,
            __template: template
          }
        );
        return reply.send(conversationModelOptionsSchema.parse(result));
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.post<{
    Params: { nodeId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const { projectId, secretDraftId, ...data } = parsePublic(
        conversationCreateInputSchema.extend({
          secretDraftId: z.guid().optional(),
          projectId: conversationIdInputSchema.shape.conversationId.optional()
        }),
        request.body
      );
      const { template, runtime } = await prepareTemplateRuntime(
        actor,
        request.params.nodeId,
        data.templateId,
        data.modelId
      );
      const { nodeId } = request.params;
      const source = data.fork
        ? (
            await conversationOwnerSnapshot(nodeControl, actor, {
              nodeId,
              conversationId: data.fork.conversationId
            })
          ).conversation
        : undefined;
      if (source && source.templateId !== data.templateId)
        throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
      await directory.prepareCreate(actor, nodeId, {
        ...data,
        ...(projectId === undefined ? {} : { projectId })
      });
      const result = await requestConversationNode(
        nodeControl,
        { ...actor, preparedExecution: prepareConversationRuntimeResources(runtime) },
        nodeId,
        'conversation.runtime.create',
        { ...data, __template: template }
      ).catch(async (error: unknown) => {
        // Only a definitive rejection releases the intent. Transport loss may follow a committed create.
        if (
          [
            'CONVERSATION_TEMPLATE_NOT_AUTHORIZED',
            'CONVERSATION_MODEL_NOT_AVAILABLE',
            'CONVERSATION_HOSTING_STORAGE_FULL',
            'CONVERSATION_HOSTING_UNAVAILABLE',
            'CONVERSATION_RUN_ACTIVE',
            'CONVERSATION_STATE_INVALID',
            'CONVERSATION_INPUT_INVALID'
          ].includes(safeErrorCode(error))
        )
          await directory.cancelCreate(actor, nodeId, data.clientRequestId);
        throw error;
      });
      const snapshot = conversationRuntimeSnapshotSchema.parse(result);
      const conversation = snapshot.conversation;
      assertConversationSnapshotIdentity(snapshot, { nodeId, conversationId: conversation.id });
      if (
        conversation.templateId !== data.templateId ||
        (source && (conversation.id === source.id || conversation.sessionId === source.sessionId))
      )
        throw new Error('NODE_RESPONSE_INVALID');
      const item = await directory.applyNodeChange(nodeId, {
        kind: 'created',
        ...(data.fork ? { forkSourceId: data.fork.conversationId } : {}),
        userId: actor.userId,
        conversationId: conversation.id,
        version: 1,
        clientRequestId: data.clientRequestId,
        templateId: data.templateId,
        templateName: conversation.templateName,
        createdAt: conversation.createdAt
      });
      await input.composerSecrets?.bindDraft(actor.userId, secretDraftId ?? data.clientRequestId, {
        nodeId,
        conversationId: conversation.id
      });
      return reply
        .code(201)
        .send({ ...snapshot, conversation: displaySummary(conversation, item) });
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.get<{
    Params: { nodeId: string; conversationId: string };
  }>('/api/nodes/:nodeId/conversations/:conversationId', async (request, reply) => {
    const actor = protectedAdmin(database, request, reply);
    if (actor === undefined) return;
    try {
      const authorized = await authorizeExistingConversation(input, actor, request.params);
      return reply.send(
        await presentConversationResponse(
          readItem,
          actor.userId,
          request.params,
          authorized.snapshot
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.get<{
    Params: { nodeId: string; conversationId: string };
    Querystring: { limit?: string; cursor?: string };
  }>('/api/nodes/:nodeId/conversations/:conversationId/history', async (request, reply) => {
    const actor = protectedAdmin(database, request, reply);
    if (actor === undefined) return;
    try {
      const query = HISTORY_QUERY_SCHEMA.parse(request.query);
      const data = conversationHistoryInputSchema.parse({
        conversationId: request.params.conversationId,
        ...(query.limit === undefined ? {} : { limit: parseBoundedInteger(query.limit, 1, 100) }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor })
      });
      await authorizeExistingConversation(input, actor, request.params);
      const result = await requestConversationNode(
        nodeControl,
        actor,
        request.params.nodeId,
        'conversation.runtime.history',
        data
      );
      return reply.send(conversationHistoryPageSchema.parse(result));
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/watch', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationWatchInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      if (!nodeControl.ownsWorkbenchConnection(actor.sessionHash, data.workbenchConnectionId))
        throw new Error('CONVERSATION_INPUT_INVALID');
      const context = await prepareConversationWatchContext(input, actor, request.params);
      const result = await requestConversationNode(
        nodeControl,
        { ...actor, preparedExecution: context.preparedExecution },
        request.params.nodeId,
        'conversation.runtime.watch',
        { ...data, __sourceTemplateId: context.templateId }
      );
      return data.mode === 'renew' ? reply.code(204).send() : reply.send(result);
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/template', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationTemplateSwitchInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      const authorized = await authorizeExistingConversation(input, actor, request.params);
      const [{ template, runtime }, baseline] = await Promise.all([
        prepareTemplateRuntime(actor, request.params.nodeId, data.templateId),
        directoryBaseline(actor.userId, request.params)
      ]);
      const preparedExecution = prepareConversationRuntimeResources(runtime, baseline);
      const parsed = conversationRuntimeTemplateSwitchResultSchema.safeParse(
        await requestConversationNode(
          nodeControl,
          { ...actor, preparedExecution },
          request.params.nodeId,
          'conversation.runtime.template.switch',
          { ...data, __template: template }
        )
      );
      if (!parsed.success) throw new Error('NODE_RESPONSE_INVALID');
      const result = parsed.data;
      if (
        result.conversation.id !== request.params.conversationId ||
        result.conversation.nodeId !== request.params.nodeId ||
        result.conversation.sessionId !== authorized.snapshot.conversation.sessionId ||
        result.template.id !== template.id
      )
        throw new Error('NODE_RESPONSE_INVALID');
      return reply.send(
        await presentConversationResponse(readItem, actor.userId, request.params, result)
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.delete<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/watch', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationUnwatchInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      if (!nodeControl.ownsWorkbenchConnection(actor.sessionHash, data.workbenchConnectionId))
        throw new Error('CONVERSATION_INPUT_INVALID');
      await authorizeExistingConversation(input, actor, request.params);
      return reply.send(
        await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.unwatch',
          data
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/messages', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationMessageInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      const context = await prepareConversationMessageContext(
        { ...input, directoryBaseline },
        actor,
        request.params,
        data.modelId,
        { locale: request.headers['x-mar-locale'], origin: request.headers.origin }
      );
      return reply.send(
        await presentConversationResponse(
          readItem,
          actor.userId,
          request.params,
          await requestConversationNode(
            nodeControl,
            { ...actor, preparedExecution: context.preparedExecution },
            request.params.nodeId,
            'conversation.runtime.message',
            { ...data, __sourceTemplateId: context.templateId }
          )
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/rollback', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationRollbackInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      const authorized = await authorizeExistingConversation(input, actor, request.params);
      const snapshot = conversationRuntimeSnapshotSchema.parse(
        await requestConversationNode(
          nodeControl,
          { ...actor, preparedExecution: prepareConversationRuntimeResources(authorized.runtime) },
          request.params.nodeId,
          'conversation.runtime.rollback',
          {
            ...data,
            __sourceTemplateId: authorized.snapshot.conversation.templateId
          }
        )
      );
      assertConversationSnapshotIdentity(snapshot, request.params);
      if (
        snapshot.conversation.templateId !== authorized.snapshot.conversation.templateId ||
        snapshot.conversation.sessionId !== authorized.snapshot.conversation.sessionId
      )
        throw new Error('CONVERSATION_NOT_AUTHORIZED');
      return reply.send(
        await presentConversationResponse(readItem, actor.userId, request.params, snapshot)
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/approval', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (!actor) return;
    try {
      const data = parseBodyWithPath(conversationApprovalDecisionSchema, request.body, {
        conversationId: request.params.conversationId
      });
      await authorizeConversationBinding(input, actor, request.params);
      return reply.send(
        await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.approval',
          data
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });
  app.post<{ Params: { nodeId: string; conversationId: string }; Body: unknown }>(
    '/api/nodes/:nodeId/conversations/:conversationId/queue',
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (!actor) return;
      try {
        const data = parseBodyWithPath(
          conversationQueueCommandSchema,
          { command: request.body },
          { conversationId: request.params.conversationId }
        );
        const { template } = await authorizeConversationBinding(input, actor, request.params);
        return reply.send(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.queue',
            { ...data, __sourceTemplateId: template.id }
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );
  app.post<{ Params: { nodeId: string; conversationId: string }; Body: unknown }>(
    '/api/nodes/:nodeId/conversations/:conversationId/interrupt',
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (actor === undefined) return;
      try {
        parsePublic(EMPTY_BODY_SCHEMA, request.body ?? {});
        await authorizeExistingConversation(input, actor, request.params);
        return reply.send(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.interrupt',
            conversationIdInputSchema.parse({
              conversationId: request.params.conversationId
            })
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.patch<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/config', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationConfigUpdateInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      const authorized = await authorizeExistingConversation(input, actor, request.params);
      const runtime = await conversationRuntimeModels({
        ...(input.searchBackendAvailable === undefined
          ? {}
          : { searchBackendAvailable: input.searchBackendAvailable() }),
        userId: actor.userId,
        nodeId: request.params.nodeId,
        ...(authorized.workspaceId === undefined ? {} : { workspaceId: authorized.workspaceId }),
        sessionId: authorized.snapshot.conversation.sessionId,
        selectedModelId: data.modelId ?? authorized.snapshot.conversation.modelId,
        models,
        ...(marAgentRuntimeModels === undefined ? {} : { marAgentRuntimeModels })
      });
      return reply.send(
        await presentConversationResponse(
          readItem,
          actor.userId,
          request.params,
          await requestConversationNode(
            nodeControl,
            { ...actor, preparedExecution: prepareConversationRuntimeResources(runtime) },
            request.params.nodeId,
            'conversation.runtime.config.update',
            {
              ...data,
              __sourceTemplateId: authorized.snapshot.conversation.templateId
            }
          )
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.get<{
    Params: { nodeId: string; conversationId: string; runId: string; imageRef: string };
    Querystring: ImagePreviewQuery;
  }>(
    '/api/nodes/:nodeId/conversations/:conversationId/runs/:runId/images/:imageRef',
    async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      reply.header('cache-control', 'private, no-store');
      const preview = parseImagePreviewQuery(request.query);
      if (!preview.success) return sendError(reply, 400, 'RUN_IMAGE_INVALID');
      const parsed = conversationImageReadInputSchema.safeParse({
        conversationId: request.params.conversationId,
        runId: request.params.runId,
        imageRef: request.params.imageRef,
        ...(preview.data === undefined ? {} : { preview: preview.data })
      });
      if (!parsed.success) return sendError(reply, 400, 'RUN_IMAGE_INVALID');
      try {
        await authorizeExistingConversation(input, actor, request.params);
        const result = (await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.image.read',
          parsed.data
        )) as ImageResourceResponse;
        return sendImageResource(reply, result, preview.data);
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.get<{
    Params: { nodeId: string; conversationId: string };
  }>('/api/nodes/:nodeId/conversations/:conversationId/files', async (request, reply) => {
    const actor = protectedAdmin(database, request, reply);
    if (actor === undefined) return;
    try {
      const query = parsePublic(
        z
          .object({
            path: z.string().optional(),
            cursor: z.string().optional(),
            view: z.string().optional(),
            query: z.string().optional(),
            refresh: z.literal('1').optional()
          })
          .strict(),
        request.query
      );
      const data = parsePublic(conversationFilesInputSchema, {
        ...query,
        conversationId: request.params.conversationId,
        ...(query.refresh ? { refresh: true } : {})
      });
      await authorizeExistingConversation(input, actor, request.params);
      return reply.send(
        conversationFilesSchema.parse(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.files.list',
            data
          )
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  const filesRoute = '/api/nodes/:nodeId/conversations/:conversationId/files';
  const readRoutes = [filesRoute, filesRoute + '/:fileId'];
  for (const fileRoute of readRoutes) {
    app.get<{
      Params: { nodeId: string; conversationId: string; fileId?: string };
      Querystring: { path?: string; revision?: string } & ImagePreviewQuery;
    }>(`${fileRoute}/content`, async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      try {
        const preview = parseImagePreviewQuery(request.query);
        if (!preview.success) return sendError(reply, 400, 'RUN_IMAGE_INVALID');
        const { path, ...options } = request.query;
        parsePublic(FILE_CONTENT_QUERY_SCHEMA, options);
        const target = fileSource(request.params, path);
        const source = {
          ...target,
          __sourceTemplateId: await authorizeConversationRelayTarget(input, actor, request.params)
        };
        if (preview.data !== undefined) {
          const result = (await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.file.read',
            {
              ...source,
              preview: preview.data
            }
          )) as ImageResourceResponse;
          reply.header('cache-control', 'private, no-store');
          return sendImageResource(reply, result, preview.data);
        }
        const first = await readConversationFileContentChunk({
          nodeControl,
          actor,
          nodeId: request.params.nodeId,
          source,
          offset: 0,
          limit: 1
        });
        const contentType = fileContentType(first.file.relativePath);
        // Only native image and player previews use HTTP bodies; original-file transfers use NodeConnection.
        if (!/^(image|audio|video)\//u.test(contentType))
          return sendError(reply, 415, 'FILE_PREVIEW_UNSUPPORTED');
        const range = parseHttpByteRange(request.headers.range, first.size);
        if (range === null) return sendError(reply, 416, 'FILE_RANGE_INVALID');
        const start = range?.start ?? 0;
        const end = range?.end ?? first.size - 1;
        const length = first.size === 0 ? 0 : end - start + 1;
        let firstContent: ConversationFileContentChunk | undefined;
        if (request.method !== 'HEAD' && length > 0) {
          firstContent = await readConversationFileContentChunk({
            nodeControl,
            actor,
            nodeId: request.params.nodeId,
            source,
            offset: start,
            limit: Math.min(FILE_CONTENT_CHUNK_BYTES, length)
          });
          if (!sameConversationFileResponse(first.file, firstContent.file))
            throw new Error('NODE_RESPONSE_INVALID');
        }
        reply
          .header('accept-ranges', 'bytes')
          .header('cache-control', 'private, no-store')
          .header('content-type', contentType)
          .header(
            'content-disposition',
            `inline; filename*=UTF-8''${encodeURIComponent(first.file.displayName)}`
          )
          .header('x-content-type-options', 'nosniff');
        if (contentType === 'image/svg+xml') reply.header('content-security-policy', 'sandbox');
        if (range !== undefined && first.size > 0)
          reply.code(206).header('content-range', `bytes ${start}-${end}/${first.size}`);
        if (request.method === 'HEAD') return sendFileContentHead(reply, length);
        return reply.header('content-length', String(length)).send(
          Readable.from(
            fileContentChunks(
              async (offset, limit) => {
                if (firstContent !== undefined) {
                  const content = firstContent;
                  firstContent = undefined;
                  return content;
                }
                const content = await readConversationFileContentChunk({
                  nodeControl,
                  actor,
                  nodeId: request.params.nodeId,
                  source,
                  offset,
                  limit
                });
                if (!sameConversationFileResponse(first.file, content.file))
                  throw new Error('NODE_RESPONSE_INVALID');
                return content;
              },
              start,
              end,
              FILE_CONTENT_CHUNK_BYTES
            )
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    });

    app.get<{
      Params: { nodeId: string; conversationId: string; fileId?: string };
    }>(`${fileRoute}/metadata`, async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      try {
        const { nodeId, conversationId } = request.params;
        const { path } = parsePublic(
          z.object({ path: z.string().optional() }).strict(),
          request.query
        );
        const target = fileSource(request.params, path);
        const templateId = await authorizeConversationRelayTarget(input, actor, {
          nodeId,
          conversationId
        });
        const file = conversationFileProjectionSchema.parse(
          await requestConversationNode(
            nodeControl,
            actor,
            nodeId,
            'conversation.runtime.file.describe',
            { ...target, __sourceTemplateId: templateId }
          )
        );
        if (!matchesSource(file, target)) throw new Error('NODE_RESPONSE_INVALID');
        return reply.header('cache-control', 'private, no-store').send(file);
      } catch (error) {
        return databaseError(reply, error);
      }
    });
  }
  app.delete<{ Params: { nodeId: string; conversationId: string }; Body: unknown }>(
    '/api/nodes/:nodeId/conversations/:conversationId/directories',
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (actor === undefined) return;
      try {
        const data = parseBodyWithPath(conversationDirectoryDeleteInputSchema, request.body, {
          conversationId: request.params.conversationId
        });
        await authorizeExistingConversation(input, actor, request.params);
        return reply.send(
          conversationDirectoryDeleteResultSchema.parse(
            await requestConversationNode(
              nodeControl,
              actor,
              request.params.nodeId,
              'conversation.runtime.directory.delete',
              data
            )
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.delete<{
    Params: { nodeId: string; conversationId: string; fileId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/files/:fileId', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationFileDeleteInputSchema, request.body, {
        conversationId: request.params.conversationId,
        fileId: request.params.fileId
      });
      await authorizeExistingConversation(input, actor, request.params);
      return reply.send(
        conversationFileDeleteResultSchema.parse(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.file.delete',
            data
          )
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>(
    '/api/nodes/:nodeId/conversations/:conversationId/uploads/preflight',
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (actor === undefined) return;
      try {
        const data = parseBodyWithPath(conversationUploadPreflightInputSchema, request.body, {
          conversationId: request.params.conversationId
        });
        await authorizeExistingConversation(input, actor, request.params);
        return reply.send(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.files.upload.preflight',
            data
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.post<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId/uploads', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      const data = parseBodyWithPath(conversationUploadCreateInputSchema, request.body, {
        conversationId: request.params.conversationId
      });
      await authorizeExistingConversation(input, actor, request.params);
      return reply.send(
        await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.files.upload.create',
          data
        )
      );
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  const direct = input.directFiles;
  if (direct) {
    app.get<{ Params: { nodeId: string; conversationId: string } }>(
      '/api/nodes/:nodeId/conversations/:conversationId/direct-transport',
      async (request, reply) => {
        const actor = protectedAdmin(database, request, reply);
        if (!actor) return;
        try {
          const { nodeId, conversationId } = request.params;
          const nodeGeneration = await direct.generation(actor, nodeId, conversationId);
          return reply.header('Cache-Control', 'private, no-store').send({ nodeGeneration });
        } catch (error) {
          return databaseError(reply, error);
        }
      }
    );
    app.post('/api/conversations/direct-file-streams', async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (!actor) return;
      try {
        const target = parsePublic(directFileSchema, request.body);
        return reply
          .header('Cache-Control', 'private, no-store')
          .send(
            await direct.open(target, { userId: actor.userId, sessionHash: actor.sessionHash })
          );
      } catch (error) {
        return databaseError(reply, error);
      }
    });
    app.delete('/api/conversations/direct-file-streams', async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (!actor) return;
      try {
        const { ticket } = parsePublic(directFileSchema.pick({ ticket: true }), request.body);
        direct.close(ticket, actor);
        return reply.code(204).send();
      } catch (error) {
        return databaseError(reply, error);
      }
    });
  }
  const issueFileStreamTicket = input.issueFileStreamTicket;
  if (issueFileStreamTicket !== undefined) {
    app.post<{
      Params: { nodeId: string; conversationId: string; uploadId: string };
    }>(
      '/api/nodes/:nodeId/conversations/:conversationId/uploads/:uploadId/stream-ticket',
      async (request, reply) => {
        const actor = writableActor(database, request, reply, publicOrigin);
        if (actor === undefined) return;
        try {
          const { nodeId } = request.params;
          const { conversationId, uploadId } = conversationUploadControlInputSchema.parse({
            conversationId: request.params.conversationId,
            uploadId: request.params.uploadId
          });
          const user = { userId: actor.userId, sessionHash: actor.sessionHash };
          const templateId = await authorizeConversationRelayTarget(input, user, {
            nodeId,
            conversationId
          });
          return reply.send({
            ticket: await issueFileStreamTicket({
              kind: 'conversation-file-upload',
              nodeId,
              user,
              conversationId,
              uploadId,
              templateId,
              allowed: async () =>
                (await input.templates.assertCanUse(user.userId, templateId)).nodeId === nodeId
            })
          });
        } catch (error) {
          return databaseError(reply, error);
        }
      }
    );
    for (const fileRoute of readRoutes)
      app.post<{
        Params: { nodeId: string; conversationId: string; fileId?: string };
        Body: unknown;
      }>(`${fileRoute}/stream-ticket`, async (request, reply) => {
        const actor = writableActor(database, request, reply, publicOrigin);
        if (actor === undefined) return;
        try {
          const { nodeId, conversationId, fileId } = request.params;
          const descriptor = parseBodyWithPath(conversationFileStreamInputSchema, request.body, {
            conversationId,
            ...(fileId === undefined ? {} : { fileId })
          });
          if (fileId === undefined && !('path' in descriptor))
            throw new Error('CONVERSATION_INPUT_INVALID');
          const user = { userId: actor.userId, sessionHash: actor.sessionHash };
          const templateId = await authorizeConversationRelayTarget(input, user, {
            nodeId,
            conversationId
          });
          return reply.send({
            ticket: await issueFileStreamTicket({
              kind: 'conversation-file-download',
              nodeId,
              user,
              templateId,
              descriptor,
              allowed: async () =>
                (await templates.assertCanUse(user.userId, templateId)).nodeId === nodeId
            })
          });
        } catch (error) {
          return databaseError(reply, error);
        }
      });
  }

  app.get<{
    Params: { nodeId: string; conversationId: string; uploadId: string };
  }>(
    '/api/nodes/:nodeId/conversations/:conversationId/uploads/:uploadId',
    async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      try {
        await authorizeExistingConversation(input, actor, request.params);
        const data = conversationUploadControlInputSchema.parse({
          conversationId: request.params.conversationId,
          uploadId: request.params.uploadId
        });
        return reply.send(
          await requestConversationNode(
            nodeControl,
            actor,
            request.params.nodeId,
            'conversation.runtime.files.upload.status',
            data
          )
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  for (const action of ['complete', 'cancel'] as const) {
    app.post<{
      Params: { nodeId: string; conversationId: string; uploadId: string };
      Body: unknown;
    }>(
      `/api/nodes/:nodeId/conversations/:conversationId/uploads/:uploadId/${action}`,
      async (request, reply) => {
        const actor = writableActor(database, request, reply, publicOrigin);
        if (actor === undefined) return;
        try {
          parsePublic(EMPTY_BODY_SCHEMA, request.body ?? {});
          await authorizeExistingConversation(input, actor, request.params);
          const data = conversationUploadControlInputSchema.parse({
            conversationId: request.params.conversationId,
            uploadId: request.params.uploadId
          });
          return reply.send(
            await requestConversationNode(
              nodeControl,
              actor,
              request.params.nodeId,
              `conversation.runtime.files.upload.${action}`,
              data
            )
          );
        } catch (error) {
          return databaseError(reply, error);
        }
      }
    );
  }

  app.delete<{
    Params: { nodeId: string; conversationId: string };
    Body: unknown;
  }>('/api/nodes/:nodeId/conversations/:conversationId', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    try {
      parsePublic(EMPTY_BODY_SCHEMA, request.body ?? {});
      await authorizeExistingConversation(input, actor, request.params);
      const deleted = conversationDeleteResultSchema.parse(
        await requestConversationNode(
          nodeControl,
          actor,
          request.params.nodeId,
          'conversation.runtime.delete',
          conversationIdInputSchema.parse({
            conversationId: request.params.conversationId
          })
        )
      );
      if (deleted.deletedConversationId !== request.params.conversationId)
        throw new Error('NODE_RESPONSE_INVALID');
      await directory.removeConversation(
        actor,
        request.params.nodeId,
        request.params.conversationId
      );
      return reply.send(deleted);
    } catch (error) {
      return databaseError(reply, error);
    }
  });
}

async function readConversationFileContentChunk(input: {
  readonly nodeControl: ConversationNodeControl;
  readonly actor: CurrentUserSession;
  readonly nodeId: string;
  readonly source: ConversationFileSource & { readonly __sourceTemplateId: string };
  readonly offset?: number;
  readonly limit?: number;
}): Promise<ConversationFileContentChunk> {
  const { __sourceTemplateId, ...target } = input.source;
  const data = conversationFileReadInputSchema.parse({
    ...target,
    offset: input.offset,
    limit: input.limit
  });
  const parsed = conversationFileReadResultSchema.safeParse(
    await requestConversationNode(
      input.nodeControl,
      input.actor,
      input.nodeId,
      'conversation.runtime.file.read',
      { ...data, __sourceTemplateId }
    )
  );
  if (
    !parsed.success ||
    !matchesSource(parsed.data.file, input.source) ||
    parsed.data.offset !== (input.offset ?? 0)
  )
    throw new Error('NODE_RESPONSE_INVALID');
  const contentLength = parsed.data.bytes.byteLength;
  const nextOffset = parsed.data.offset + contentLength;
  if (
    contentLength > (input.limit ?? FILE_CONTENT_CHUNK_BYTES) ||
    nextOffset > parsed.data.file.size ||
    parsed.data.eof !== (nextOffset === parsed.data.file.size) ||
    parsed.data.nextOffset !== (parsed.data.eof ? null : nextOffset)
  )
    throw new Error('NODE_RESPONSE_INVALID');
  return {
    ...parsed.data,
    size: parsed.data.file.size
  };
}

/** Keep HTTP body chunks bound to the response's resource and headers, not a file timestamp. */
function sameConversationFileResponse(
  left: ConversationFileProjection,
  right: ConversationFileProjection
): boolean {
  return (
    left.id === right.id &&
    left.conversationId === right.conversationId &&
    left.category === right.category &&
    left.relativePath === right.relativePath &&
    left.displayName === right.displayName &&
    left.mimeType === right.mimeType &&
    left.size === right.size
  );
}
