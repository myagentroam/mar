import * as composerImages from '../../src/util/composer-image-compatibility.js';
import { createConversationEntryService } from '../../src/service/conversation-entry-service.js';
import { createConversationDraftService } from '../../src/service/conversation-draft-service.js';
import {
  createRenderer,
  nextTick,
  reactive,
  shallowRef,
  ssrContextKey,
  type Component,
  type Ref,
  type SetupContext
} from 'vue';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceTextFilePage from '../../src/view/workspace/WorkspaceTextFilePage.vue';
import ConversationMessageComposer from '../../src/view/conversation/ConversationMessageComposer.vue';
import { i18n } from '../../src/service/locale-preference-service.js';
import { createWorkbenchSubmissionService } from '../../src/service/workbench-submission-service.js';
import { conversationSubmissionContext } from '../../src/service/conversation-workspace-service.js';

const apps: { unmount(): void }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    documentElement: { lang: '' }
  });

  vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue('confirm');
});

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mountBindings<T>(component: Component, props: object): T {
  const renderer = createRenderer<object, object>({
    patchProp() {},
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    setText() {},
    setElementText() {},
    parentNode: () => null,
    nextSibling: () => null
  });
  let bindings!: T;
  const app = renderer.createApp({
    setup(_, context) {
      bindings = (component as unknown as { setup(props: object, context: SetupContext): T }).setup(
        props,
        context
      );
      return () => null;
    }
  });
  app.use(i18n);
  app.provide(ssrContextKey, {});
  app.mount({});
  apps.push(app);
  return bindings;
}

interface FileBindings {
  readonly editorContent: Ref<string>;
  readonly savedContent: Ref<string>;
  readonly revision: Ref<string>;
  readonly dirty: Ref<boolean>;
  toggleEdit(): 'CHANGED' | 'UNAVAILABLE';
  save(): Promise<void>;
  canClose(): Promise<boolean>;
  captureDirtyDrafts(): readonly { path: string; content: string; expectedRevision: string }[];
}

function fileFixture() {
  const response = deferred<string>();
  const saveFile = vi.fn(() => response.promise);
  const props = reactive({
    file: {
      path: 'first.txt',
      content: 'original',
      revision: 'r1',
      encoding: 'utf-8',
      truncated: false
    },
    kind: 'text',
    writeEnabled: true,
    saveFile,
    downloading: false,
    editorIdentity: 'first-tab',
    tabIdentity: 'first-tab'
  });
  const page = mountBindings<FileBindings>(WorkspaceTextFilePage, props);
  expect(page.toggleEdit()).toBe('CHANGED');
  return { response, saveFile, props, page };
}

describe('file save draft preservation', () => {
  it('marks only the submitted content as saved and keeps later edits recoverable', async () => {
    const { response, saveFile, page } = fileFixture();
    page.editorContent.value = 'submitted';
    const pending = page.save();
    expect(saveFile).toHaveBeenCalledWith('submitted', 'r1');
    page.editorContent.value = 'new unsaved edit';
    response.resolve('r2');
    await pending;
    expect(page.savedContent.value).toBe('submitted');
    expect(page.editorContent.value).toBe('new unsaved edit');
    expect(page.revision.value).toBe('r2');
    expect(page.dirty.value).toBe(true);
    expect(page.captureDirtyDrafts()).toEqual([
      expect.objectContaining({
        path: 'first.txt',
        content: 'new unsaved edit',
        expectedRevision: 'r2'
      })
    ]);
    vi.mocked(MarMessageBox.confirm).mockRejectedValueOnce('cancel');
    expect(await page.canClose()).toBe(false);
    expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
  });

  it('clears the dirty state when the submitted content is unchanged', async () => {
    const { response, page } = fileFixture();
    page.editorContent.value = 'submitted';
    const pending = page.save();
    response.resolve('r2');
    await pending;
    expect(page.savedContent.value).toBe('submitted');
    expect(page.dirty.value).toBe(false);
    expect(page.captureDirtyDrafts()).toEqual([]);
    expect(await page.canClose()).toBe(true);
    expect(MarMessageBox.confirm).not.toHaveBeenCalled();
  });

  it('preserves an undo to the old baseline when the save callback publishes file props', async () => {
    const { response, saveFile, props, page } = fileFixture();
    saveFile.mockImplementation(async () => {
      const revision = await response.promise;
      props.file = { ...props.file, content: 'submitted', revision };
      return revision;
    });
    page.editorContent.value = 'submitted';
    const pending = page.save();
    page.editorContent.value = 'original';
    response.resolve('r2');
    await pending;
    await nextTick();
    expect(page.editorContent.value).toBe('original');
    expect(page.savedContent.value).toBe('submitted');
    expect(page.revision.value).toBe('r2');
    expect(page.dirty.value).toBe(true);
  });

  it('preserves the draft and revision when saving fails', async () => {
    const { response, page } = fileFixture();
    page.editorContent.value = 'submitted';
    const pending = page.save();
    page.editorContent.value = 'new unsaved edit';
    response.reject(new Error('Save failed'));
    await pending;
    expect(page.savedContent.value).toBe('original');
    expect(page.editorContent.value).toBe('new unsaved edit');
    expect(page.revision.value).toBe('r1');
    expect(page.dirty.value).toBe(true);
    expect(feedback.error).toHaveBeenCalledOnce();
  });

  it('updates the saved file cache without marking another file as saved', async () => {
    const { response, props, page } = fileFixture();
    page.editorContent.value = 'submitted';
    const pending = page.save();
    page.editorContent.value = 'later first-file edit';
    props.file = { ...props.file, path: 'second.txt', content: 'second original', revision: 's1' };
    props.editorIdentity = 'second-tab';
    await nextTick();
    expect(page.toggleEdit()).toBe('CHANGED');
    page.editorContent.value = 'second-file edit';
    response.resolve('r2');
    await pending;
    expect(page.savedContent.value).toBe('second original');
    expect(page.revision.value).toBe('s1');
    expect(page.dirty.value).toBe(true);
    props.file = { ...props.file, path: 'first.txt', content: 'submitted', revision: 'r2' };
    props.editorIdentity = 'first-tab';
    await nextTick();
    expect(page.editorContent.value).toBe('later first-file edit');
    expect(page.savedContent.value).toBe('submitted');
    expect(page.revision.value).toBe('r2');
    expect(page.dirty.value).toBe(true);
  });
});

function attachment(id: string, status: 'PENDING' | 'UPLOADING' | 'COMPLETED' = 'COMPLETED') {
  return {
    id,
    name: `${id}.png`,
    file: new File(['image'], `${id}.png`, { type: 'image/png' }),
    previewUrl: `blob:${id}`,
    clientRequestId: `upload-${id}`,
    controller: new AbortController(),
    fileId: `file-${id}`,
    receivedBytes: 5,
    status
  };
}

interface ConversationBindings {
  readonly references: Ref<readonly import('@myagentroam/protocol').ComposerReference[]>;
  readonly quoteTarget: import('../../src/model/composer-quote.js').ComposerQuoteTarget;
  readonly input: Ref<string>;
  readonly attachments: Ref<
    Array<Omit<ReturnType<typeof attachment>, 'fileId'> & { fileId?: string | undefined }>
  >;
  readonly composerReadonly: Ref<boolean>;
  send(deliveryIntent?: 'REPLACE_CURRENT'): Promise<void>;
  selectTemplate(id: string): Promise<void>;
  removeAttachment(id: string): void;
  retryAttachment(id: string): void;
  queueFiles(files: Iterable<File>): void;
  readonly attachmentInput: { onDrop(event: DragEvent): Promise<void> };
  handleTemplateMenuVisibility(visible: boolean): Promise<void>;
}

function conversationFixture(mobileViewport = false) {
  const gate = createWorkbenchSubmissionService();
  const responses: ReturnType<typeof deferred<void>>[] = [];
  const sendMessage = vi.fn(
    async (_input: {
      prompt: string;
      attachmentIds: readonly string[];
      clientMessageId: string;
    }) => {
      const finish = gate.begin(conversationSubmissionContext('node-1', 'conversation-1'));
      if (finish === undefined) throw new Error('Submission active');
      const response = deferred<void>();
      responses.push(response);
      try {
        await response.promise;
      } finally {
        finish();
      }
    }
  );
  const workspace = {
    templateChanging: shallowRef(false),
    composerDraft: createConversationDraftService(),
    effortOverride: shallowRef(undefined),
    watchReady: shallowRef(true),
    uploadFile: vi.fn(async (file: File) => ({
      name: file.name,
      receivedBytes: file.size,
      file: { id: 'uploaded' }
    })),
    selectedNodeId: shallowRef('node-1'),
    selectedConversationId: shallowRef('conversation-1'),
    selectedWatchId: vi.fn(() => 'watch-1'),
    listTemplateOptions: vi.fn(async () => [
      { id: 'template-2', nodeId: 'node-1', name: 'Second template' }
    ]),
    switchTemplate: vi.fn(async () => undefined),
    snapshot: shallowRef({
      nodeAppVersion: '0.11.31',
      conversation: {
        id: 'conversation-1',
        nodeId: 'node-1',
        sessionId: 'session-1',
        modelId: 'model-1',
        templateName: 'Template',
        templateId: 'template-1',
        activeVersionId: 'version-1',
        status: 'ACTIVE',
        activity: { status: 'IDLE', version: 1, updatedAt: 1 }
      },
      run: null,
      models: [{ id: 'model-1', name: 'Model One' }]
    }),
    messageSubmitting: gate.pending,
    messageSubmissionContext: gate.context,
    sendMessage
  };
  const composer = mountBindings<ConversationBindings>(ConversationMessageComposer, {
    workspace,
    mobileViewport,
    readonly: false
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  return { composer, responses, sendMessage, revoke, workspace };
}

describe('hosted message draft preservation', () => {
  const quote = {
    type: 'quote',
    source: 'assistant',
    label: 'Reply excerpt',
    messageId: 'reply-1',
    text: 'Keep the failure visible.'
  } as const;

  it('uses the same model availability for the button and both explicit submit intents', async () => {
    const { composer, workspace, sendMessage, responses } = conversationFixture();
    composer.input.value = 'Keep this while the model is unavailable';
    const available = workspace.snapshot.value;
    workspace.snapshot.value = { ...available, models: [] };
    const normal = composer.send();
    responses[0]?.resolve();
    await normal;
    const steer = composer.send('REPLACE_CURRENT');
    responses[1]?.resolve();
    await steer;
    expect(sendMessage).not.toHaveBeenCalled();
    expect(composer.input.value).toBe('Keep this while the model is unavailable');
  });

  it('sends a quote-only input through the existing message owner and clears an unchanged draft', async () => {
    const { composer, responses, sendMessage } = conversationFixture();
    const receive = composer.quoteTarget.capture()!;
    receive(quote);
    const original = composer.references.value[0]!;
    if (original.type !== 'quote') throw new Error('Expected a quote');
    expect(receive({ ...quote, note: 'Check & review' }, { original })).toBe(true);
    expect(receive(quote, { original, remove: true })).toBe(false);
    expect(composer.input.value).toBe('');
    await nextTick();
    const pending = composer.send();
    expect(sendMessage.mock.calls[0]![0].prompt).toContain('<reference type="quote"');
    expect(sendMessage.mock.calls[0]![0].prompt).toContain(quote.text);
    expect(sendMessage.mock.calls[0]![0].prompt).toContain('note="Check &amp; review"');
    responses[0]!.resolve();
    await pending;
    expect(composer.references.value).toEqual([]);
  });

  it('does not clear newly added quotes when the old send succeeds after timeout', async () => {
    const { composer, responses } = conversationFixture();
    composer.input.value = 'My opinion';
    composer.quoteTarget.capture()!(quote);
    await nextTick();
    const pending = composer.send();
    await vi.advanceTimersByTimeAsync(8_001);
    composer.quoteTarget.capture()!({ ...quote, messageId: 'reply-2', text: 'A second snapshot' });
    responses[0]!.resolve();
    await pending;
    expect(composer.references.value).toHaveLength(2);
    expect(composer.input.value).toBe('My opinion');
  });

  it('rejects a selection captured for a replaced hosted watch', () => {
    const { composer, workspace } = conversationFixture();
    const receive = composer.quoteTarget.capture()!;
    workspace.selectedWatchId.mockReturnValue('watch-2');
    receive(quote);
    expect(composer.references.value).toEqual([]);
  });

  it('rejects a later oversized body before sending and keeps its quote draft', async () => {
    const { composer, sendMessage } = conversationFixture();
    composer.quoteTarget.capture()!(quote);
    composer.input.value = 'x'.repeat(100_000);
    await composer.send();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(composer.references.value).toMatchObject([quote]);
    expect(composer.input.value).toHaveLength(100_000);
  });

  it('allows a mobile follow-up to use the existing replacement intent without queueing', async () => {
    const { composer, workspace, sendMessage, responses } = conversationFixture(true);
    workspace.snapshot.value = {
      ...workspace.snapshot.value,
      run: { id: 'run-a', status: 'RUNNING', startedAt: Date.now() } as never
    };
    await nextTick();
    expect(composer.composerReadonly.value).toBe(false);
    composer.input.value = 'Mobile follow-up';
    await nextTick();
    const pending = composer.send('REPLACE_CURRENT');
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'Mobile follow-up',
        deliveryIntent: 'REPLACE_CURRENT'
      })
    );
    responses[0]!.resolve();
    await pending;
    expect(composer.input.value).toBe('');
  });
  it('does not reuse an uncertain send identity after another client changes the template', async () => {
    const { composer, workspace, responses, sendMessage } = conversationFixture();
    composer.input.value = 'Unsent draft';
    await nextTick();
    const first = composer.send();
    responses[0]!.reject(new TypeError('Connection lost'));
    await first;
    workspace.snapshot.value = {
      ...workspace.snapshot.value,
      conversation: { ...workspace.snapshot.value.conversation, templateId: 'template-2' }
    };
    const second = composer.send();
    expect(sendMessage.mock.calls[1]![0].clientMessageId).not.toBe(
      sendMessage.mock.calls[0]![0].clientMessageId
    );
    responses[1]!.resolve();
    await second;
  });

  it.each(['unchanged', 'paused', 'replaced', 'unmounted'])(
    'keeps a pending attachment drop with its original conversation Watch: %s',
    async (change) => {
      const { composer, workspace } = conversationFixture();
      const confirmation = deferred<Awaited<ReturnType<typeof MarMessageBox.confirm>>>();
      vi.mocked(MarMessageBox.confirm).mockReturnValueOnce(confirmation.promise);
      const file = new File(['report'], 'report.txt');
      const drop = composer.attachmentInput.onDrop({
        dataTransfer: { files: [file] }
      } as unknown as DragEvent);
      expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
      if (change === 'paused') workspace.watchReady.value = false;
      if (change === 'replaced') workspace.selectedWatchId.mockReturnValue('watch-2');
      if (change === 'unmounted') apps.pop()!.unmount();
      confirmation.resolve('confirm');
      await drop;
      expect(workspace.uploadFile).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
      expect(composer.attachments.value).toHaveLength(change === 'unchanged' ? 1 : 0);
    }
  );

  it.each(['unchanged', 'project', 'template'])(
    'applies a confirmed first-message drop only to the original draft: %s',
    async (change) => {
      const { workspace } = conversationFixture();
      const entry = createConversationEntryService(vi.fn());
      entry.selectedTemplateId.value = 'template-1';
      const addFiles = vi.spyOn(entry, 'addFiles');
      const composer = mountBindings<ConversationBindings>(ConversationMessageComposer, {
        workspace,
        entry,
        draft: true,
        mobileViewport: false,
        readonly: false
      });
      const file = new File(['report'], 'report.txt');
      const drop = composer.attachmentInput.onDrop({
        dataTransfer: { files: [file] }
      } as unknown as DragEvent);
      expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
      if (change === 'project') entry.setProjectTarget('project-2');
      if (change === 'template') entry.selectedTemplateId.value = 'template-2';
      await drop;
      expect(addFiles).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    }
  );

  it.each(['retry', 'remove'])(
    'keeps the message unsent until failed attachments are resolved: %s',
    async (action) => {
      const { composer, workspace, sendMessage, responses } = conversationFixture();
      composer.input.value = 'See photo';
      workspace.uploadFile.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      composer.queueFiles([new File(['photo'], 'photo.png', { type: 'image/png' })]);
      const failed = composer.attachments.value[0]!;
      await vi.waitFor(() => expect(failed.status).toBe('FAILED'));
      const blocked = composer.send();
      expect(sendMessage).not.toHaveBeenCalled();
      await blocked;
      expect(composer.input.value).toBe('See photo');
      if (action === 'retry') {
        composer.retryAttachment(failed.id);
        await vi.waitFor(() => expect(failed.status).toBe('COMPLETED'));
      } else composer.removeAttachment(failed.id);
      const sent = composer.send();
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          prompt: 'See photo',
          attachmentIds: action === 'retry' ? ['uploaded'] : []
        })
      );
      responses[0]!.resolve();
      await sent;
      expect(composer.attachments.value).toEqual([]);
    }
  );

  it('preserves the existing chat attachment request when creation has an unknown outcome', async () => {
    const { composer, workspace } = conversationFixture();
    workspace.uploadFile.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    composer.queueFiles([new File(['draft'], 'draft.txt')]);
    const failed = composer.attachments.value[0]!;
    const requestId = failed.clientRequestId;
    await vi.waitFor(() => expect(failed.status).toBe('FAILED'));
    composer.retryAttachment(failed.id);
    await nextTick();
    expect(workspace.uploadFile).toHaveBeenCalledTimes(2);
    expect(composer.attachments.value[0]?.clientRequestId).toBe(requestId);
    expect(composer.attachments.value[0]?.status).toBe('COMPLETED');
  });

  it.each(['paused', 'replaced'])(
    'waits for explicit retry when Watch is %s during image conversion',
    async (change) => {
      const { composer, workspace } = conversationFixture();
      const conversion = deferred<File>();
      vi.spyOn(composerImages, 'normalizeComposerImage').mockReturnValueOnce(conversion.promise);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:scope');
      composer.queueFiles([new File(['bmp'], 'scope.bmp', { type: 'image/bmp' })]);
      if (change === 'paused') workspace.watchReady.value = false;
      else workspace.selectedWatchId.mockReturnValue('watch-2');
      const png = new File(['png'], 'scope.png', { type: 'image/png' });
      conversion.resolve(png);
      await conversion.promise;
      await nextTick();
      expect(workspace.uploadFile).not.toHaveBeenCalled();
      const failed = composer.attachments.value[0]!;
      expect(failed.status).toBe('FAILED');
      workspace.watchReady.value = true;
      await nextTick();
      expect(workspace.uploadFile).not.toHaveBeenCalled();
      composer.retryAttachment(failed.id);
      await nextTick();
      expect(workspace.uploadFile).toHaveBeenCalledTimes(1);
      expect(workspace.uploadFile.mock.calls[0]?.[0]).toBe(png);
      expect(composer.attachments.value[0]?.status).toBe('COMPLETED');
    }
  );

  it('preserves text and completed attachments after a template switch', async () => {
    const { composer, workspace, revoke } = conversationFixture();
    composer.input.value = 'Unsent draft';
    composer.attachments.value = [attachment('first')];
    await composer.handleTemplateMenuVisibility(true);
    await composer.selectTemplate('template-2');
    expect(workspace.switchTemplate).toHaveBeenCalledExactlyOnceWith('template-2', 'template-1');
    expect(composer.input.value).toBe('Unsent draft');
    expect(composer.attachments.value.map((item) => item.id)).toEqual(['first']);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'watch-replaced', 'binding-replaced', 'unmounted'])(
    'does not apply a stale template confirmation: %s',
    async (reason) => {
      const { composer, workspace } = conversationFixture();
      const confirmation = deferred<Awaited<ReturnType<typeof MarMessageBox.confirm>>>();
      vi.mocked(MarMessageBox.confirm).mockReturnValueOnce(confirmation.promise);
      await composer.handleTemplateMenuVisibility(true);
      const pending = composer.selectTemplate('template-2');
      expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
      if (reason === 'watch-replaced') workspace.selectedWatchId.mockReturnValue('watch-2');
      if (reason === 'binding-replaced') {
        workspace.snapshot.value = {
          ...workspace.snapshot.value,
          conversation: { ...workspace.snapshot.value.conversation, activeVersionId: 'version-new' }
        };
      }
      if (reason === 'unmounted') apps.pop()!.unmount();
      if (reason === 'cancel') confirmation.reject(new Error('cancel'));
      else confirmation.resolve('confirm');
      await pending;
      expect(workspace.switchTemplate).not.toHaveBeenCalled();
    }
  );

  it.each([0, 5_001, 8_001])(
    'clears an unchanged draft after success delayed by %i ms',
    async (delay) => {
      const { composer, responses, sendMessage, revoke } = conversationFixture();
      composer.input.value = 'submitted';
      composer.attachments.value = [attachment('first')];
      await nextTick();
      const pending = composer.send();
      expect(composer.composerReadonly.value).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'submitted', attachmentIds: ['file-first'] })
      );
      await vi.advanceTimersByTimeAsync(delay);
      responses[0]!.resolve();
      await pending;
      expect(composer.input.value).toBe('');
      expect(composer.attachments.value).toEqual([]);
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:first');
    }
  );

  it.each([false, true])(
    'clears only the submitted text after leaving the chat (edited: %s)',
    async (edited) => {
      const { composer, workspace, responses } = conversationFixture();
      composer.input.value = 'submitted';
      const pending = composer.send();
      apps.pop()!.unmount();
      const source = workspace.composerDraft.forConversation('node-1', 'conversation-1');
      const other = workspace.composerDraft.forConversation('node-1', 'conversation-2');
      other.text.value = 'submitted';
      if (edited) {
        source.text.value = '';
        source.text.value = 'submitted';
      }
      responses[0]!.resolve();
      await pending;
      expect(source.text.value).toBe(edited ? 'submitted' : '');
      expect(other.text.value).toBe('submitted');
    }
  );

  it('preserves text and attachments edited after a send times out', async () => {
    const { composer, responses, revoke } = conversationFixture();
    composer.input.value = 'submitted';
    composer.attachments.value = [attachment('first')];
    await nextTick();
    const pending = composer.send();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(composer.composerReadonly.value).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(composer.composerReadonly.value).toBe(false);
    composer.input.value = 'new unsent message';
    await nextTick();
    responses[0]!.resolve();
    await pending;
    expect(composer.input.value).toBe('new unsent message');
    expect(composer.attachments.value.map((item) => item.id)).toEqual(['first']);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each(['UPLOADING', 'COMPLETED'] as const)(
    'preserves a newly added %s attachment when the old send succeeds',
    async (status) => {
      const { composer, responses, revoke } = conversationFixture();
      composer.input.value = 'submitted';
      await nextTick();
      const pending = composer.send();
      await vi.advanceTimersByTimeAsync(8_001);
      composer.attachments.value = [attachment('new', status)];
      responses[0]!.resolve();
      await pending;
      expect(composer.input.value).toBe('submitted');
      expect(composer.attachments.value.map((item) => item.id)).toEqual(['new']);
      expect(revoke).not.toHaveBeenCalled();
    }
  );

  it('keeps a newer send retry identity when an older send fails explicitly', async () => {
    const { composer, responses, sendMessage } = conversationFixture();
    composer.input.value = 'first';
    await nextTick();
    const first = composer.send();
    await vi.advanceTimersByTimeAsync(8_001);
    composer.input.value = 'second';
    await nextTick();
    const second = composer.send();
    responses[0]!.reject(new Error('REJECTED'));
    await first;
    expect(composer.input.value).toBe('second');
    await vi.advanceTimersByTimeAsync(8_001);
    const retry = composer.send();
    expect(sendMessage.mock.calls[2]![0].clientMessageId).toBe(
      sendMessage.mock.calls[1]![0].clientMessageId
    );
    responses[1]!.resolve();
    responses[2]!.resolve();
    await Promise.all([second, retry]);
    expect(composer.input.value).toBe('');
  });

  it('keeps a failed draft but starts a new intent after an explicit rejection', async () => {
    const { composer, responses, sendMessage, revoke } = conversationFixture();
    composer.input.value = 'submitted';
    composer.attachments.value = [attachment('first')];
    await nextTick();
    const pending = composer.send();
    responses[0]!.reject(new Error('REJECTED'));
    await pending;
    expect(composer.input.value).toBe('submitted');
    expect(composer.attachments.value.map((item) => item.id)).toEqual(['first']);
    expect(revoke).not.toHaveBeenCalled();
    const retry = composer.send();
    expect(sendMessage.mock.calls[1]![0].clientMessageId).not.toBe(
      sendMessage.mock.calls[0]![0].clientMessageId
    );
    responses[1]!.resolve();
    await retry;
  });
});

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn()
}));
vi.mock('../../src/service/mar-message-presenter.js', () => ({
  presentMessage: (message: string, type: keyof typeof feedback) => feedback[type](message),
  dismissMessages: vi.fn()
}));
