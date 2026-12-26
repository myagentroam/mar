import { unusedConversationFileDownloads } from '../../support/conversation-file-downloads.js';
import { expect, vi } from 'vitest';
import {
  createConversationWorkspaceService,
  type ConversationRequest
} from '../../../src/service/conversation-workspace-service.js';

export const conversation = {
  id: 'conversation-1',
  nodeId: 'node-1',
  sessionId: 'session-1',
  templateId: 'template-1',
  templateName: 'Research',
  activeVersionId: 'version-1',
  title: 'Research',
  titleSource: 'CUSTOM',
  pinnedAt: null,
  projectId: null,
  directoryVersion: 1,
  status: 'ACTIVE',
  activity: { status: 'IDLE', version: 0, updatedAt: 0 },
  modelId: 'model-1',
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1
} as const;
const { sessionId, activeVersionId, status, modelId, ...directoryItem } = conversation;
export { directoryItem };

export const template = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Research',
  description: 'Research in an isolated environment.',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 1
} as const;

export const snapshot = {
  conversation,
  template,
  run: null,
  turns: [],
  historyNextCursor: null,
  files: [],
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

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function service(request: ConversationRequest) {
  return createConversationWorkspaceService({
    downloads: unusedConversationFileDownloads,
    sendUploadBody: async () => {
      throw new Error('Unexpected Hosted upload');
    },
    request,
    workbenchConnectionId: () => 'connection-current',
    heartbeatMs: 60_000,
    requestTimeoutMs: 1_000,
    confirmationTimeoutMs: 60_000
  });
}

export function recoveryHarness() {
  const requests: { mode: string; watchId: string }[] = [];
  let failure: unknown;
  let recoveringFailure: unknown;
  const expired = vi.fn();
  const workspace = createConversationWorkspaceService({
    downloads: unusedConversationFileDownloads,
    sendUploadBody: async () => {
      throw new Error('Unexpected Hosted upload');
    },
    request: async (path, init) => {
      expect(path).toMatch(/\/watch$/u);
      if (init?.method === 'DELETE') return undefined as never;
      const body = JSON.parse(String(init?.body)) as { mode: string; watchId: string };
      requests.push(body);
      if (body.mode === 'renew' && failure !== undefined) throw failure;
      if (body.mode === 'initial' && requests.length > 1 && recoveringFailure !== undefined)
        throw recoveringFailure;
      return (
        body.mode === 'initial'
          ? {
              accepted: true,
              watchId: body.watchId,
              nodeGeneration: 'generation-current',
              expiresAt: Date.now() + 45_000
            }
          : undefined
      ) as never;
    },
    workbenchConnectionId: () => 'connection-current',
    heartbeatMs: 100,
    requestTimeoutMs: 50,
    confirmationTimeoutMs: 300,
    onWatchExpired: expired
  });
  const frame = (watchId = requests.at(-1)!.watchId, run: unknown = null) => ({
    type: 'watch.conversation.snapshot',
    workbenchConnectionId: 'connection-current',
    watchId,
    nodeGeneration: 'generation-current',
    nodeId: 'node-1',
    conversationId: 'conversation-1',
    revision: 1,
    snapshotSequence: 1,
    expiresAt: Date.now() + 45_000,
    payload: { ...snapshot, run }
  });
  const begin = async () => {
    workspace.selectConversation('node-1', 'conversation-1');
    const pending = workspace.beginSelectedConversationWatch();
    workspace.handleWatchEvent(
      frame(undefined, { id: 'run-1', status: 'RUNNING', startedAt: 2, completedAt: null })
    );
    await pending;
  };
  return {
    workspace,
    requests,
    expired,
    frame,
    begin,
    failRenew: (error: unknown) => {
      failure = error;
    },
    failRecovery: (error: unknown) => {
      recoveringFailure = error;
    }
  };
}
