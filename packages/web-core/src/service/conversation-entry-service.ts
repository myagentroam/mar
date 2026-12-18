import { createConversationDraftService } from './conversation-draft-service.js';
import { createUuid } from '../util/uuid.js';
import {
  conversationModelOptionsSchema,
  conversationSnapshotSchema,
  type ConversationTemplateSummary,
  type MarAgentReasoningEffort,
  type ConversationModelOptions,
  type ConversationSnapshot,
  type ConversationUpload
} from '@myagentroam/protocol';
import { computed, ref, shallowRef, type Ref } from 'vue';
import { listAvailableConversationTemplates } from './conversation-template-client.js';
import { errorCode } from '../util/api-error.js';
import {
  applyConvertedImage,
  isBmpAttachment,
  normalizeComposerImage
} from '../util/composer-image-compatibility.js';

export interface ConversationAttachment {
  readonly id: string;
  file: File;
  previewUrl: string | null;
  name: string;
  clientRequestId: string;
  readonly controller: AbortController;
  fileId?: string;
  receivedBytes: number;
  status: 'PENDING' | 'UPLOADING' | 'COMPLETED' | 'FAILED';
  error?: string;
}

interface FirstMessageSubmission {
  readonly capturePromotion?: (nodeId: string, id: string) => () => void;
  readonly onProjectFallback: () => void;
  readonly workspace: {
    readonly composerDraft: ReturnType<typeof createConversationDraftService>;
    readonly selectedNodeId: Readonly<Ref<string | undefined>>;
    readonly selectedConversationId: Readonly<Ref<string | undefined>>;
    readonly watchReady: Readonly<Ref<boolean>>;
    selectedWatchId(): string | undefined;
    readonly snapshot: Readonly<
      Ref<Pick<ConversationSnapshot, 'conversation' | 'models'> | undefined>
    >;
    rememberConversation(conversation: ConversationSnapshot['conversation']): void;
    uploadFile(
      file: File,
      clientRequestId: string,
      onProgress?: (upload: ConversationUpload) => void,
      signal?: AbortSignal,
      purpose?: import('@myagentroam/protocol').ConversationUploadPurpose
    ): Promise<ConversationUpload>;
    sendMessage(input: {
      readonly historyBody: string;
      readonly prompt: string;
      readonly attachmentIds: readonly string[];
      readonly clientMessageId: string;
      readonly modelId?: string;
      readonly reasoningEffort?: MarAgentReasoningEffort;
    }): Promise<unknown>;
  };
  readonly select: (snapshot: ConversationSnapshot) => Promise<void>;
}

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;
type ModelOptionsReadState = 'idle' | 'loading' | 'refreshing' | 'failed';

const TEMPLATE_PREFERENCE_STORAGE_KEY = 'mar.conversations.last-template-id.v1';

export interface ConversationEntryService {
  readonly templates: Ref<readonly ConversationTemplateSummary[]>;
  readonly selectedTemplateId: Ref<string | undefined>;
  readonly models: Ref<ConversationModelOptions['models']>;
  readonly modelOptionsLoaded: Readonly<Ref<boolean>>;
  readonly modelOptionsReadState: Readonly<Ref<ModelOptionsReadState>>;
  readonly selectedModelId: Ref<string | undefined>;
  readonly selectedEffort: Readonly<Ref<MarAgentReasoningEffort | undefined>>;
  readonly prompt: Ref<string>;
  readonly attachments: Ref<ConversationAttachment[]>;
  readonly submitting: Ref<boolean>;
  readonly target: Ref<ConversationSnapshot | undefined>;
  readonly projectId: Readonly<Ref<string | null>>;
  readonly projectTargetLocked: Readonly<Ref<boolean>>;
  readonly projectTargetUnavailable: Readonly<Ref<boolean>>;
  readonly writable: Readonly<Ref<boolean>>;
  loadTemplates(): Promise<void>;
  loadModelOptions(): Promise<void>;
  setTemplates(templates: readonly ConversationTemplateSummary[]): void;
  selectTemplate(templateId: string): void;
  selectModel(modelId: string): void;
  selectEffort(effort: MarAgentReasoningEffort | undefined): void;
  setProjectTarget(projectId: string | null): void;
  create(clientRequestId?: string): Promise<ConversationSnapshot>;
  addFiles(files: Iterable<File>): void;
  removeAttachment(id: string): void;
  retryAttachment(id: string): Promise<void>;
  submit(reasoningEffort?: MarAgentReasoningEffort): Promise<boolean>;
  suspend(): void;
  resume(): void;
  dispose(): void;
}

export function createConversationEntryService(
  request: Request,
  options: {
    readonly storage?: PreferenceStorage;
    readonly submission?: FirstMessageSubmission;
  } = {}
): ConversationEntryService {
  const templates = ref<readonly ConversationTemplateSummary[]>([]);
  const selectedTemplateId = ref<string>();
  const storage = options.storage ?? browserStorage();
  let preferredTemplateId = readPreferredTemplateId(storage);
  let creationClientRequestId: string | undefined;
  let creationModelId: string | undefined;
  let creationProjectId: string | null | undefined;
  let creationIntentRevision = 0;
  let templateLoadSequence = 0;
  let modelLoadSequence = 0;
  const models = shallowRef<ConversationModelOptions['models']>([]);
  const modelOptionsLoaded = ref(false);
  const modelOptionsReadState = ref<ModelOptionsReadState>('idle');
  const selectedModelId = ref<string>();
  // This belongs to the resumable draft, not the lifetime of its mounted Composer.
  const draftEffort = ref<MarAgentReasoningEffort>();

  function resetModelOptions(): void {
    modelLoadSequence += 1;
    models.value = [];
    modelOptionsLoaded.value = false;
    modelOptionsReadState.value = 'idle';
    selectedModelId.value = undefined;
    draftEffort.value = undefined;
  }
  const draft = (options.submission?.workspace.composerDraft ?? createConversationDraftService())
    .newChat;
  const prompt = draft.text;
  const attachments = ref<ConversationAttachment[]>([]);
  const submitting = ref(false);
  const target = ref<ConversationSnapshot>();
  // Once create succeeds, retry choices belong to that conversation, not to the next draft.
  const retryEffort = ref<MarAgentReasoningEffort>();
  const selectedEffort = computed(() => (target.value ? retryEffort.value : draftEffort.value));
  const projectId = ref<string | null>(null);
  const projectTargetLocked = ref(false);
  const projectTargetUnavailable = ref(false);
  let active = true;
  let generation = 0;
  let disposed = false;
  let messageIntent: { readonly fingerprint: string; readonly clientMessageId: string } | undefined;
  const writable = computed(() => {
    const workspace = options.submission?.workspace;
    return target.value === undefined || !sameTarget() || workspace?.watchReady.value === true;
  });

  function sameTarget(): boolean {
    const workspace = options.submission?.workspace;
    return (
      target.value !== undefined &&
      workspace?.selectedNodeId.value === target.value.conversation.nodeId &&
      workspace.selectedConversationId.value === target.value.conversation.id
    );
  }

  function requireActive(expectedGeneration: number): void {
    if (disposed) throw new Error('CONVERSATION_DRAFT_DISPOSED');
    if (!active || generation !== expectedGeneration) throw new Error('CONVERSATION_DRAFT_PAUSED');
  }

  async function bindSubmission(snapshot: ConversationSnapshot, expectedGeneration: number) {
    requireActive(expectedGeneration);
    const { workspace, select } = options.submission!;
    // Selection installs its Watch synchronously. Capture it before awaiting the ACK:
    // a reconnect can publish another ready Watch for the same conversation meanwhile.
    const opening = sameTarget() ? undefined : select(snapshot);
    const watchId = workspace.selectedWatchId();
    if (opening) await opening;
    return () => {
      requireActive(expectedGeneration);
      if (!sameTarget() || !workspace.watchReady.value || workspace.selectedWatchId() !== watchId)
        throw new Error('CONVERSATION_WATCH_NOT_READY');
    };
  }

  function addFiles(files: Iterable<File>): void {
    if (submitting.value || disposed) return;
    for (const file of files) {
      if (attachments.value.length >= 32) break;
      attachments.value.push({
        id: createUuid(),
        file,
        name: file.name,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
        clientRequestId: createUuid(),
        controller: new AbortController(),
        receivedBytes: 0,
        status: 'PENDING'
      });
    }
  }

  function releaseAttachments(): void {
    for (const attachment of attachments.value)
      if (attachment.previewUrl !== null) URL.revokeObjectURL(attachment.previewUrl);
    attachments.value = [];
  }

  function removeAttachment(id: string): void {
    if (submitting.value) return;
    const attachment = attachments.value.find((candidate) => candidate.id === id);
    attachment?.controller.abort();
    if (attachment?.previewUrl != null) URL.revokeObjectURL(attachment.previewUrl);
    attachments.value = attachments.value.filter((candidate) => candidate.id !== id);
  }

  async function uploadAttachment(
    attachment: ConversationAttachment,
    requireCurrent: () => void
  ): Promise<void> {
    const workspace = options.submission!.workspace;
    requireCurrent();
    if (
      attachment.status === 'FAILED' &&
      attachment.error !== undefined &&
      /^[A-Z][A-Z0-9_]+$/u.test(attachment.error)
    )
      attachment.clientRequestId = createUuid();
    attachment.status = 'UPLOADING';
    const progress = (upload: ConversationUpload): void => {
      attachment.receivedBytes = upload.receivedBytes;
      attachment.name = upload.name;
      if (upload.file !== undefined) attachment.fileId = upload.file.id;
    };
    try {
      if (isBmpAttachment(attachment.file)) {
        const file = await normalizeComposerImage(attachment.file);
        attachment.controller.signal.throwIfAborted();
        requireCurrent();
        applyConvertedImage(attachment, file);
        attachment.name = file.name;
      }
      const result = await workspace.uploadFile(
        attachment.file,
        attachment.clientRequestId,
        progress,
        attachment.controller.signal,
        'MESSAGE_ATTACHMENT'
      );
      progress(result);
      attachment.status = 'COMPLETED';
      delete attachment.error;
    } catch (error) {
      attachment.status = 'FAILED';
      attachment.error =
        errorCode(error) ?? (error instanceof Error ? error.message : 'CONVERSATION_UPLOAD_FAILED');
      throw error;
    }
  }

  async function retryAttachment(id: string): Promise<void> {
    if (submitting.value || disposed) return;
    const attachment = attachments.value.find((candidate) => candidate.id === id);
    if (attachment?.status !== 'FAILED') return;
    const submission = options.submission;
    if (target.value === undefined || submission === undefined) return;
    const expectedGeneration = generation;
    submitting.value = true;
    try {
      const requireCurrent = await bindSubmission(target.value, expectedGeneration);
      await uploadAttachment(attachment, requireCurrent);
    } finally {
      submitting.value = false;
      if (disposed) releaseAttachments();
    }
  }

  async function submit(reasoningEffort?: MarAgentReasoningEffort): Promise<boolean> {
    if (
      submitting.value ||
      disposed ||
      (prompt.value.trim() === '' && attachments.value.length === 0)
    )
      return false;
    const submission = options.submission;
    if (submission === undefined) throw new Error('CONVERSATION_REQUIRED');
    const expectedGeneration = generation;
    requireActive(expectedGeneration);
    submitting.value = true;
    // Keep the new-chat draft through creation, Watch and upload until the first send succeeds.
    const submittedPrompt = prompt.value;
    const clearSubmittedText = draft.captureSubmission();
    let submittedIntent: typeof messageIntent;
    try {
      if (target.value === undefined) {
        const requestedProject = projectId.value;
        const created = await create();
        retryEffort.value =
          created.conversation.modelId === selectedModelId.value ? draftEffort.value : undefined;
        target.value = created;
        projectId.value = target.value.conversation.projectId;
        submission.workspace.rememberConversation(target.value.conversation);
        if (!disposed && requestedProject !== null && projectId.value === null)
          submission.onProjectFallback();
      }
      const requireCurrent = await bindSubmission(target.value, expectedGeneration);
      for (const attachment of attachments.value) {
        if (attachment.status !== 'COMPLETED') await uploadAttachment(attachment, requireCurrent);
      }
      requireCurrent();
      const current = submission.workspace.snapshot.value!;
      if (current.models.length === 0) throw new Error('CONVERSATION_MODEL_REQUIRED');
      const input = {
        prompt: submittedPrompt,
        attachmentIds: attachments.value.flatMap((attachment) =>
          attachment.fileId === undefined ? [] : [attachment.fileId]
        ),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        modelId: current.conversation.modelId
      };
      const fingerprint = JSON.stringify(input);
      if (messageIntent?.fingerprint !== fingerprint)
        messageIntent = { fingerprint, clientMessageId: createUuid() };
      submittedIntent = messageIntent;
      const promote = submission.capturePromotion?.(
        current.conversation.nodeId,
        current.conversation.id
      );
      await submission.workspace.sendMessage({
        historyBody: submittedPrompt,
        ...input,
        clientMessageId: submittedIntent.clientMessageId
      });
      clearSubmittedText();
      releaseAttachments();
      messageIntent = undefined;
      target.value = undefined;
      retryEffort.value = undefined;
      if (!disposed) promote?.();
      return active && expectedGeneration === generation;
    } catch (error) {
      if (
        submittedIntent !== undefined &&
        messageIntent === submittedIntent &&
        errorCode(error) !== undefined
      )
        messageIntent = undefined;
      throw error;
    } finally {
      submitting.value = false;
      if (disposed) releaseAttachments();
    }
  }

  function suspend(): void {
    active = false;
    generation += 1;
  }
  function resume(): void {
    if (!disposed) active = true;
  }
  function dispose(): void {
    suspend();
    disposed = true;
    if (!submitting.value) releaseAttachments();
  }

  function resetCreationIntent(): void {
    creationClientRequestId = undefined;
    creationModelId = undefined;
    creationProjectId = undefined;
    projectTargetLocked.value = false;
    creationIntentRevision += 1;
  }

  async function loadTemplates(): Promise<void> {
    const sequence = ++templateLoadSequence;
    try {
      const nextTemplates = await listAvailableConversationTemplates(request);
      if (sequence !== templateLoadSequence) return;
      setTemplates(nextTemplates);
    } catch (error) {
      if (sequence === templateLoadSequence) throw error;
    }
  }

  function setTemplates(nextTemplates: readonly ConversationTemplateSummary[]): void {
    templates.value = [...nextTemplates];
    const currentTemplateId = selectedTemplateId.value;
    selectedTemplateId.value =
      templateIdIn(nextTemplates, currentTemplateId) ??
      templateIdIn(nextTemplates, preferredTemplateId) ??
      nextTemplates.find((template) => template.available)?.id;
    if (selectedTemplateId.value !== currentTemplateId) {
      resetModelOptions();
      resetCreationIntent();
    }
  }

  async function loadModelOptions(): Promise<void> {
    const templateId = selectedTemplateId.value;
    const template = templates.value.find((candidate) => candidate.id === templateId);
    if (templateId === undefined || template === undefined) {
      resetModelOptions();
      return;
    }
    const sequence = ++modelLoadSequence;
    // Refresh usable options in place, but show progress on first load and explicit retry.
    modelOptionsReadState.value =
      modelOptionsLoaded.value &&
      (modelOptionsReadState.value === 'idle' || modelOptionsReadState.value === 'refreshing')
        ? 'refreshing'
        : 'loading';
    try {
      const response = conversationModelOptionsSchema.parse(
        await request<unknown>(
          `/api/nodes/${encodeURIComponent(template.nodeId)}/conversation-templates/${encodeURIComponent(templateId)}/model-options`
        )
      );
      if (sequence !== modelLoadSequence || selectedTemplateId.value !== templateId) return;
      const currentModelId = selectedModelId.value;
      // A refresh must not replace a choice made while the request was in flight.
      const preference =
        currentModelId === undefined
          ? readModelPreference(storage, templateId)
          : { modelId: currentModelId, effort: draftEffort.value };
      const chosen = response.models.find((model) => model.id === preference?.modelId);
      const nextModelId = chosen?.id ?? response.defaultModelId ?? undefined;
      if (currentModelId !== undefined && nextModelId !== currentModelId) resetCreationIntent();
      draftEffort.value = chosen?.reasoningEfforts.find(
        (effort: MarAgentReasoningEffort) => effort === preference?.effort
      );
      models.value = response.models;
      selectedModelId.value = nextModelId;
      modelOptionsLoaded.value = true;
      modelOptionsReadState.value = 'idle';
    } catch {
      if (sequence === modelLoadSequence && selectedTemplateId.value === templateId)
        modelOptionsReadState.value = 'failed';
    }
  }

  function selectTemplate(templateId: string): void {
    if (templateIdIn(templates.value, templateId) === undefined)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AVAILABLE');
    if (selectedTemplateId.value !== templateId) {
      resetCreationIntent();
      resetModelOptions();
    }
    selectedTemplateId.value = templateId;
    preferredTemplateId = templateId;
    persistPreferredTemplateId(storage, templateId);
  }

  function selectModel(modelId: string): void {
    if (!models.value.some((model) => model.id === modelId))
      throw new Error('CONVERSATION_MODEL_NOT_AVAILABLE');
    if (selectedModelId.value !== modelId) {
      draftEffort.value = undefined;
      resetCreationIntent();
    }
    selectedModelId.value = modelId;
    persistSelection();
  }

  function selectEffort(effort: MarAgentReasoningEffort | undefined): void {
    if (target.value) {
      retryEffort.value = effort;
      return;
    }
    if (!effort) return;
    draftEffort.value = effort;
    persistSelection();
  }

  function persistSelection(): void {
    const templateId = selectedTemplateId.value;
    const modelId = selectedModelId.value;
    if (!templateId || !modelId || target.value) return;
    try {
      storage?.setItem(
        modelPreferenceKey(templateId),
        JSON.stringify({ modelId, effort: draftEffort.value })
      );
    } catch {
      // A blocked or full local store must not block sending.
    }
  }

  function setProjectTarget(nextProjectId: string | null): void {
    if (target.value !== undefined && target.value.conversation.projectId !== nextProjectId)
      throw new Error('CONVERSATION_CREATE_INTENT_CONFLICT');
    if (creationClientRequestId !== undefined && creationProjectId !== nextProjectId)
      throw new Error('CONVERSATION_CREATE_INTENT_CONFLICT');
    projectId.value = nextProjectId;
    projectTargetUnavailable.value = false;
  }

  async function create(clientRequestId?: string): Promise<ConversationSnapshot> {
    const templateId = selectedTemplateId.value;
    if (templateId === undefined) throw new Error('CONVERSATION_TEMPLATE_REQUIRED');
    const template = templates.value.find((candidate) => candidate.id === templateId);
    if (template === undefined || !template.available)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AVAILABLE');
    if (creationClientRequestId === undefined) {
      creationClientRequestId = clientRequestId ?? createUuid();
      creationModelId = selectedModelId.value;
      creationProjectId = projectId.value;
      projectTargetLocked.value = true;
    }
    const creationRevision = ++creationIntentRevision;
    let response: unknown;
    try {
      response = await request<unknown>(
        `/api/nodes/${encodeURIComponent(template.nodeId)}/conversations`,
        {
          method: 'POST',
          body: JSON.stringify({
            templateId,
            clientRequestId: creationClientRequestId,
            modelId: creationModelId,
            ...(creationProjectId === null ? {} : { projectId: creationProjectId })
          })
        }
      );
    } catch (error) {
      if (creationIntentRevision !== creationRevision) throw error;
      const code = errorCode(error);
      if (code === 'CONVERSATION_PROJECT_NOT_FOUND') projectTargetUnavailable.value = true;
      if (
        code === 'CONVERSATION_PROJECT_NOT_FOUND' ||
        code === 'CONVERSATION_CREATE_INTENT_CONFLICT'
      )
        resetCreationIntent();
      throw error;
    }
    try {
      const snapshot = conversationSnapshotSchema.parse(response);
      if (creationIntentRevision === creationRevision) resetCreationIntent();
      return snapshot;
    } catch {
      throw new Error('CONVERSATION_RESPONSE_INVALID');
    }
  }

  return {
    templates,
    selectedTemplateId,
    models,
    modelOptionsLoaded,
    modelOptionsReadState,
    selectedModelId,
    selectedEffort,
    prompt,
    attachments,
    submitting,
    target,
    projectId,
    projectTargetLocked,
    projectTargetUnavailable,
    writable,
    loadTemplates,
    loadModelOptions,
    setTemplates,
    selectTemplate,
    selectModel,
    selectEffort,
    setProjectTarget,
    create,
    addFiles,
    removeAttachment,
    retryAttachment,
    submit,
    suspend,
    resume,
    dispose
  };
}

function templateIdIn(
  templates: readonly ConversationTemplateSummary[],
  templateId: string | undefined
): string | undefined {
  return templateId !== undefined &&
    templates.some((template) => template.available && template.id === templateId)
    ? templateId
    : undefined;
}

function browserStorage(): PreferenceStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function modelPreferenceKey(templateId: string): string {
  return 'mar.conversations.draft-model.v1.' + templateId;
}

function readModelPreference(
  storage: PreferenceStorage | undefined,
  templateId: string
): { modelId?: unknown; effort?: unknown } | undefined {
  try {
    const raw = storage?.getItem(modelPreferenceKey(templateId));
    if (!raw) return undefined;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && 'modelId' in value) return value;
  } catch {
    // Ignore corrupt preferences and use the environment default.
  }
  return undefined;
}

function readPreferredTemplateId(storage: PreferenceStorage | undefined): string | undefined {
  try {
    const stored = storage?.getItem(TEMPLATE_PREFERENCE_STORAGE_KEY)?.trim();
    return stored === undefined || stored.length === 0 ? undefined : stored;
  } catch {
    return undefined;
  }
}

function persistPreferredTemplateId(
  storage: PreferenceStorage | undefined,
  templateId: string
): void {
  try {
    storage?.setItem(TEMPLATE_PREFERENCE_STORAGE_KEY, templateId);
  } catch {
    // Template preference is a local convenience only.
  }
}
