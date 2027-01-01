import { conversationSnapshotSchema } from '@myagentroam/protocol';
import { unusedConversationFileDownloads } from '../support/conversation-file-downloads.js';
import { createConversationFileDownloadService } from '../../src/service/conversation-file-download-service.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/util/api-error.js';
import {
  createConversationWorkspaceService,
  type ConversationRequest
} from '../../src/service/conversation-workspace-service.js';

const conversation = {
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

const template = {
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

const snapshot = {
  nodeAppVersion: '0.9.55',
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function service(
  request: ConversationRequest,
  sendUploadBody: Parameters<
    typeof createConversationWorkspaceService
  >[0]['sendUploadBody'] = async (_target, file, signal, progress) => {
    const body = await file.slice(0, file.size).arrayBuffer();
    signal.throwIfAborted();
    progress(body.byteLength);
  },
  downloads = unusedConversationFileDownloads as ReturnType<
    typeof createConversationFileDownloadService
  >
) {
  return createConversationWorkspaceService({
    request,
    sendUploadBody,
    downloads,
    workbenchConnectionId: () => 'connection-current',
    heartbeatMs: 60_000,
    requestTimeoutMs: 1_000,
    confirmationTimeoutMs: 60_000
  });
}

function writableService(...args: Parameters<typeof service>) {
  const workspace = service(...args);
  vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
  return workspace;
}

describe('Web Conversation Workspace Service', () => {
  it('does not start live mutations from a cached snapshot before Watch admission', async () => {
    const request = vi.fn(async () => {
      throw new Error('UNEXPECTED_REQUEST');
    });
    const workspace = service(request);
    workspace.selectConversation(conversation.nodeId, conversation.id, snapshot as never);
    const actions = [
      () =>
        workspace.sendMessage({ prompt: 'draft', clientMessageId: 'message', attachmentIds: [] }),
      () => workspace.changeQueue({ action: 'delete', queueItemId: 'queued' }),
      () => workspace.updateConfiguration({ modelId: 'model-2' }),
      () => workspace.uploadFile(new File(['data'], 'file.txt'), 'request'),
      () => workspace.deleteFile({ id: 'file', deleteRevision: 'rev' } as never),
      () => workspace.fork('turn', 'item'),
      () => workspace.rollback('turn', null),
      () => workspace.decideApproval('run', 'approval', 'APPROVED'),
      () => workspace.interrupt(),
      () => workspace.switchTemplate('template-2', template.id)
    ];
    for (const action of actions)
      await expect(action()).rejects.toThrow('CONVERSATION_WATCH_NOT_READY');
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the live activity received before the first Watch and resets it on disconnect', () => {
    const workspace = service(async () => undefined as never);
    const event = {
      type: 'conversation.activity',
      nodeId: conversation.nodeId,
      conversationId: conversation.id,
      activity: { status: 'RUNNING', version: 8, updatedAt: 8 }
    };
    workspace.applyDirectoryMessage(event);
    workspace.selectConversation(conversation.nodeId, conversation.id, snapshot as never);
    expect(workspace.snapshot.value?.conversation.activity).toEqual(event.activity);
    workspace.clearActivity(conversation.nodeId);
    expect(workspace.snapshot.value?.conversation.activity.status).toBe('IDLE');
    workspace.applyDirectoryMessage({ ...event, activity: { ...event.activity, version: 1 } });
    expect(workspace.snapshot.value?.conversation.activity.version).toBe(1);
  });
  it('keeps a late rename but not the old connection activity', async () => {
    const response = deferred<unknown>();
    const workspace = service(async () => response.promise as never);
    workspace.selectConversation(conversation.nodeId, conversation.id, snapshot as never);
    const rename = workspace.updateMetadata({ title: 'Renamed' });
    workspace.clearActivity(conversation.nodeId);
    response.resolve({
      ...directoryItem,
      title: 'Renamed',
      directoryVersion: 2,
      activity: { status: 'RUNNING', version: 9, updatedAt: 9 }
    });
    expect(await rename).toMatchObject({
      title: 'Renamed',
      activity: { status: 'IDLE', version: 0 }
    });
  });
  it('keeps the selected chat and pin after deleting its project without a push', async () => {
    const workspace = service(async () => undefined as never);
    const grouped = { ...snapshot, conversation: { ...conversation, projectId: 'p', pinnedAt: 7 } };
    workspace.selectConversation('node-1', 'conversation-1', grouped as never);
    await workspace.deleteProject('p');
    expect(workspace.snapshot.value?.conversation).toMatchObject({ projectId: null, pinnedAt: 7 });
    workspace.selectConversation('node-1', 'conversation-1', grouped as never);
    expect(workspace.snapshot.value?.conversation.projectId).toBeNull();
  });
  it('clears the current content only for an accepted deletion of the same chat', () => {
    const workspace = service(async () => undefined as never);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const deletion = {
      type: 'conversation.directory',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      directoryVersion: 2,
      item: null
    };
    workspace.applyDirectoryMessage({ ...deletion, directoryVersion: 1 });
    workspace.applyDirectoryMessage({ ...deletion, nodeId: 'other' });
    expect(workspace.snapshot.value).toBeDefined();
    workspace.applyDirectoryMessage(deletion);
    expect(workspace.selectedConversationId.value).toBeUndefined();
    expect(workspace.snapshot.value).toBeUndefined();
  });
  it('keeps the newer directory metadata when the first Watch arrives late', () => {
    const workspace = service(async () => undefined as never);
    workspace.rememberConversation({ ...conversation, projectId: 'next', directoryVersion: 2 });
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    expect(workspace.snapshot.value?.conversation.projectId).toBe('next');
  });
  it('Sends only protocol-allowed fields for messages, configuration, metadata, stopping, and permanent deletion', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const updatedConversation = { ...conversation, modelId: 'model-2', updatedAt: 2 };
    const workspace = service(async (path, init) => {
      recordRequest(requests, path, init);
      if (path.endsWith('/messages'))
        return {
          conversation: updatedConversation,
          run: { id: 'run-2', status: 'RUNNING', startedAt: 2, completedAt: null }
        } as never;
      if (path.endsWith('/config')) return { conversation: updatedConversation } as never;
      if (init?.method === 'PATCH')
        return {
          ...directoryItem,
          title: 'Renamed conversation',
          pinnedAt: 2,
          directoryVersion: 2,
          updatedAt: 2
        } as never;
      if (path.endsWith('/interrupt')) return { interrupted: true } as never;
      if (init?.method === 'DELETE') return { deletedConversationId: 'conversation-1' } as never;
      return undefined as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);

    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    await workspace.sendMessage({
      prompt: 'Continue.',
      attachmentIds: ['file-1'],
      clientMessageId: 'message-1',
      modelId: 'model-2'
    });
    await workspace.updateConfiguration({ modelId: 'model-2' });
    await workspace.updateMetadata({ title: 'Renamed conversation', pinned: true });
    expect(workspace.findConversation(conversation.nodeId, conversation.id)).toMatchObject({
      title: 'Renamed conversation',
      pinnedAt: 2
    });
    await expect(workspace.interrupt()).resolves.toBe(true);
    const draft = workspace.composerDraft.forConversation(conversation.nodeId, conversation.id);
    draft.text.value = 'remove';
    await expect(workspace.deleteConversation()).resolves.toEqual({
      deletedConversationId: 'conversation-1'
    });
    expect(draft.text.value).toBe('');
    expect(workspace.selectedConversationId.value).toBeUndefined();
    expect(workspace.snapshot.value).toBeUndefined();
    expect(workspace.findConversation(conversation.nodeId, conversation.id)).toBeUndefined();

    expect(requests).toEqual([
      {
        path: '/api/nodes/node-1/conversations/conversation-1/messages',
        init: {
          method: 'POST',
          headers: { 'X-MAR-Locale': 'en-US' },
          body: JSON.stringify({
            clientMessageId: 'message-1',
            prompt: 'Continue.',
            attachmentIds: ['file-1'],
            modelId: 'model-2'
          })
        }
      },
      {
        path: '/api/nodes/node-1/conversations/conversation-1/config',
        init: {
          method: 'PATCH',
          body: JSON.stringify({ modelId: 'model-2' })
        }
      },
      {
        path: '/api/nodes/node-1/conversations/conversation-1',
        init: {
          method: 'PATCH',
          body: JSON.stringify({ title: 'Renamed conversation', pinned: true })
        }
      },
      {
        path: '/api/nodes/node-1/conversations/conversation-1/interrupt',
        init: { method: 'POST', body: '{}' }
      },
      {
        path: '/api/nodes/node-1/conversations/conversation-1',
        init: { method: 'DELETE', body: '{}' }
      }
    ]);
  });

  it('Sends replacement intent without an app-version gate', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const workspace = service(async (path, init) => {
      recordRequest(requests, path, init);
      return {
        conversation,
        run: { id: 'run-replacement', status: 'RUNNING', startedAt: 2, completedAt: null }
      } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      nodeAppVersion: 'unknown'
    } as never);

    vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
    vi.stubGlobal('document', { documentElement: { lang: 'en', dataset: { theme: 'dark' } } });
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (key: string) =>
        key === '--mar-ui-color-accent'
          ? ' #123abc '
          : key === '--mar-ui-fill-selection'
            ? '#184272'
            : 'not a color'
    }));
    try {
      await workspace.sendMessage({
        prompt: 'Replace the active Run.',
        attachmentIds: [],
        clientMessageId: 'replacement-message-1',
        deliveryIntent: 'REPLACE_CURRENT'
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(requests).toEqual([
      {
        path: '/api/nodes/node-1/conversations/conversation-1/messages',
        init: {
          method: 'POST',
          headers: { 'X-MAR-Locale': 'en-US' },
          body: JSON.stringify({
            clientMessageId: 'replacement-message-1',
            prompt: 'Replace the active Run.',
            miniAppPalette: {
              'ui-color-accent': '#123abc',
              'ui-fill-selection': '#184272'
            },
            attachmentIds: [],
            deliveryIntent: 'REPLACE_CURRENT'
          })
        }
      }
    ]);
  });

  it('Hosted rollback ignores an unknown app version and installs the authoritative snapshot', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const rolledBack = {
      ...snapshot,
      nodeAppVersion: 'unknown',
      turns: [],
      snapshotSequence: 2
    } as const;
    const workspace = writableService(async (path, init) => {
      recordRequest(requests, path, init);
      return rolledBack as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      turns: [
        {
          id: 'turn-2',
          sessionId: 'session-1',
          runId: 'run-2',
          userItemId: 'turn-2:user',
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'full-access',
          rewind: { before: 'turn-1', after: 'turn-2' },
          items: [],
          startedAt: 1,
          completedAt: 2
        }
      ]
    } as never);

    await expect(workspace.rollback('turn-2', 'turn-1')).resolves.toMatchObject(rolledBack);
    expect(requests).toEqual([
      {
        path: '/api/nodes/node-1/conversations/conversation-1/rollback',
        init: {
          method: 'POST',
          body: JSON.stringify({ turnId: 'turn-2', boundary: 'turn-1' })
        }
      }
    ]);
    expect(workspace.snapshot.value).toMatchObject(rolledBack);
    expect(workspace.turns.value).toEqual([]);
  });

  it('keeps hosted history unchanged when rollback fails or returns a different identity', async () => {
    const original = {
      ...snapshot,
      turns: [
        {
          id: 'turn-2',
          sessionId: 'session-1',
          runId: 'run-2',
          userItemId: 'turn-2:user',
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'full-access',
          rewind: { before: 'turn-1', after: 'turn-2' },
          items: [],
          startedAt: 1,
          completedAt: 2
        }
      ]
    } as const;
    const failed = writableService(async () => {
      throw new Error('CONVERSATION_ROLLBACK_TARGET_INVALID');
    });
    failed.selectConversation('node-1', 'conversation-1', original as never);
    const normalizedOriginal = failed.snapshot.value;
    await expect(failed.rollback('turn-2', 'turn-1')).rejects.toThrow(
      'CONVERSATION_ROLLBACK_TARGET_INVALID'
    );
    expect(failed.snapshot.value).toBe(normalizedOriginal);

    const forged = writableService(
      async () =>
        ({
          ...snapshot,
          conversation: { ...conversation, sessionId: 'session-forged' }
        }) as never
    );
    forged.selectConversation('node-1', 'conversation-1', original as never);
    const normalizedForgedOriginal = forged.snapshot.value;
    await expect(forged.rollback('turn-2', 'turn-1')).rejects.toThrow(
      'CONVERSATION_RESPONSE_INVALID'
    );
    expect(forged.snapshot.value).toBe(normalizedForgedOriginal);
  });

  it('replaces observer history on a new history version without discarding ordinary refresh prefixes', () => {
    const workspace = service(async () => undefined as never);
    const turn = {
      id: 'turn-removed',
      sessionId: 'session-1',
      runId: 'run-removed',
      userItemId: null,
      status: 'SUCCEEDED',
      model: null,
      effort: null,
      access: null,
      items: [],
      startedAt: 1,
      completedAt: 2
    } as const;
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      historyVersion: 'epoch:0',
      turns: [turn]
    } as never);
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      historyVersion: 'epoch:0',
      snapshotSequence: 2
    } as never);
    expect(workspace.turns.value.map((value) => value.id)).toEqual([turn.id]);
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      historyVersion: 'epoch:1',
      snapshotSequence: 3
    } as never);
    expect(workspace.turns.value).toEqual([]);
    expect(workspace.historyNextCursor.value).toBeNull();
  });

  it('applies a rollback Watch before its HTTP response and isolates pre-rollback pagination', async () => {
    const rollbackResponse = deferred<unknown>();
    const olderResponse = deferred<unknown>();
    const workspace = writableService(
      async (path) =>
        (path.endsWith('/rollback') ? rollbackResponse.promise : olderResponse.promise) as never
    );
    const turn = {
      id: 'turn-removed',
      sessionId: 'session-1',
      runId: 'run-removed',
      userItemId: null,
      status: 'SUCCEEDED',
      model: null,
      effort: null,
      access: null,
      items: [],
      startedAt: 1,
      completedAt: 2
    } as const;
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      historyVersion: 'epoch:0',
      turns: [turn],
      historyNextCursor: 'older'
    } as never);
    const older = workspace.loadOlderHistory();
    const rollback = workspace.rollback(turn.id, null);
    const committed = { ...snapshot, historyVersion: 'epoch:1', snapshotSequence: 2 };
    workspace.selectConversation('node-1', 'conversation-1', committed as never);
    expect(workspace.turns.value).toEqual([]);
    olderResponse.resolve({ turns: [turn], nextCursor: 'older' });
    rollbackResponse.resolve(committed);
    await Promise.all([older, rollback]);
    expect(workspace.turns.value).toEqual([]);
    expect(workspace.historyNextCursor.value).toBeNull();
  });

  it('does not let a late rollback HTTP snapshot overwrite newer Watch state', async () => {
    const response = deferred<unknown>();
    const workspace = writableService(async () => response.promise as never);
    const original = {
      ...snapshot,
      turns: [
        {
          id: 'turn-2',
          sessionId: 'session-1',
          runId: 'run-2',
          userItemId: 'turn-2:user',
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'full-access',
          rewind: { before: 'turn-1', after: 'turn-2' },
          items: [],
          startedAt: 1,
          completedAt: 2
        }
      ]
    } as const;
    workspace.selectConversation('node-1', 'conversation-1', original as never);
    const rollback = workspace.rollback('turn-2', 'turn-1');
    const newer = {
      ...snapshot,
      conversation: {
        ...conversation,
        title: 'Newer Watch title',
        updatedAt: conversation.updatedAt + 1
      },
      turns: [],
      snapshotSequence: 3
    } as const;
    workspace.selectConversation('node-1', 'conversation-1', newer as never);
    const newerSnapshot = workspace.snapshot.value;
    response.resolve({
      ...snapshot,
      turns: [],
      snapshotSequence: 2
    });

    await expect(rollback).resolves.toMatchObject({ snapshotSequence: 2 });
    expect(workspace.snapshot.value).toBe(newerSnapshot);
    expect(workspace.snapshot.value?.conversation.title).toBe('Newer Watch title');
  });

  it('installs late rollback history while preserving newer non-history state', async () => {
    const rollbackResponse = deferred<unknown>();
    const workspace = writableService(async (path) => {
      if (path.endsWith('/rollback')) return rollbackResponse.promise as never;
      if (path.endsWith('/conversations/conversation-1'))
        return {
          ...directoryItem,
          title: 'Renamed while rollback was pending',
          directoryVersion: 2,
          updatedAt: 3,
          lastActivityAt: 3
        } as never;
      return undefined as never;
    });
    const original = {
      ...snapshot,
      turns: [
        {
          id: 'turn-2',
          sessionId: 'session-1',
          runId: 'run-2',
          userItemId: 'turn-2:user',
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'full-access',
          rewind: { before: 'turn-1', after: 'turn-2' },
          items: [],
          startedAt: 1,
          completedAt: 2
        }
      ]
    } as const;
    workspace.selectConversation('node-1', 'conversation-1', original as never);
    const rollback = workspace.rollback('turn-2', 'turn-1');

    await workspace.updateMetadata({ title: 'Renamed while rollback was pending' });
    rollbackResponse.resolve({
      ...snapshot,
      conversation: { ...conversation, lastActivityAt: 2 },
      turns: [],
      snapshotSequence: 2
    });

    await expect(rollback).resolves.toMatchObject({ turns: [] });
    expect(workspace.turns.value).toEqual([]);
    expect(workspace.snapshot.value?.conversation).toMatchObject({
      title: 'Renamed while rollback was pending',
      updatedAt: 3,
      lastActivityAt: 3
    });
  });

  it.each(['preflight', 'create', 'chunk', 'complete'] as const)(
    'does not continue an old account upload after clearing during %s',
    async (stage) => {
      const started = deferred<void>();
      const release = deferred<void>();
      const paths: string[] = [];
      const upload = {
        uploadId: 'upload-old',
        conversationId: conversation.id,
        name: 'note.txt',
        mimeType: 'text/plain',
        receivedBytes: 0,
        size: 3,
        status: 'UPLOADING'
      };
      const workspace = writableService(async (path) => {
        paths.push(path);
        if (
          (stage === 'preflight' && path.endsWith('/preflight')) ||
          (stage === 'create' && path.endsWith('/uploads')) ||
          (stage === 'complete' && path.endsWith('/complete'))
        ) {
          started.resolve();
          await release.promise;
        }
        if (path.endsWith('/preflight'))
          return { files: [{ name: 'note.txt', status: 'READY' }] } as never;
        if (path.endsWith('/uploads')) return { upload } as never;
        if (stage === 'complete' && path.endsWith('/complete'))
          return {
            upload: {
              ...upload,
              receivedBytes: 3,
              status: 'COMPLETED',
              file: {
                id: 'file-old',
                conversationId: conversation.id,
                category: 'UPLOAD',
                relativePath: upload.name,
                displayName: upload.name,
                mimeType: upload.mimeType,
                size: upload.size,
                source: 'USER',
                createdAt: 1,
                updatedAt: 1
              }
            }
          } as never;
        throw new Error('OLD_ACCOUNT_REQUEST_CONTINUED');
      });
      workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
      const file = {
        name: 'note.txt',
        size: 3,
        type: 'text/plain',
        slice: () => ({
          arrayBuffer: async () => {
            if (stage === 'chunk') {
              started.resolve();
              await release.promise;
            }
            return Uint8Array.from([97, 98, 99]).buffer;
          }
        })
      } as unknown as File;
      const operation = workspace.uploadFile(file, 'old-account-upload').then(
        () => 'COMPLETED',
        (error: Error) => error.message
      );
      await started.promise;
      workspace.clear();
      workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
      const acceptedPaths = [...paths];
      release.resolve();
      expect(await operation).toBe('UPLOAD_CANCELLED');
      expect(paths).toEqual(acceptedPaths);
      expect(workspace.snapshot.value?.files).toEqual([]);
    }
  );

  it('retains a pending upload creation identity for cancellation when its page is disposed', async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const controller = new AbortController();
    const paths: string[] = [];
    const workspace = writableService(async (path, init) => {
      paths.push(path);
      if (path.endsWith('/preflight'))
        return { files: [{ name: 'note.txt', status: 'READY' }] } as never;
      if (path.endsWith('/uploads')) {
        started.resolve();
        await release.promise;
        if (init?.signal?.aborted)
          throw new DOMException('Creation response aborted', 'AbortError');
        return {
          upload: {
            uploadId: 'upload-created',
            conversationId: conversation.id,
            name: 'note.txt',
            mimeType: 'text/plain',
            receivedBytes: 0,
            size: 3,
            status: 'UPLOADING'
          }
        } as never;
      }
      return undefined as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const progress = vi.fn();
    const pending = workspace.uploadFile(
      { name: 'note.txt', size: 3, type: 'text/plain' } as File,
      'disposed-page-upload',
      progress,
      controller.signal
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await started.promise;
    controller.abort();
    release.resolve();
    await rejected;
    expect(paths.map((path) => path.split('/').at(-1))).toEqual(['preflight', 'uploads', 'cancel']);
    expect(progress).not.toHaveBeenCalled();
  });

  it('does not cancel an accepted upload completion when its page is disposed', async () => {
    const controller = new AbortController();
    const paths: string[] = [];
    const file = {
      id: 'file-accepted',
      conversationId: conversation.id,
      category: 'UPLOAD',
      relativePath: 'empty.txt',
      displayName: 'empty.txt',
      mimeType: 'text/plain',
      size: 0,
      source: 'USER',
      createdAt: 2,
      updatedAt: 2
    } as const;
    const upload = {
      uploadId: 'upload-accepted',
      conversationId: conversation.id,
      name: file.displayName,
      mimeType: file.mimeType,
      receivedBytes: 0,
      size: 0,
      status: 'UPLOADING'
    } as const;
    const workspace = writableService(async (path, init) => {
      paths.push(path);
      if (path.endsWith('/preflight'))
        return { files: [{ name: file.displayName, status: 'READY' }] } as never;
      if (path.endsWith('/uploads')) return { upload } as never;
      if (path.endsWith('/complete')) {
        controller.abort();
        init?.signal?.throwIfAborted();
        return { upload: { ...upload, status: 'COMPLETED', file } } as never;
      }
      throw new Error('UNEXPECTED_UPLOAD_REQUEST');
    });
    workspace.selectConversation('node-1', conversation.id, snapshot as never);

    await expect(
      workspace.uploadFile(
        { name: file.displayName, size: file.size, type: file.mimeType } as File,
        'accepted-completion',
        undefined,
        controller.signal
      )
    ).resolves.toMatchObject({ status: 'COMPLETED', file });
    expect(paths.map((path) => path.split('/').at(-1))).toEqual([
      'preflight',
      'uploads',
      'complete'
    ]);
    expect(workspace.snapshot.value?.files).toEqual([file]);
  });

  it('cancels before completion if the page is disposed by the final upload progress callback', async () => {
    const controller = new AbortController();
    const paths: string[] = [];
    const workspace = writableService(async (path) => {
      paths.push(path);
      if (path.endsWith('/preflight'))
        return { files: [{ name: 'empty.txt', status: 'READY' }] } as never;
      if (path.endsWith('/uploads'))
        return {
          upload: {
            uploadId: 'upload-cancelled',
            conversationId: conversation.id,
            name: 'empty.txt',
            mimeType: 'text/plain',
            receivedBytes: 0,
            size: 0,
            status: 'UPLOADING'
          }
        } as never;
      if (path.endsWith('/cancel')) return undefined as never;
      throw new Error('UNEXPECTED_UPLOAD_REQUEST');
    });
    workspace.selectConversation('node-1', conversation.id, snapshot as never);

    await expect(
      workspace.uploadFile(
        { name: 'empty.txt', size: 0, type: 'text/plain' } as File,
        'cancel-before-completion',
        () => controller.abort(),
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(paths.map((path) => path.split('/').at(-1))).toEqual(['preflight', 'uploads', 'cancel']);
    expect(workspace.snapshot.value?.files).toEqual([]);
  });

  it('Uploads in preflight, creation, binary stream, and completion order, and strictly parses file reads', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const uploadedFile = {
      id: 'file-uploaded',
      conversationId: 'conversation-1',
      category: 'UPLOAD',
      relativePath: 'note.txt',
      displayName: 'note.txt',
      mimeType: 'text/plain',
      size: 3,
      source: 'USER',
      createdAt: 2,
      updatedAt: 2
    } as const;
    const workspace = writableService(
      async (path, init) => {
        recordRequest(requests, path, init);
        if (path.endsWith('/uploads/preflight'))
          return { files: [{ name: 'note.txt', status: 'READY' }] } as never;
        if (path.endsWith('/uploads'))
          return {
            upload: {
              uploadId: 'upload-1',
              conversationId: 'conversation-1',
              name: 'note.txt',
              mimeType: 'text/plain',
              receivedBytes: 0,
              size: 3,
              status: 'UPLOADING'
            }
          } as never;
        if (path.endsWith('/complete'))
          return {
            upload: {
              uploadId: 'upload-1',
              conversationId: 'conversation-1',
              name: 'note.txt',
              mimeType: 'text/plain',
              receivedBytes: 3,
              size: 3,
              status: 'COMPLETED',
              file: uploadedFile
            }
          } as never;
        return undefined as never;
      },
      async (target, selectedFile, _signal, progress) => {
        expect(target).toEqual({
          nodeId: 'node-1',
          conversationId: 'conversation-1',
          uploadId: 'upload-1'
        });
        expect(requests.map(({ path }) => path.split('/').at(-1))).toEqual([
          'preflight',
          'uploads'
        ]);
        expect(
          new Uint8Array(await selectedFile.slice(0, selectedFile.size).arrayBuffer())
        ).toEqual(new TextEncoder().encode('abc'));
        progress(selectedFile.size);
      },
      {
        ...unusedConversationFileDownloads,
        async describe(target) {
          expect(target).toEqual({
            nodeId: 'node-1',
            conversationId: 'conversation-1',
            fileId: 'file-uploaded'
          });
          return uploadedFile;
        },
        async readRange(nodeId, file, offset, limit) {
          expect([nodeId, file, offset, limit]).toEqual(['node-1', uploadedFile, 0, 512 * 1024]);
          return new TextEncoder().encode('abc');
        }
      }
    );
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const file = {
      name: 'note.txt',
      size: 3,
      type: 'text/plain',
      arrayBuffer: async () => {
        throw new Error('FULL_FILE_READ_FORBIDDEN');
      },
      slice: () => ({
        arrayBuffer: async () => Uint8Array.from([97, 98, 99]).buffer
      })
    } as unknown as File;

    await expect(workspace.uploadFile(file, 'upload-request-1')).resolves.toMatchObject({
      status: 'COMPLETED',
      file: { id: 'file-uploaded' }
    });
    await expect(workspace.readFile('file-uploaded')).resolves.toMatchObject({
      bytes: new TextEncoder().encode('abc'),
      eof: true
    });

    expect(requests.map((entry) => entry.path)).toEqual([
      '/api/nodes/node-1/conversations/conversation-1/uploads/preflight',
      '/api/nodes/node-1/conversations/conversation-1/uploads',
      '/api/nodes/node-1/conversations/conversation-1/uploads/upload-1/complete'
    ]);
  });

  it('deletes only the stable target file ID from the current snapshot', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const deletedFile = {
      deleteRevision: 'rev-1',
      id: 'file-output',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'result.txt',
      displayName: 'result.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      createdAt: 2,
      updatedAt: 2
    } as const;
    const remainingFile = {
      ...deletedFile,
      id: 'file-upload',
      category: 'UPLOAD',
      relativePath: 'input.txt',
      displayName: 'input.txt',
      source: 'USER'
    } as const;
    const workspace = writableService(async (path, init) => {
      recordRequest(requests, path, init);
      return {
        deletedFileId: deletedFile.id,
        files: [remainingFile]
      } as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', {
      ...snapshot,
      files: [deletedFile, remainingFile]
    } as never);

    await expect(workspace.deleteFile(deletedFile)).resolves.toEqual({
      deletedFileId: deletedFile.id,
      files: [remainingFile]
    });
    expect(workspace.snapshot.value?.files).toEqual([remainingFile]);
    expect(requests).toEqual([
      {
        path: '/api/nodes/node-1/conversations/conversation-1/files/file-output',
        init: { method: 'DELETE', body: JSON.stringify({ expectedRevision: 'rev-1' }) }
      }
    ]);
  });

  describe('file deletion response ordering', () => {
    const target = {
      id: 'file-target',
      deleteRevision: 'rev-2',
      conversationId: conversation.id,
      category: 'OUTPUT',
      relativePath: 'target.txt',
      displayName: 'target.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      createdAt: 2,
      updatedAt: 2
    } as const;
    it('never submits an unversioned delete for an older projection', async () => {
      const request = vi.fn();
      const workspace = writableService(request);
      const { deleteRevision, ...legacy } = target;
      workspace.selectConversation('node-1', conversation.id, {
        ...snapshot,
        files: [legacy]
      } as never);
      await expect(workspace.deleteFile(legacy)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
      expect(request).not.toHaveBeenCalled();
    });
    const existing = { ...target, id: 'file-existing', relativePath: 'existing.txt' };
    const added = { ...target, id: 'file-added', relativePath: 'added.txt' };
    const initial = { ...snapshot, files: [target, existing] };

    it('refreshes only the selected file list and rejects mismatched responses', async () => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ files: [added] })
        .mockResolvedValueOnce({ files: [{ ...target, conversationId: 'wrong' }] });
      const workspace = service(request);
      workspace.selectConversation(
        'node-1',
        conversation.id,
        conversationSnapshotSchema.parse(initial)
      );
      await workspace.refreshFiles();
      expect(request.mock.calls[0]?.[0]).toBe(
        '/api/nodes/node-1/conversations/conversation-1/files'
      );
      expect(workspace.snapshot.value?.files).toEqual([added]);
      await expect(workspace.refreshFiles()).rejects.toThrow('CONVERSATION_RESPONSE_INVALID');
      expect(workspace.snapshot.value?.files).toEqual([added]);
    });
    it('ignores a late folder refresh when a newer list has already arrived', async () => {
      const pending = deferred<unknown>();
      const workspace = service(
        vi
          .fn()
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce({ files: [added] })
      );
      workspace.selectConversation(
        'node-1',
        conversation.id,
        conversationSnapshotSchema.parse(initial)
      );
      const earlier = workspace.refreshFiles();
      await workspace.refreshFiles();
      pending.resolve({ files: [] });
      await earlier;
      expect(workspace.snapshot.value?.files).toEqual([added]);
    });

    it('keeps a replacement at the same path when deletion finishes after a refresh', async () => {
      const response = deferred<unknown>();
      const replacement = { ...target, deleteRevision: 'rev-3' };
      const workspace = writableService(
        vi
          .fn()
          .mockReturnValueOnce(response.promise)
          .mockResolvedValueOnce({ files: [replacement, existing] })
      );
      workspace.selectConversation(
        'node-1',
        conversation.id,
        conversationSnapshotSchema.parse(initial)
      );
      const deleting = workspace.deleteFile(target);
      await workspace.refreshFiles();
      response.resolve({ deletedFileId: target.id, files: [existing] });
      await deleting;
      expect(workspace.snapshot.value?.files).toEqual([replacement, existing]);
    });

    it('preserves newer files Watch additions and metadata when an older deletion response arrives', async () => {
      const response = deferred<unknown>();
      let watchId = '';
      const workspace = service(async (path, init) => {
        if (!path.endsWith('/watch')) return response.promise as never;
        watchId = (JSON.parse(String(init?.body)) as { watchId: string }).watchId;
        return {
          accepted: true,
          watchId,
          nodeGeneration: 'generation-current',
          expiresAt: Date.now() + 45_000
        } as never;
      });
      workspace.selectConversation('node-1', conversation.id);
      try {
        const watching = workspace.beginSelectedConversationWatch();
        await Promise.resolve();
        const identity = {
          workbenchConnectionId: 'connection-current',
          watchId,
          nodeGeneration: 'generation-current',
          nodeId: 'node-1',
          conversationId: conversation.id,
          expiresAt: Date.now() + 45_000
        };
        expect(
          workspace.handleWatchEvent({
            type: 'watch.conversation.snapshot',
            ...identity,
            revision: 1,
            snapshotSequence: 1,
            payload: initial
          })
        ).toBe(true);
        await watching;
        const deleting = workspace.deleteFile(target);
        const updated = { ...existing, size: 42, updatedAt: 3 };
        const error = { code: 'FILE_SCAN_PARTIAL', message: 'A file could not be scanned.' };
        expect(
          workspace.handleWatchEvent({
            type: 'watch.conversation.event',
            ...identity,
            event: {
              sequence: 2,
              category: 'conversation',
              payload: {
                conversationId: conversation.id,
                kind: 'files',
                files: [target, updated, added],
                error
              }
            }
          })
        ).toBe(true);
        expect(workspace.snapshot.value?.files).toEqual([target, updated, added]);
        const authoritative = workspace.snapshot.value;
        response.resolve({ deletedFileId: target.id, files: [existing] });
        await expect(deleting).resolves.toEqual({ deletedFileId: target.id, files: [existing] });
        expect(workspace.snapshot.value).toEqual({ ...authoritative, files: [updated, added] });
      } finally {
        workspace.stopSelectedConversationWatch();
      }
    });

    it.each(['request failure', 'wrong file ID', 'wrong conversation ID'] as const)(
      'keeps the current files unchanged after %s',
      async (failure) => {
        const error = new Error('Deletion failed');
        const workspace = writableService(async () => {
          if (failure === 'request failure') throw error;
          return {
            deletedFileId: failure === 'wrong file ID' ? 'another-file' : target.id,
            files:
              failure === 'wrong conversation ID'
                ? [{ ...existing, conversationId: 'another-conversation' }]
                : [existing]
          } as never;
        });
        workspace.selectConversation('node-1', conversation.id, initial as never);
        const before = workspace.snapshot.value;
        await expect(workspace.deleteFile(target)).rejects.toThrow(
          failure === 'request failure' ? error : 'CONVERSATION_RESPONSE_INVALID'
        );
        expect(workspace.snapshot.value).toBe(before);
      }
    );

    it('does not apply a late deletion response to another selected conversation', async () => {
      const response = deferred<unknown>();
      const workspace = writableService(async () => response.promise as never);
      workspace.selectConversation('node-1', conversation.id, initial as never);
      const deleting = workspace.deleteFile(target);
      workspace.selectConversation('node-2', 'conversation-2', {
        ...snapshot,
        conversation: { ...conversation, id: 'conversation-2', nodeId: 'node-2' },
        files: [{ ...target, conversationId: 'conversation-2' }]
      } as never);
      const selected = workspace.snapshot.value;
      response.resolve({ deletedFileId: target.id, files: [existing] });
      await expect(deleting).resolves.toMatchObject({ deletedFileId: target.id });
      expect(workspace.snapshot.value).toBe(selected);
      expect(workspace.selectedConversationId.value).toBe('conversation-2');
    });
  });

  it('restores the current Hosted Watch when permanent deletion fails so writes cannot continue without a live subscription', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    let currentWatchId = '';
    let watchGeneration = 0;
    const workspace = service(async (path, init) => {
      recordRequest(requests, path, init);
      if (path.endsWith('/watch') && init?.method === 'POST') {
        currentWatchId = (JSON.parse(String(init.body)) as { watchId: string }).watchId;
        watchGeneration += 1;
        return {
          accepted: true,
          watchId: currentWatchId,
          nodeGeneration: `generation-${watchGeneration}`,
          expiresAt: Date.now() + 45_000
        } as never;
      }
      if (path.endsWith('/watch') && init?.method === 'DELETE') return { unwatched: true } as never;
      if (init?.method === 'DELETE') throw new Error('NETWORK_RESPONSE_LOST');
      return undefined as never;
    });
    workspace.selectConversation('node-1', 'conversation-1');
    const initial = workspace.beginSelectedConversationWatch();
    await Promise.resolve();
    workspace.handleWatchEvent({
      type: 'watch.conversation.snapshot',
      workbenchConnectionId: 'connection-current',
      watchId: currentWatchId,
      nodeGeneration: 'generation-1',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      revision: 1,
      snapshotSequence: 1,
      expiresAt: Date.now() + 45_000,
      payload: snapshot
    });
    await initial;

    const draft = workspace.composerDraft.forConversation('node-1', 'conversation-1');
    draft.text.value = 'keep';
    await expect(workspace.deleteConversation()).rejects.toThrow('NETWORK_RESPONSE_LOST');
    expect(draft.text.value).toBe('keep');
    await Promise.resolve();

    expect(
      requests.filter((entry) => entry.path.endsWith('/watch') && entry.init?.method === 'POST')
    ).toHaveLength(2);
  });

  it('Attempts to cancel the temporary Node upload after its stream fails', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const workspace = writableService(
      async (path, init) => {
        recordRequest(requests, path, init);
        if (path.endsWith('/uploads/preflight'))
          return { files: [{ name: 'broken.txt', status: 'READY' }] } as never;
        if (path.endsWith('/uploads'))
          return {
            upload: {
              uploadId: 'upload-broken',
              conversationId: 'conversation-1',
              name: 'broken.txt',
              mimeType: 'text/plain',
              receivedBytes: 0,
              size: 3,
              status: 'UPLOADING'
            }
          } as never;
        if (path.endsWith('/cancel'))
          return {
            upload: {
              uploadId: 'upload-broken',
              conversationId: 'conversation-1',
              name: 'broken.txt',
              mimeType: 'text/plain',
              receivedBytes: 0,
              size: 3,
              status: 'CANCELLED'
            }
          } as never;
        return undefined as never;
      },
      async () => {
        throw new Error('NETWORK_FAILED');
      }
    );
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const file = {
      name: 'broken.txt',
      size: 3,
      type: 'text/plain',
      slice: () => ({
        arrayBuffer: async () => Uint8Array.from([97, 98, 99]).buffer
      })
    } as unknown as File;

    await expect(workspace.uploadFile(file, 'upload-request-broken')).rejects.toThrow(
      'NETWORK_FAILED'
    );
    expect(requests.at(-1)).toEqual({
      path: '/api/nodes/node-1/conversations/conversation-1/uploads/upload-broken/cancel',
      init: { method: 'POST', body: '{}' }
    });
  });

  it('Stops later chunks when canceled during file reading and cleans up the temporary Node upload', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const content = deferred<ArrayBuffer>();
    const reading = deferred<void>();
    const workspace = writableService(async (path, init) => {
      recordRequest(requests, path, init);
      if (path.endsWith('/uploads/preflight'))
        return { files: [{ name: 'cancelled.txt', status: 'READY' }] } as never;
      if (path.endsWith('/uploads'))
        return {
          upload: {
            uploadId: 'upload-cancelled',
            conversationId: 'conversation-1',
            name: 'cancelled.txt',
            mimeType: 'text/plain',
            receivedBytes: 0,
            size: 3,
            status: 'UPLOADING'
          }
        } as never;
      if (path.endsWith('/cancel'))
        return {
          upload: {
            uploadId: 'upload-cancelled',
            conversationId: 'conversation-1',
            name: 'cancelled.txt',
            mimeType: 'text/plain',
            receivedBytes: 0,
            size: 3,
            status: 'CANCELLED'
          }
        } as never;
      throw new Error('UNEXPECTED_UPLOAD_REQUEST');
    });
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);
    const file = {
      name: 'cancelled.txt',
      size: 3,
      type: 'text/plain',
      slice: () => ({
        arrayBuffer: async () => {
          reading.resolve();
          return content.promise;
        }
      })
    } as unknown as File;
    const controller = new AbortController();
    const operation = workspace.uploadFile(
      file,
      'upload-request-cancelled',
      undefined,
      controller.signal
    );
    await reading.promise;
    controller.abort();
    content.resolve(Uint8Array.from([97, 98, 99]).buffer);

    await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests.at(-1)).toEqual({
      path: '/api/nodes/node-1/conversations/conversation-1/uploads/upload-cancelled/cancel',
      init: { method: 'POST', body: '{}' }
    });
    expect(requests.some((entry) => entry.path.includes('/chunks?offset='))).toBe(false);
  });

  it('Rejects metadata for a different file before opening a Hosted read stream', async () => {
    const openStream = vi.fn();
    const downloads = createConversationFileDownloadService({
      http: {
        request: async () =>
          ({
            id: 'other-file',
            conversationId: 'conversation-1',
            category: 'OUTPUT',
            relativePath: 'result.txt',
            displayName: 'result.txt',
            mimeType: 'text/plain',
            size: 3,
            source: 'AGENT',
            createdAt: 2,
            updatedAt: 2
          }) as never
      },
      openStream
    });
    const workspace = service(async () => undefined as never, undefined, downloads);
    workspace.selectConversation('node-1', 'conversation-1', snapshot as never);

    await expect(workspace.readFile('file-1', 1, 1)).rejects.toThrow(
      'CONVERSATION_RESPONSE_INVALID'
    );
    expect(openStream).not.toHaveBeenCalled();
  });
});

function recordRequest(
  requests: Array<{ path: string; init?: RequestInit }>,
  path: string,
  init?: RequestInit
): void {
  requests.push(init === undefined ? { path } : { path, init });
}

describe('Hosted template changes', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
  const target = {
    ...template,
    id: 'template-2',
    name: 'Second template',
    currentVersionId: 'version-2'
  };
  // Version is display metadata; admission and live state determine availability.
  const initial = { ...snapshot, nodeAppVersion: 'unknown' };
  it.each(['quota', 'authentication'])(
    'retires an account template change without unlocking a new change after an old %s failure',
    async (kind) => {
      const old = deferred<void>();
      const current = deferred<void>();
      const oldFailure =
        kind === 'authentication'
          ? new Error('Old authentication context')
          : new ApiError('CONVERSATION_QUOTA_EXCEEDED', 'Old quota');
      const request = vi
        .fn()
        .mockImplementationOnce(async () => {
          await old.promise;
          throw oldFailure;
        })
        .mockImplementationOnce(async () => {
          await current.promise;
          throw new ApiError('CONVERSATION_QUOTA_EXCEEDED', 'New quota');
        });
      const workspace = service(request as ConversationRequest);
      workspace.selectConversation('node-1', 'conversation-1', initial as never);
      vi.spyOn(workspace.watchReady, 'value', 'get').mockReturnValue(true);
      const previous = workspace.switchTemplate(target.id, template.id);
      const previousResult = expect(previous).rejects.toBe(oldFailure);
      workspace.clear();
      workspace.selectConversation('node-1', 'conversation-1', initial as never);
      expect(workspace.templateChanging.value).toBe(false);
      const next = workspace.switchTemplate(target.id, template.id);
      const nextResult = expect(next).rejects.toThrow('New quota');
      old.resolve();
      await previousResult;
      expect(workspace.templateChanging.value).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      current.resolve();
      await nextResult;
      expect(workspace.templateChanging.value).toBe(false);
    }
  );

  const changed = {
    ...initial,
    conversation: {
      ...conversation,
      templateId: target.id,
      templateName: target.name,
      activeVersionId: 'version-2',
      title: 'Latest Watch title',
      updatedAt: 3
    },
    template: target,
    snapshotSequence: 2
  };

  function harness(
    options: { pending?: Promise<unknown>; failure?: Error; commit?: boolean } = {}
  ) {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const watches: Array<Record<string, unknown>> = [];
    let committed = false;
    const result = {
      conversation: { ...changed.conversation, title: 'Older HTTP title' },
      template: target,
      models: initial.models
    };
    const workspace = service(async (path, init) => {
      recordRequest(requests, path, init);
      if (path === '/api/conversation-templates')
        return {
          templates: [template, target, { ...target, id: 'foreign-template', nodeId: 'other-node' }]
        } as never;
      if (path.endsWith('/template')) {
        committed = options.commit !== false;
        await options.pending;
        if (options.failure) throw options.failure;
        return result as never;
      }
      if (path.endsWith('/watch') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body['mode'] === 'initial') {
          const frame = {
            type: 'watch.conversation.snapshot',
            workbenchConnectionId: 'connection-current',
            watchId: body['watchId'],
            nodeGeneration: 'generation-current',
            nodeId: 'node-1',
            conversationId: 'conversation-1',
            revision: 1,
            snapshotSequence: committed ? 2 : 1,
            expiresAt: Date.now() + 60_000,
            payload: committed ? changed : initial
          };
          watches.push(frame);
          queueMicrotask(() => workspace.handleWatchEvent(frame));
          return {
            accepted: true,
            watchId: body['watchId'],
            nodeGeneration: 'generation-current',
            expiresAt: Date.now() + 60_000
          } as never;
        }
      }
      return undefined as never;
    });
    workspace.selectConversation('node-1', 'conversation-1', initial as never);
    cleanups.push(() => workspace.stopSelectedConversationWatch());
    return { workspace, requests, watches };
  }

  it('filters options to the selected Node without changing the selected model', async () => {
    const h = harness();
    expect((await h.workspace.listTemplateOptions()).map((item) => item.id)).toEqual([
      'template-1',
      'template-2'
    ]);
    expect(h.workspace.snapshot.value?.conversation.modelId).toBe(conversation.modelId);
    expect(h.requests.map((item) => item.path)).toEqual(['/api/conversation-templates']);
  });

  it('submits only the source and target, then restores one Watch instead of installing the HTTP snapshot', async () => {
    const h = harness();
    await h.workspace.beginSelectedConversationWatch();
    await h.workspace.switchTemplate(target.id, template.id);
    expect(
      h.requests
        .filter((item) => item.path.endsWith('/template'))
        .map((item) => JSON.parse(String(item.init?.body)))
    ).toEqual([{ expectedTemplateId: template.id, templateId: target.id }]);
    expect(h.watches).toHaveLength(2);
    expect(h.workspace.watchReady.value).toBe(true);
    expect(h.workspace.snapshot.value?.conversation).toMatchObject(changed.conversation);
    expect(h.workspace.templateChanging.value).toBe(false);
  });

  it('coalesces the invalidation signal and the late successful HTTP response', async () => {
    const pending = deferred<unknown>();
    const h = harness({ pending: pending.promise });
    await h.workspace.beginSelectedConversationWatch();
    const sending = h.workspace.switchTemplate(target.id, template.id);
    expect(h.workspace.templateChanging.value).toBe(true);
    await expect(h.workspace.updateConfiguration({ modelId: 'model-1' })).rejects.toThrow(
      'CONVERSATION_STATE_INVALID'
    );
    const old = h.watches[0]!;
    h.workspace.handleWatchEvent({
      ...old,
      type: 'watch.conversation.event',
      event: {
        sequence: 2,
        category: 'conversation',
        payload: { kind: 'template-changed', conversationId: conversation.id }
      }
    });
    await Promise.resolve();
    await Promise.resolve();
    pending.resolve(undefined);
    await sending;
    expect(h.watches).toHaveLength(2);
    expect(h.workspace.snapshot.value?.conversation.title).toBe('Latest Watch title');
  });

  it('does not select the old conversation again when its write completes after navigation', async () => {
    const pending = deferred<unknown>();
    const h = harness({ pending: pending.promise });
    await h.workspace.beginSelectedConversationWatch();
    const sending = h.workspace.switchTemplate(target.id, template.id);
    h.workspace.selectConversation('node-1', 'conversation-other', {
      ...initial,
      conversation: { ...conversation, id: 'conversation-other', sessionId: 'session-other' }
    } as never);
    pending.resolve(undefined);
    await sending;
    expect(h.workspace.selectedConversationId.value).toBe('conversation-other');
    expect(h.workspace.snapshot.value?.conversation.templateId).toBe(template.id);
    expect(h.watches).toHaveLength(1);
  });

  it.each([
    'quota',
    'transport',
    'NODE_RESPONSE_INVALID',
    'INTERNAL_ERROR',
    'NODE_SEND_FAILED',
    'NODE_CONTROL_CLOSED'
  ])('does not retry a failed write; reconciles only an uncertain result: %s', async (kind) => {
    const uncertain = kind !== 'quota';
    const failure =
      kind === 'transport'
        ? new TypeError('Connection lost')
        : new ApiError(kind === 'quota' ? 'CONVERSATION_QUOTA_EXCEEDED' : kind, 'Request failed.');
    const h = harness({ failure, commit: uncertain });
    await h.workspace.beginSelectedConversationWatch();
    await expect(h.workspace.switchTemplate(target.id, template.id)).rejects.toBe(failure);
    expect(h.requests.filter((item) => item.path.endsWith('/template'))).toHaveLength(1);
    expect(h.watches).toHaveLength(uncertain ? 2 : 1);
    expect(h.workspace.snapshot.value?.conversation.templateId).toBe(
      uncertain ? target.id : template.id
    );
    expect(h.workspace.templateChanging.value).toBe(false);
  });
});
