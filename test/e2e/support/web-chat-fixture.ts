import {
  conversationSnapshotSchema,
  serializeComposerTag
} from '../../../packages/protocol/src/index.js';

const longConversationMessage = Array.from(
  { length: 40 },
  (_, index) => `审查明细 ${index + 1}：确认独立对话滚动区域能够容纳长内容。`
).join('\n\n');

export const conversation = {
  id: 'conversation-1',
  nodeId: 'node-1',
  sessionId: 'session-hosted-1',
  templateId: 'template-1',
  templateName: '代码审查',
  activeVersionId: 'version-1',
  title: '审查发布变更',
  titleSource: 'AUTO',
  pinnedAt: Date.UTC(2026, 8, 1, 2),
  status: 'ACTIVE',
  modelId: 'model-1',
  createdAt: Date.UTC(2026, 8, 1, 1),
  updatedAt: Date.UTC(2026, 8, 1, 2),
  lastActivityAt: Date.UTC(2026, 8, 1, 2),
  projectId: null,
  directoryVersion: 1
} as const;

export const snapshot = {
  conversation,
  template: {
    id: 'template-1',
    nodeId: 'node-1',
    name: '代码审查',
    description: '在隔离环境中审查发布变更。',
    status: 'ACTIVE',
    currentVersionId: 'version-1',
    available: true,
    createdAt: Date.UTC(2026, 8, 1, 1),
    updatedAt: Date.UTC(2026, 8, 1, 1)
  },
  run: null,
  turns: [
    {
      id: 'turn-1',
      sessionId: 'session-hosted-1',
      runId: 'run-1',
      userItemId: null,
      status: 'SUCCEEDED',
      model: 'model-1',
      effort: 'high',
      access: 'full-access',
      items: [
        {
          id: 'steer-user',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: null,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 29),
          completedAt: Date.UTC(2026, 8, 1, 1, 29),
          kind: 'user_message',
          payload: {
            clientMessageId: 'steer-message',
            delivery: 'ACCEPTED',
            text: serializeComposerTag('mar_steer', { message: 'Review the resume path.' })
          }
        },
        {
          id: 'assistant-1',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 30),
          completedAt: Date.UTC(2026, 8, 1, 1, 31),
          kind: 'assistant_message',
          payload: {
            text: '已完成隔离环境中的审查。',
            format: 'markdown',
            model: 'model-1'
          }
        },
        {
          id: 'assistant-long',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: 2,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 31),
          completedAt: Date.UTC(2026, 8, 1, 1, 32),
          kind: 'assistant_message',
          payload: {
            text: `[查看结果文件](/workspace/files/result.txt)\n\n${longConversationMessage}`,
            format: 'markdown',
            model: 'model-1'
          }
        }
      ],
      startedAt: Date.UTC(2026, 8, 1, 1, 30),
      completedAt: Date.UTC(2026, 8, 1, 1, 31)
    }
  ],
  historyNextCursor: 'hosted-history-older',
  files: [
    {
      id: 'file-1',
      deleteRevision: 'rev-1',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'result.txt',
      displayName: 'result.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      turnId: 'turn-1',
      itemId: 'assistant-1',
      createdAt: Date.UTC(2026, 8, 1, 1, 31),
      updatedAt: Date.UTC(2026, 8, 1, 1, 31)
    },
    {
      id: 'file-output-summary',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'reports/summary.txt',
      displayName: 'summary.txt',
      mimeType: 'text/plain',
      size: 7,
      source: 'AGENT',
      createdAt: Date.UTC(2026, 8, 1, 1, 32),
      updatedAt: Date.UTC(2026, 8, 1, 1, 32)
    },
    {
      id: 'file-output-q1',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'reports/2026/q1.txt',
      displayName: 'q1.txt',
      mimeType: 'text/plain',
      size: 2,
      source: 'AGENT',
      createdAt: Date.UTC(2026, 8, 1, 1, 33),
      updatedAt: Date.UTC(2026, 8, 1, 1, 33)
    },
    {
      id: 'file-upload-source',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'references/source.txt',
      displayName: 'source.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'USER',
      createdAt: Date.UTC(2026, 8, 1, 1, 34),
      updatedAt: Date.UTC(2026, 8, 1, 1, 34)
    }
  ],
  nodeAppVersion: '0.9.65',
  models: [
    {
      id: 'model-1',
      name: 'Model One',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://models.example.test/v1',
      modelId: 'model-one',
      contextWindowTokens: 100_000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true,
      sortOrder: 0
    }
  ],
  error: null,
  snapshotSequence: 1
} as const;
conversationSnapshotSchema.parse(snapshot);
