import { marAgentRuntimeModelConfigurationSchema } from '../../../packages/protocol/src/index.js';
import { projectPreparedExecution } from '../../../mar-node/src/service/node-prepared-execution.js';
import { afterEach, vi } from 'vitest';
import type {
  ConversationTemplateSummary,
  ConversationRuntimeSummary,
  MarAgentRuntimeModelConfiguration
} from '../../../packages/protocol/src/index.js';
import { hashOpaque } from '../../../ee/server/src/database.js';
import type { MysqlServerDatabase } from '../../../ee/server/src/mysql/server-database.js';
import type { NodeControl } from '../../../ee/server/src/node-control.js';
import { registerConversationRoutes } from '../../../ee/server/src/route/conversation-routes.js';
import type { ConversationTemplateService } from '../../../ee/server/src/service/conversation-template-service.js';
import type { MarAgentModelService } from '../../../ee/server/src/service/mar-agent-model-service.js';
import {
  cleanupConversationRuntimeFixtures,
  runtimeFixture
} from './conversation-runtime-fixture.js';
const csrfToken = 'csrf-token';

export const headers = {
  cookie: 'mar_user_session=session-id',
  'x-csrf-token': csrfToken
};
afterEach(cleanupConversationRuntimeFixtures);

export type RuntimeModels = NonNullable<
  Parameters<typeof registerConversationRoutes>[0]['marAgentRuntimeModels']
>;

export const template: ConversationTemplateSummary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Research',
  description: 'Research template',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1_000,
  updatedAt: 2_000
};

export const model: MarAgentRuntimeModelConfiguration =
  marAgentRuntimeModelConfigurationSchema.parse({
    id: 'model-1',
    name: 'Model One',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://models.example.test/v1',
    credential: { type: 'INLINE_API_KEY', value: 'secret' },
    modelId: 'model-one',
    contextWindowTokens: 100_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    contextGcMode: 'auto',
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  });

export function conversationSnapshot(
  overrides: {
    readonly nodeAppVersion?: string;
    readonly conversation?: {
      readonly status?: 'ACTIVE';
      readonly modelId?: string;
      readonly templateId?: string;
      readonly sessionId?: string;
    };
    readonly template?: {
      readonly id?: string;
      readonly status?: 'ACTIVE' | 'DELETED';
      readonly available?: boolean;
    };
    readonly turns?: readonly unknown[];
    readonly snapshotSequence?: number;
  } = {}
) {
  return {
    ...(overrides.nodeAppVersion === undefined ? {} : { nodeAppVersion: overrides.nodeAppVersion }),
    conversation: {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 },
      ...overrides.conversation
    },
    template: {
      ...template,
      ...overrides.template
    },
    run: null,
    turns: overrides.turns ?? [],
    historyNextCursor: null,
    files: [],
    models: [],
    error: null,
    snapshotSequence: overrides.snapshotSequence ?? 0
  };
}

export function runtimeSummary(
  nodeId: string,
  id: string,
  overrides: Partial<ConversationRuntimeSummary> = {}
): ConversationRuntimeSummary {
  return {
    id,
    nodeId,
    sessionId: `session-${id}`,
    templateId: `template-${nodeId}`,
    templateName: 'Research',
    activeVersionId: 'version-1',
    status: 'ACTIVE',
    modelId: 'model-1',
    createdAt: 1_000,
    updatedAt: 2_000,
    lastActivityAt: 2_000,
    activity: { status: 'IDLE', version: 0, updatedAt: 0 },
    ...overrides
  };
}

export function routeFixture() {
  const findCurrentUserSession = vi.fn(() => ({
    userId: 7,
    username: 'member',
    isAdmin: false,
    sessionHash: 'session-hash',
    mustChangePassword: false,
    csrfTokenHash: hashOpaque(csrfToken)
  }));
  const database = {
    findCurrentUserSession,
    audit: vi.fn(async () => undefined)
  } as unknown as MysqlServerDatabase;
  const nodeControl = {
    requestConversationNode: vi.fn(
      async (
        _nodeId: string,
        operation: string,
        _data?: unknown,
        _user?: unknown
      ): Promise<unknown> => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.create') return conversationSnapshot();
        return { conversation: conversationSnapshot().conversation, run: { id: 'run-1' } };
      }
    ),
    requestNode: vi.fn(async () => {
      throw new Error('NODE_ACCESS_DENIED');
    }),
    listNodes: vi.fn(async () => []),
    ownsWorkbenchConnection: vi.fn(() => true)
  } as unknown as NodeControl & {
    requestConversationNode: ReturnType<typeof vi.fn>;
    requestNode: ReturnType<typeof vi.fn>;
    listNodes: ReturnType<typeof vi.fn>;
    ownsWorkbenchConnection: ReturnType<typeof vi.fn>;
  };
  const templates = {
    requireForCreate: vi.fn(async () => ({
      template,
      nodeId: template.nodeId,
      workspaceId: 'workspace-source'
    })),
    assertCanUse: vi.fn(async (_userId: number, templateId: string) => ({
      ...template,
      id: templateId,
      nodeId: templateId.startsWith('template-node-')
        ? templateId.slice('template-'.length)
        : 'node-1'
    })),
    publishedConnectorIds: vi.fn(async () => []),
    runtimeContext: vi.fn(async () => ({
      template,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    }))
  } as unknown as ConversationTemplateService & {
    requireForCreate: ReturnType<typeof vi.fn>;
    assertCanUse: ReturnType<typeof vi.fn>;
    runtimeContext: ReturnType<typeof vi.fn>;
  };
  const models = {
    runtimeForUser: vi.fn(async () => model),
    runtimeConfigurationsForUser: vi.fn(async () => [model])
  } as unknown as MarAgentModelService & {
    runtimeForUser: ReturnType<typeof vi.fn>;
    runtimeConfigurationsForUser: ReturnType<typeof vi.fn>;
  };
  return { database, findCurrentUserSession, nodeControl, templates, models };
}

export function connectHostedNode(
  fixture: ReturnType<typeof routeFixture>,
  node: Awaited<ReturnType<typeof runtimeFixture>>,
  loseMessageReply?: () => boolean
) {
  fixture.nodeControl.requestConversationNode.mockImplementation(
    async (_nodeId, operation, data, authorization) => {
      const handler = node.service.operations()[operation];
      if (handler === undefined) throw new Error('FIXTURE_NODE_OPERATION_NOT_FOUND');
      if (data === null || typeof data !== 'object' || Array.isArray(data))
        throw new Error('FIXTURE_NODE_INPUT_INVALID');
      const actor = authorization as {
        userId: number;
        sessionHash: string;
        preparedExecution?: import('../../../packages/protocol/src/index.js').PreparedExecution;
      };
      const result = await handler({
        ...projectPreparedExecution(
          operation,
          data as Record<string, unknown>,
          actor.preparedExecution,
          undefined
        ),
        __requestUserId: actor.userId,
        __workspaceWatchSessionHash: actor.sessionHash
      });
      if (operation === 'conversation.runtime.message' && loseMessageReply?.())
        throw new Error('NODE_REQUEST_TIMEOUT');
      return result;
    }
  );
}
