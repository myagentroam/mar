import { unusedConversationFileDownloads } from '../support/conversation-file-downloads.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConversationEntryService } from '../../src/service/conversation-entry-service.js';
import { createConversationWorkspaceService } from '../../src/service/conversation-workspace-service.js';
import * as imageCompatibility from '../../src/util/composer-image-compatibility.js';
import { conversationSnapshotSchema, type ConversationSnapshot } from '@myagentroam/protocol';

const template = {
  id: 't',
  nodeId: 'n',
  name: 'Template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'v',
  available: true,
  createdAt: 1,
  updatedAt: 1
} as const;
const snapshot: ConversationSnapshot = {
  conversation: {
    id: 'c',
    nodeId: 'n',
    sessionId: 's',
    templateId: 't',
    templateName: 'Template',
    activeVersionId: 'v',
    title: 'New',
    titleSource: 'DEFAULT',
    pinnedAt: null,
    projectId: null,
    directoryVersion: 1,
    status: 'ACTIVE',
    activity: { status: 'IDLE', updatedAt: 0, version: 0 },
    modelId: 'm',
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  },
  template,
  run: null,
  turns: [],
  historyNextCursor: null,
  files: [],
  models: [
    {
      id: 'm',
      name: 'Model',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://model.test',
      modelId: 'model',
      contextWindowTokens: 10000,
      maxOutputTokens: 1000,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      conversationModel: true,
      subagentModel: false,
      unifiedCompact: false,
      titleGeneration: false,
      codeMode: false,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true,
      sortOrder: 0
    }
  ],
  error: null,
  snapshotSequence: 1
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.restoreAllMocks();
});

function fixture(
  history: Pick<
    Parameters<typeof createConversationWorkspaceService>[0],
    'composerSendHistory'
  > = {}
) {
  let failWatch = false;
  let watchAckGate: Promise<void> | undefined;
  let failMessage = false;
  let failCreate = false;
  let failUpload = false;
  let interruption: 'cancelled' | 'lost-cancel' | 'lost-complete' | undefined;
  const receipts = new Map<unknown, 'CANCELLED' | 'COMPLETED'>();
  let requestId: unknown;
  let createGate: Promise<void> | undefined;
  let uploadGate: Promise<void> | undefined;
  let templateGate: Promise<void> | undefined;
  const writes: {
    path: string;
    body: Record<string, unknown>;
    signal?: AbortSignal | null | undefined;
  }[] = [];
  const bodyStreams: AbortSignal[] = [];
  const file = {
    id: 'f',
    conversationId: 'c',
    category: 'ATTACHMENT',
    source: 'USER',
    displayName: 'draft.txt',
    relativePath: 'uploads/draft.txt',
    mimeType: 'text/plain',
    size: 5,
    createdAt: 1,
    updatedAt: 1
  };
  let receivedBytes = 0;
  const upload = (completed = false) => ({
    uploadId: 'u',
    conversationId: 'c',
    name: file.displayName,
    mimeType: file.mimeType,
    size: 5,
    receivedBytes,
    status: completed ? 'COMPLETED' : 'UPLOADING',
    ...(completed ? { file } : {})
  });
  const request = vi.fn(async (path: string, init?: RequestInit): Promise<never> => {
    if (path === '/api/conversation-templates') {
      await templateGate;
      return { templates: [template] } as never;
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (init?.method === 'POST' && !path.endsWith('/watch'))
      writes.push({ path, body, signal: init?.signal });
    if (path.endsWith('/watch')) {
      if (init?.method === 'DELETE') return undefined as never;
      if (failWatch) throw new Error('WATCH_FAILED');
      workspace.handleWatchEvent({
        type: 'watch.conversation.snapshot',
        workbenchConnectionId: 'connection',
        watchId: body['watchId'],
        nodeGeneration: 'generation',
        nodeId: 'n',
        conversationId: 'c',
        snapshotSequence: 1,
        payload: snapshot
      });
      const gate = watchAckGate;
      watchAckGate = undefined;
      await gate;
      return {
        accepted: true,
        watchId: body['watchId'],
        nodeGeneration: 'generation',
        expiresAt: Date.now() + 45000
      } as never;
    }
    if (path === '/api/nodes/n/conversations') {
      await createGate;
      if (failCreate) throw new TypeError('Failed to fetch');
      return snapshot as never;
    }
    if (path.endsWith('/uploads/preflight'))
      return {
        files: (body['files'] as { name: string }[]).map(({ name }) => ({ name, status: 'READY' }))
      } as never;
    if (path.endsWith('/uploads')) {
      expect(body['purpose']).toBe('MESSAGE_ATTACHMENT');
      if (failUpload) throw new TypeError('Failed to fetch');
      requestId = body['clientRequestId'];
      const status = receipts.get(requestId);
      if (status) return { upload: { ...upload(status === 'COMPLETED'), status } } as never;
      file.displayName = String(body['name']);
      file.mimeType = String(body['mimeType']);
      file.relativePath = `uploads/${file.displayName}`;
      return { upload: upload() } as never;
    }
    if (path.endsWith('/cancel')) {
      if (receipts.get(requestId) === 'COMPLETED')
        throw new Error('CONVERSATION_UPLOAD_STATE_INVALID');
      receipts.set(requestId, 'CANCELLED');
      if (interruption === 'lost-cancel') throw new TypeError('Failed to fetch');
      return { upload: { ...upload(), status: 'CANCELLED' } } as never;
    }
    if (path.endsWith('/complete')) {
      if (interruption === 'lost-complete') {
        receipts.set(requestId, 'COMPLETED');
        throw new Error('NETWORK_FAILED');
      }
      return { upload: upload(true) } as never;
    }
    if (path.endsWith('/messages')) {
      if (failMessage) throw new TypeError('Failed to fetch');
      return {
        conversation: snapshot.conversation,
        run: { id: 'r', status: 'RUNNING', startedAt: 2, completedAt: null }
      } as never;
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const workspace = createConversationWorkspaceService({
    ...history,
    downloads: unusedConversationFileDownloads,
    sendUploadBody: async (_target, selectedFile, signal, progress) => {
      bodyStreams.push(signal);
      expect(writes.at(-1)?.path.endsWith('/uploads')).toBe(true);
      if (interruption === 'cancelled' || interruption === 'lost-cancel')
        throw new TypeError('Failed to fetch');
      await uploadGate;
      signal.throwIfAborted();
      receivedBytes = selectedFile.size;
      progress(receivedBytes);
    },
    request,
    workbenchConnectionId: () => 'connection',
    heartbeatMs: 60000,
    requestTimeoutMs: 1000,
    confirmationTimeoutMs: 15000
  });
  const select = vi.fn(async (created: ConversationSnapshot) => {
    workspace.selectConversation('n', 'c', created);
    await workspace.beginSelectedConversationWatch();
  });
  const onProjectFallback = vi.fn();
  const entry = createConversationEntryService(request, {
    submission: { workspace, select, onProjectFallback }
  });
  entry.setTemplates([template]);
  entry.prompt.value = 'Original draft';
  entry.addFiles([new File(['draft'], 'draft.txt', { type: 'text/plain' })]);
  stops.push(() => {
    entry.dispose();
    workspace.stopSelectedConversationWatch();
  });
  return {
    entry,
    onProjectFallback,
    workspace,
    select,
    writes,
    bodyStreams,
    request,
    delayNextWatchAck: (gate: Promise<void>) => {
      watchAckGate = gate;
    },
    setFailWatch: (v: boolean) => {
      failWatch = v;
    },
    setFailMessage: (v: boolean) => {
      failMessage = v;
    },
    setFailCreate: (v: boolean) => {
      failCreate = v;
    },
    interrupt: (value: typeof interruption) => {
      interruption = value;
    },
    setFailUpload: (v: boolean) => {
      failUpload = v;
    },
    setCreateGate: (v: Promise<void>) => {
      createGate = v;
    },
    setUploadGate: (v: Promise<void>) => {
      uploadGate = v;
    },
    setTemplateGate: (v: Promise<void>) => {
      templateGate = v;
    }
  };
}

describe('Hosted first message ownership', () => {
  it('records the first body only after the created chat accepts it', async () => {
    const record = vi.fn();
    const capture = vi.fn(() => record);
    const f = fixture({
      composerSendHistory: { captureConversationSubmission: capture, createNavigation: vi.fn() }
    });
    f.setFailMessage(true);
    await expect(f.entry.submit()).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
    f.setFailMessage(false);
    await expect(f.entry.submit()).resolves.toBe(true);
    expect(capture).toHaveBeenLastCalledWith(
      expect.objectContaining({ nodeId: 'n', conversationId: 'c' })
    );
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'Original draft');
  });

  it('converts BMP before the hosted upload and uses PNG metadata', async () => {
    const f = fixture();
    f.entry.removeAttachment(f.entry.attachments.value[0]!.id);
    const source = new File(['bmp'], 'scope.bmp', { type: 'image/bmp' });
    const normalize = vi
      .spyOn(imageCompatibility, 'normalizeComposerImage')
      .mockResolvedValue(new File(['png!!'], 'scope.png', { type: 'image/png' }));
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    f.entry.addFiles([source]);
    const original = f.entry.attachments.value[0]!.previewUrl;
    const attachment = f.entry.attachments.value[0]!;
    await expect(f.entry.submit()).resolves.toBe(true);
    expect(attachment.previewUrl).not.toBe(original);
    expect(revoke.mock.calls).toEqual([[original], [attachment.previewUrl]]);
    expect(normalize).toHaveBeenCalledWith(source);
    expect(f.writes.find((write) => write.path.endsWith('/uploads'))?.body).toMatchObject({
      name: 'scope.png',
      mimeType: 'image/png',
      size: 5
    });
  });

  it.each([false, true])(
    'does not upload after BMP conversion crosses a pause (resumed=%s)',
    async (resume) => {
      const f = fixture();
      f.entry.removeAttachment(f.entry.attachments.value[0]!.id);
      let finish!: (file: File) => void;
      const normalize = vi.spyOn(imageCompatibility, 'normalizeComposerImage').mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        })
      );
      f.entry.addFiles([new File(['bmp'], 'scope.bmp', { type: 'image/bmp' })]);
      const operation = expect(f.entry.submit()).rejects.toThrow();
      await vi.waitFor(() => expect(normalize).toHaveBeenCalledOnce());
      f.entry.suspend();
      if (resume) f.entry.resume();
      finish(new File(['png!!'], 'scope.png', { type: 'image/png' }));
      await operation;
      expect(f.writes.some((write) => write.path.endsWith('/uploads'))).toBe(false);
    }
  );

  it('decodes the create response once and installs the accepted snapshot without decoding it again', async () => {
    const decode = vi.spyOn(conversationSnapshotSchema, 'parse');
    const safeDecode = vi.spyOn(conversationSnapshotSchema, 'safeParse');
    const f = fixture();
    const created = await f.entry.create('create-once');
    expect(decode).toHaveBeenCalledTimes(1);
    expect(safeDecode).not.toHaveBeenCalled();
    f.workspace.selectConversation('n', 'c', created);
    expect(f.workspace.snapshot.value?.conversation.id).toBe('c');
    expect(decode).toHaveBeenCalledTimes(1);
    expect(safeDecode).not.toHaveBeenCalled();
  });

  it('retries the same first-message creation after a stale catalog refresh arrives after an unknown result', async () => {
    const f = fixture();
    const catalog = deferred();
    f.setTemplateGate(catalog.promise);
    const refresh = f.entry.loadTemplates();
    f.setFailCreate(true);
    await expect(f.entry.submit()).rejects.toThrow('Failed to fetch');
    const creationId = f.writes[0]!.body['clientRequestId'];
    catalog.resolve();
    await refresh;
    expect(f.writes).toHaveLength(1);

    f.setFailCreate(false);
    await f.entry.submit();
    expect(
      f.writes
        .filter((w) => w.path.endsWith('/conversations'))
        .map((w) => w.body['clientRequestId'])
    ).toEqual([creationId, creationId]);
    expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toHaveLength(1);
    expect(f.writes.at(-1)?.body).toMatchObject({ prompt: 'Original draft', attachmentIds: ['f'] });
  });
  it('does not create without a template or send without an available model', async () => {
    const missingTemplate = fixture();
    missingTemplate.entry.setTemplates([]);
    await expect(missingTemplate.entry.submit()).rejects.toThrow('CONVERSATION_TEMPLATE_REQUIRED');
    expect(missingTemplate.writes).toEqual([]);
    const missingModel = fixture();
    missingModel.entry.removeAttachment(missingModel.entry.attachments.value[0]!.id);
    await missingModel.entry.create().then((created) => {
      missingModel.workspace.selectConversation('n', 'c', { ...created, models: [] });
      vi.spyOn(missingModel.workspace.watchReady, 'value', 'get').mockReturnValue(true);
      missingModel.entry.target.value = created;
    });
    await expect(missingModel.entry.submit()).rejects.toThrow('CONVERSATION_MODEL_REQUIRED');
    expect(missingModel.writes.filter((write) => write.path.endsWith('/messages'))).toEqual([]);
    expect(missingModel.entry.prompt.value).toBe('Original draft');
  });
  it('reports an ungrouped create result once even when the first upload needs a retry', async () => {
    const f = fixture();
    f.entry.setProjectTarget('removed');
    f.setFailUpload(true);
    await expect(f.entry.submit()).rejects.toThrow();
    expect(f.writes[0]?.body.projectId).toBe('removed');
    expect(f.onProjectFallback).toHaveBeenCalledOnce();
    expect(f.entry.projectId.value).toBeNull();
    f.setFailUpload(false);
    await expect(f.entry.submit()).resolves.toBe(true);
    expect(f.onProjectFallback).toHaveBeenCalledOnce();
    expect(f.writes.filter((w) => w.path.endsWith('/conversations'))).toHaveLength(1);
  });
  it('does not retarget an already created chat after upload failure', async () => {
    const f = fixture();
    f.setFailUpload(true);
    await expect(f.entry.submit()).rejects.toThrow();
    expect(f.entry.target.value?.conversation.id).toBe('c');
    expect(() => f.entry.setProjectTarget('another')).toThrow(
      'CONVERSATION_CREATE_INTENT_CONFLICT'
    );
    expect(f.entry.projectId.value).toBeNull();
    expect(f.entry.prompt.value).toBe('Original draft');
    f.setFailUpload(false);
    await expect(f.entry.submit()).resolves.toBe(true);
    expect(f.writes.filter((w) => w.path.endsWith('/conversations'))).toHaveLength(1);
    expect(() => f.entry.setProjectTarget('another')).not.toThrow();
  });
  it('keeps original attachments through initial Watch failure and sends only on explicit retry after recovery', async () => {
    const f = fixture();
    f.setFailWatch(true);
    await expect(f.entry.submit()).rejects.toThrow('WATCH_FAILED');
    expect(f.workspace.snapshot.value).toBeDefined();
    await expect(
      f.workspace.sendMessage({ prompt: 'blocked', attachmentIds: [], clientMessageId: 'blocked' })
    ).rejects.toThrow('CONVERSATION_WATCH_NOT_READY');
    await expect(f.entry.submit()).rejects.toThrow('CONVERSATION_WATCH_NOT_READY');
    expect(f.writes).toHaveLength(1);
    f.setFailWatch(false);
    await f.workspace.restartSelectedConversationWatch();
    expect(f.writes).toHaveLength(1);
    await expect(f.entry.submit()).resolves.toBe(true);
    expect(f.writes.map((w) => w.path.split('/').at(-1))).toEqual([
      'conversations',
      'preflight',
      'uploads',
      'complete',
      'messages'
    ]);
    expect(f.bodyStreams).toHaveLength(1);
    expect(f.writes.at(-1)?.body).toMatchObject({ prompt: 'Original draft', attachmentIds: ['f'] });
    expect(f.entry.prompt.value).toBe('');
    expect(f.entry.attachments.value).toEqual([]);
  });
  it('keeps the first prompt when another chat acknowledges its own draft', async () => {
    const f = fixture();
    const earlier = f.workspace.composerDraft.forConversation('node-1', 'earlier');
    earlier.text.value = 'Original draft';
    const earlierAccepted = earlier.captureSubmission();
    const gate = deferred();
    f.setCreateGate(gate.promise);
    const pending = f.entry.submit();
    earlierAccepted();
    expect(earlier.text.value).toBe('');
    expect(f.entry.prompt.value).toBe('Original draft');
    gate.resolve();
    await pending;
    expect(f.writes.at(-1)?.body).toMatchObject({ prompt: 'Original draft', attachmentIds: ['f'] });
  });

  it.each(['submit', 'retry'] as const)(
    'does not inherit a replacement Watch while awaiting selection for %s',
    async (action) => {
      const f = fixture();
      if (action === 'retry') {
        f.setFailUpload(true);
        await expect(f.entry.submit()).rejects.toThrow();
        f.setFailUpload(false);
        f.workspace.clearSelectedConversation();
      }
      const gate = deferred();
      f.delayNextWatchAck(gate.promise);
      const before = f.writes.length;
      const pending =
        action === 'submit'
          ? f.entry.submit()
          : f.entry.retryAttachment(f.entry.attachments.value[0]!.id);
      await vi.waitFor(() => expect(f.workspace.watchReady.value).toBe(true));
      const original = f.workspace.selectedWatchId();
      await f.workspace.restartSelectedConversationWatch();
      expect(f.workspace.selectedWatchId()).not.toBe(original);
      expect(f.workspace.watchReady.value).toBe(true);
      gate.resolve();
      await expect(pending).rejects.toThrow('CONVERSATION_WATCH_NOT_READY');
      expect(f.writes.slice(before).filter((w) => !w.path.endsWith('/conversations'))).toEqual([]);
      expect(f.entry.prompt.value).toBe('Original draft');
      await f.entry.submit();
      expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toHaveLength(1);
      expect(f.writes.filter((w) => w.path.endsWith('/conversations'))).toHaveLength(1);
    }
  );

  it.each([false, true])(
    'does not continue first-send writes on a replacement Watch (another file: %s)',
    async (more) => {
      const f = fixture();
      if (more) f.entry.addFiles([new File(['draft'], 'second.txt')]);
      const gate = deferred();
      f.setUploadGate(gate.promise);
      const pending = f.entry.submit();
      await vi.waitFor(() => expect(f.bodyStreams).toHaveLength(1));
      const watchId = f.workspace.selectedWatchId();
      await f.workspace.restartSelectedConversationWatch();
      expect(f.workspace.selectedWatchId()).not.toBe(watchId);
      expect(f.workspace.watchReady.value).toBe(true);
      gate.resolve();
      await expect(pending).rejects.toThrow('CONVERSATION_WATCH_NOT_READY');
      expect(f.writes.filter((w) => w.path.endsWith('/complete'))).toHaveLength(1);
      expect(f.writes.some((w) => w.path.endsWith('/messages'))).toBe(false);
      expect(f.entry.prompt.value).toBe('Original draft');
      await f.entry.submit();
      expect(f.writes.filter((w) => w.path.endsWith('/uploads'))).toHaveLength(more ? 2 : 1);
      expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toHaveLength(1);
    }
  );

  it.each(['create', 'upload'] as const)(
    'retains the original target at the %s gate without aborting writes or taking back a newer selection',
    async (gateName) => {
      const f = fixture();
      const gate = deferred();
      if (gateName === 'create') f.setCreateGate(gate.promise);
      else f.setUploadGate(gate.promise);
      const operation = expect(f.entry.submit()).rejects.toThrow('CONVERSATION_DRAFT_PAUSED');
      await vi.waitFor(() =>
        expect(
          gateName === 'create'
            ? f.writes.some((w) => w.path.endsWith('/conversations'))
            : f.bodyStreams.length === 1
        ).toBe(true)
      );
      f.entry.suspend();
      f.workspace.selectConversation('n', 'history');
      gate.resolve();
      await operation;
      expect(f.workspace.selectedConversationId.value).toBe('history');
      expect(f.writes.some((w) => w.path.endsWith('/cancel'))).toBe(false);
      expect(f.writes.some((w) => w.path.endsWith('/messages'))).toBe(false);
      expect(f.writes.every((w) => !w.signal?.aborted)).toBe(true);
      expect(f.bodyStreams.every((signal) => !signal.aborted)).toBe(true);
      f.entry.resume();
      await f.entry.submit();
      expect(f.writes.filter((w) => w.path.endsWith('conversations'))).toHaveLength(1);
      expect(f.writes.filter((w) => w.path.endsWith('/uploads'))).toHaveLength(1);
      expect(f.writes.at(-1)?.body).toMatchObject({
        prompt: 'Original draft',
        attachmentIds: ['f']
      });
    }
  );
  it('preserves the message identity on an unknown result and never automatically repeats it', async () => {
    const f = fixture();
    f.setFailMessage(true);
    await expect(f.entry.submit()).rejects.toThrow('Failed to fetch');
    const first = f.writes.at(-1)?.body;
    expect(f.entry.prompt.value).toBe('Original draft');
    f.setFailMessage(false);
    await f.entry.submit();
    expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toHaveLength(2);
    expect(f.writes.at(-1)?.body).toEqual(first);
    expect(f.writes.filter((w) => w.path.endsWith('/uploads'))).toHaveLength(1);
  });
  it.each(['cancelled', 'lost-cancel', 'lost-complete'] as const)(
    'uses the Node receipt rather than error text on attachment retry: %s',
    async (failure) => {
      const f = fixture();
      f.interrupt(failure);
      await expect(f.entry.submit()).rejects.toThrow(
        failure === 'lost-complete' ? 'NETWORK_FAILED' : 'Failed to fetch'
      );
      expect(f.writes.at(-1)?.path.endsWith('/cancel')).toBe(true);
      const ids = () =>
        f.writes.filter((w) => w.path.endsWith('/uploads')).map((w) => w.body['clientRequestId']);
      expect(ids()).toHaveLength(1);
      const first = ids()[0];
      f.interrupt(undefined);
      const retry = () => f.entry.retryAttachment(f.entry.attachments.value[0]!.id);
      if (failure === 'lost-cancel') {
        await expect(retry()).rejects.toThrow('UPLOAD_CANCELLED');
        expect(ids()).toEqual([first, first]);
        expect(f.bodyStreams).toHaveLength(1);
      }
      await retry();
      if (failure === 'lost-complete') {
        expect(ids()).toEqual([first, first]);
        expect(f.writes.filter((w) => w.path.endsWith('/complete'))).toHaveLength(1);
        expect(f.bodyStreams).toHaveLength(1);
      } else {
        expect(ids().at(-1)).not.toBe(first);
        expect(f.bodyStreams).toHaveLength(2);
      }
      expect(f.writes.some((w) => w.path.endsWith('/messages'))).toBe(false);
      await f.entry.submit();
      expect(f.writes.at(-1)?.body['attachmentIds']).toEqual(['f']);
    }
  );
  it('retains create and upload identities after unknown results and retries only explicit intents', async () => {
    const f = fixture();
    f.setFailCreate(true);
    await expect(f.entry.submit()).rejects.toThrow('Failed to fetch');
    expect(f.writes).toHaveLength(1);
    const createId = f.writes[0]!.body['clientRequestId'];
    f.setFailCreate(false);
    f.setFailUpload(true);
    await expect(f.entry.submit()).rejects.toThrow('Failed to fetch');
    expect(
      f.writes
        .filter((w) => w.path.endsWith('/conversations'))
        .map((w) => w.body['clientRequestId'])
    ).toEqual([createId, createId]);
    const uploadId = f.writes.at(-1)!.body['clientRequestId'];
    f.setFailUpload(false);
    await f.entry.retryAttachment(f.entry.attachments.value[0]!.id);
    expect(
      f.writes.filter((w) => w.path.endsWith('/uploads')).map((w) => w.body['clientRequestId'])
    ).toEqual([uploadId, uploadId]);
    expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toEqual([]);
    await f.entry.submit();
    expect(f.writes.filter((w) => w.path.endsWith('/messages'))).toHaveLength(1);
  });
  it.each(['create', 'upload'] as const)(
    'does not abort or reclaim selection when disposed at the %s gate',
    async (stage) => {
      const f = fixture();
      const gate = deferred();
      if (stage === 'create') f.setCreateGate(gate.promise);
      else f.setUploadGate(gate.promise);
      const operation = expect(f.entry.submit()).rejects.toThrow('CONVERSATION_DRAFT_DISPOSED');
      await vi.waitFor(() =>
        expect(
          stage === 'create'
            ? f.writes.some((w) => w.path.endsWith('/conversations'))
            : f.bodyStreams.length === 1
        ).toBe(true)
      );
      f.entry.dispose();
      f.workspace.selectConversation('n', 'history');
      gate.resolve();
      await operation;
      expect(f.entry.attachments.value).toEqual([]);
      expect(f.workspace.selectedConversationId.value).toBe('history');
      expect(f.writes.every((w) => !w.signal?.aborted)).toBe(true);
      expect(f.bodyStreams.every((signal) => !signal.aborted)).toBe(true);
      expect(f.writes.some((w) => w.path.endsWith('/cancel') || w.path.endsWith('/messages'))).toBe(
        false
      );
      if (stage === 'upload') expect(f.writes.some((w) => w.path.endsWith('/complete'))).toBe(true);
    }
  );
});
