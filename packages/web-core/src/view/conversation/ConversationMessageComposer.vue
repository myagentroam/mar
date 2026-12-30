<script setup lang="ts">
import ComposerCommandPicker from '../composer/ComposerCommandPicker.vue';
import {
  createConversationCommands,
  conversationGoalInput
} from '../../service/conversation-goal.js';
import ComposerReferencePicker from '../composer/ComposerReferencePicker.vue';
import {
  createComposerReferenceService,
  type ComposerReferenceCandidate
} from '../../service/composer-reference-service.js';
import { useConversationFilePicker } from '../../service/conversation-file-picker.js';
import { useMessageBoxSignal } from '../../service/message-box-lifetime.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import ComposerModelEffortSelect from '../composer/ComposerModelEffortSelect.vue';
import { effortPresentation } from '../../util/workbench-presentation.js';
import { createUuid } from '../../util/uuid.js';
// Owns target-specific attachments and quotes; quote callbacks bind its watch and reuse the existing submission snapshot.
import { parseComposerTags, type ComposerReference } from '@myagentroam/protocol';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import { bindQuoteReceiver, createQuoteLocator } from '../../service/composer-quote-target.js';
import { composerReferenceKey } from '../../util/composer-reference.js';
import { serializeComposerMessage } from '../../service/composer-skill-token-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import ComposerAttachmentMenu from '../composer/ComposerAttachmentMenu.vue';
import ComposerAttachmentList from '../composer/ComposerAttachmentList.vue';
import ImagePreviewDialogs from './ImagePreviewDialogs.vue';
import ComposerQueue from '../composer/ComposerQueue.vue';
import { createComposerQueueService } from '../../service/composer-queue-service.js';
import type { ConversationQueueCommand } from '@myagentroam/protocol';
import ComposerKeyboardHint from '../composer/ComposerKeyboardHint.vue';
import ComposerSendButton from '../composer/ComposerSendButton.vue';
import '../composer/composer-toolbar.css';
import {
  resolveMarAgentDefaultReasoningEffort,
  type MarAgentReasoningEffort,
  type ConversationTemplateSummary
} from '@myagentroam/protocol';
import { MarMessageBox } from '../../service/message-box-service.js';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  composerHistoryDirection,
  registerComposerModelShortcut,
  registerComposerShortcuts
} from '../../service/composer-shortcut-service.js';
import type { ComposerDeliveryIntent } from '../../model/workbench.js';
import { composerSendKeys, shortcutTooltip } from '../../service/console-shortcut-keys.js';
import { createComposerAttachmentInputService } from '../../service/composer-attachment-input-service.js';
import { createWorkbenchClockService } from '../../service/workbench-clock-service.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  conversationSubmissionContext,
  type createConversationWorkspaceService
} from '../../service/conversation-workspace-service.js';
import {
  createConversationAttachment,
  uploadConversationAttachment,
  type ConversationAttachment
} from '../../service/conversation-attachment.js';
import type { createConversationEntryService } from '../../service/conversation-entry-service.js';
import { errorCode } from '../../util/api-error.js';
import { errorMessage } from '../../util/error-presentation.js';
import {
  applyConvertedImage,
  isBmpAttachment,
  normalizeComposerImage
} from '../../util/composer-image-compatibility.js';
import {
  conversationActivityLabel,
  conversationActivityBusy,
  conversationElapsedLabel
} from '../../util/conversation-activity.js';
import ConversationWindow, {
  type WindowComposer,
  type WindowHistory,
  type WindowTimeline
} from './ConversationWindow.vue';

const props = defineProps<{
  readonly connected?: boolean;
  readonly history?: WindowHistory;
  readonly timeline?: WindowTimeline | undefined;
  readonly pending?: boolean;
  readonly workspace: ReturnType<typeof createConversationWorkspaceService>;
  readonly mobileViewport: boolean;
  readonly readonly: boolean;
  readonly nodeOffline?: boolean;
  readonly templateChangeBlocked?: boolean;
  readonly draft?: boolean;
  readonly draftProjectName?: string | undefined;
  readonly entry?: ReturnType<typeof createConversationEntryService>;
  readonly reloadTemplates?: (visible: boolean) => void;
  readonly reloadModels?: (visible: boolean) => void;
  readonly draftTemplatesLoading?: boolean;
  readonly draftTemplatesFailed?: boolean;
  readonly draftModelsLoading?: boolean;
  readonly draftModelsFailed?: boolean;
}>();
const emit = defineEmits<{
  started: [];
  submittingMessage: [];
}>();

const messagePlaceholder = computed(() => {
  if (props.readonly) return '';
  return props.draft && props.draftProjectName
    ? translate('conversations.projectChatPlaceholder', { name: props.draftProjectName })
    : translate('conversations.messagePlaceholder');
});
// The existing-chat Composer is keyed by node and chat, independent of Watch readiness.
const chatDraft = props.draft
  ? undefined
  : props.workspace.composerDraft.forConversation(
      props.workspace.selectedNodeId.value!,
      props.workspace.selectedConversationId.value!
    );
const input = chatDraft?.text ?? props.entry!.prompt;
const references = ref<readonly ComposerReference[]>([]);
const conversationWindow = ref<InstanceType<typeof ConversationWindow>>();
const modelSelect = ref<InstanceType<typeof ComposerModelEffortSelect>>();
const sentHistory = props.workspace.createHistoryNavigation?.();
const composer = computed(() => conversationWindow.value?.editor);
const attachments =
  props.draft && props.entry ? props.entry.attachments : ref<ConversationAttachment[]>([]);
const previewId = ref<string>();
const previewAttachment = computed(() =>
  attachments.value.find((item) => item.id === previewId.value)
);
const draggingAttachments = ref(false);
const fileInput = ref<HTMLInputElement>();
const configurationUpdating = ref(false);
const existingTemplates = ref<readonly ConversationTemplateSummary[]>([]);
let disposed = false;
const templatesLoading = ref(false);
const templatesFailed = ref(false);
const menuTemplatesLoading = computed(() =>
  props.draft
    ? props.draftTemplatesLoading && draftTemplates.value.length === 0
    : templatesLoading.value && existingTemplates.value.length === 0
);
const menuTemplatesFailed = computed(() =>
  props.draft ? props.draftTemplatesFailed : templatesFailed.value
);
const templateMenuOpen = ref(false);
let messageIntent:
  | {
      readonly fingerprint: string;
      readonly clientMessageId: string;
    }
  | undefined;

function restoreMessage(text: string): void {
  sentHistory?.reset();
  const parts = parseComposerTags(text);
  references.value = parts.flatMap((part) =>
    part.kind === 'mar_references' ? part.payload.references : []
  );
  input.value = parts
    .map((part) =>
      part.kind === 'mar_references' ? '' : part.kind === 'text' ? part.text : part.raw
    )
    .join('')
    .trim();
  messageIntent = undefined;
  composer.value?.focusAt(text.length);
}

const quoteTarget: ComposerQuoteTarget = {
  locator: createQuoteLocator(),
  references: () => references.value,
  capture() {
    const target = props.workspace.selectedWatchId();
    if (props.draft || composerReadonly.value || disposed || target === undefined) return undefined;
    return bindQuoteReceiver(
      { references, input },
      () =>
        !props.draft &&
        !composerReadonly.value &&
        !disposed &&
        target === props.workspace.selectedWatchId(),
      () => showMessage(translate('composer.quoteTooLarge'), 'warning')
    );
  }
};
defineExpose({ restoreMessage, quoteTarget });

const snapshot = computed(() => {
  if (!props.draft || !props.entry) return props.workspace.snapshot.value;
  const target = props.entry.target.value;
  if (target === undefined) return undefined;
  return props.workspace.selectedNodeId.value === target.conversation.nodeId &&
    props.workspace.selectedConversationId.value === target.conversation.id
    ? (props.workspace.snapshot.value ?? target)
    : target;
});
const selectedSubmissionContext = computed(() => {
  const conversation = snapshot.value?.conversation;
  return conversation === undefined
    ? undefined
    : conversationSubmissionContext(conversation.nodeId, conversation.id);
});
// A draft can change projects or templates without replacing the entry service.
const attachmentOwner = computed(() =>
  JSON.stringify([
    selectedSubmissionContext.value,
    snapshot.value?.conversation.activeVersionId,
    props.entry?.projectId.value,
    props.entry?.selectedTemplateId.value
  ])
);
function attachmentWatchId() {
  return props.draft && !props.entry?.target.value ? undefined : props.workspace.selectedWatchId();
}
// Dialogs and drops stay bound to the exact Watch; only the native picker can resume.
function attachmentTarget() {
  return JSON.stringify([attachmentOwner.value, attachmentWatchId()]);
}
const dialogSignal = useMessageBoxSignal(attachmentTarget);
const submitting = computed(
  () =>
    (props.draft === true && props.entry?.submitting.value === true) ||
    (props.workspace.messageSubmitting.value &&
      props.workspace.messageSubmissionContext.value === selectedSubmissionContext.value)
);
const activeRun = computed(() => {
  const run = snapshot.value?.run;
  return run !== null && run !== undefined && ['RUNNING', 'CANCELLING'].includes(run.status)
    ? run
    : undefined;
});
const goalStartedAt = computed(() =>
  props.draft ? undefined : snapshot.value?.queue?.goal?.startedAt
);
const clockRun = computed(() => {
  const run = activeRun.value;
  const conversation = snapshot.value?.conversation;
  const startedAt = goalStartedAt.value ?? run?.startedAt;
  if (startedAt === undefined || conversation === undefined) return undefined;
  return {
    sessionId: conversation.sessionId,
    startedAt
  };
});
const authoritativeWorking = computed(() => clockRun.value !== undefined);
const {
  working: clockWorking,
  workingNow,
  workingStartedAt
} = createWorkbenchClockService(
  computed(() => snapshot.value?.conversation.sessionId),
  authoritativeWorking,
  clockRun
);
const pendingAttachments = computed(() =>
  attachments.value.some((attachment) => attachment.status === 'UPLOADING')
);
const failedAttachments = computed(() =>
  attachments.value.some((attachment) => attachment.status === 'FAILED')
);
const completedAttachmentIds = computed(() =>
  attachments.value.flatMap((attachment) =>
    attachment.status === 'COMPLETED' && attachment.fileId !== undefined ? [attachment.fileId] : []
  )
);
const inputHasContent = computed(
  () =>
    input.value.trim().length > 0 ||
    references.value.length > 0 ||
    completedAttachmentIds.value.length > 0 ||
    attachments.value.some((attachment) => attachment.status === 'PENDING')
);
const pendingStops = reactive(new Set<string>());
const stopStatus = computed(() => {
  const conversation = snapshot.value?.conversation;
  if (
    conversation === undefined ||
    props.workspace.selectedNodeId.value !== conversation.nodeId ||
    props.workspace.selectedConversationId.value !== conversation.id
  )
    return 'IDLE';
  if (conversation.activity.status === 'CANCELLING' || activeRun.value?.status === 'CANCELLING')
    return 'CANCELLING';
  return authoritativeWorking.value ? 'RUNNING' : conversation.activity.status;
});
// The activity update can confirm Stop before Watch changes the Run status.
const canReplaceCurrent = computed(
  () => activeRun.value !== undefined && stopStatus.value === 'RUNNING'
);
// A cached conversation can accept local edits before Watch admits remote actions.
const actionsBlocked = computed(
  () =>
    props.readonly ||
    (!props.draft && (props.connected === false || !props.workspace.watchReady.value))
);
const canStopCurrent = computed(
  () =>
    !actionsBlocked.value &&
    stopStatus.value === 'RUNNING' &&
    selectedSubmissionContext.value !== undefined &&
    !pendingStops.has(selectedSubmissionContext.value)
);
const inputReadonly = computed(
  () =>
    props.readonly ||
    props.workspace.templateChanging.value ||
    (!props.draft && props.connected === false) ||
    (props.draft === true && props.entry?.writable.value === false) ||
    stopStatus.value === 'CANCELLING' ||
    (activeRun.value !== undefined && !canReplaceCurrent.value)
);
const composerReadonly = computed(
  () => inputReadonly.value || actionsBlocked.value || submitting.value
);
const queue = computed(() => (props.draft ? undefined : snapshot.value?.queue));
const commands = createConversationCommands(
  input,
  computed(() => !!props.draft),
  queue
);
const { runner } = commands;
const goalPicker = runner.commandPickerOpen;
function selectGoal() {
  runner.acceptPicker({ send: () => void changeGoal('begin') });
}
function dismissPickers() {
  referencePicker.close();
  runner.dismissPicker();
}
const referencePicker = createComposerReferenceService(
  input,
  {
    context: computed(attachmentTarget),
    ready: () => !!snapshot.value && !composerReadonly.value,
    search: (query, signal) => props.workspace.searchFiles(query, signal)
  },
  references
);
watch(composerReadonly, (locked) => {
  if (locked) dismissPickers();
});
function updateReference(cursor: number) {
  if (composerReadonly.value) return;
  commands.update(cursor);
  referencePicker.update(cursor);
  if (referencePicker.open.value) runner.dismissPicker();
  referencePicker.scheduleSearch();
}
function selectReference(candidate: ComposerReferenceCandidate) {
  if (composerReadonly.value) return;
  referencePicker.selectCandidate(
    candidate,
    (start, end, text) => composer.value?.replaceRange(start, end, text) ?? false
  );
}
const working = clockWorking;
const sendLabel = computed(() =>
  translate(submitting.value ? 'workbench.sending' : 'conversations.send')
);
const sendDisabled = computed(
  () =>
    composerReadonly.value ||
    pendingAttachments.value ||
    failedAttachments.value ||
    !inputHasContent.value ||
    (runner.activeCommandStates.value.length > 0 && !input.value.trim()) ||
    configurationUpdating.value ||
    modelUnavailable.value
);
const workingLabel = computed(() =>
  conversationActivityLabel(activeRun.value, props.readonly ? [] : props.workspace.turns.value)
);
const elapsedLabel = computed(() =>
  props.readonly ? '' : conversationElapsedLabel(workingStartedAt.value, workingNow.value)
);
const models = computed(
  () => snapshot.value?.models ?? (props.draft ? (props.entry?.models.value ?? []) : [])
);
const selectedModelId = computed(
  () =>
    snapshot.value?.conversation.modelId ??
    (props.draft ? (props.entry?.selectedModelId.value ?? '') : '')
);
const modelUnavailable = computed(
  () =>
    (snapshot.value !== undefined ||
      (props.draft === true && props.entry?.modelOptionsLoaded.value === true)) &&
    models.value.length === 0
);
const modelSelectionDisabled = computed(
  () =>
    actionsBlocked.value ||
    (props.draft === true && props.entry?.writable.value === false) ||
    submitting.value ||
    activeRun.value !== undefined ||
    configurationUpdating.value ||
    props.workspace.templateChanging.value ||
    modelUnavailable.value ||
    (props.draft === true &&
      snapshot.value === undefined &&
      props.entry?.modelOptionsLoaded.value !== true)
);
const selectedModel = computed(() =>
  models.value.find((model) => model.id === selectedModelId.value)
);
const modelChoices = computed(() => {
  const grouped = models.value.some((model) => model.hostedPersonal);
  return models.value
    .map(({ id, name, hostedPersonal }) => ({
      id,
      label: name,
      ...(grouped
        ? {
            group: translate(
              hostedPersonal ? 'conversations.personalModels' : 'conversations.organizationModels'
            ),
            personal: !!hostedPersonal
          }
        : {})
    }))
    .sort((a, b) => Number(!!a.personal) - Number(!!b.personal));
});
const efforts = computed<readonly MarAgentReasoningEffort[]>(
  () => selectedModel.value?.reasoningEfforts ?? []
);
const effortOverride = computed(() => {
  const conversation = snapshot.value?.conversation;
  const saved = props.workspace.effortOverride?.value;
  const effort = props.draft
    ? props.entry?.selectedEffort.value
    : saved &&
        saved.conversationId === conversation?.id &&
        saved.templateId === conversation.templateId &&
        saved.modelId === selectedModelId.value
      ? saved.effort
      : undefined;
  return effort && efforts.value.includes(effort) ? effort : undefined;
});
const selectedEffort = computed(
  () =>
    effortOverride.value ??
    (efforts.value.length
      ? resolveMarAgentDefaultReasoningEffort(
          selectedModel.value?.defaultReasoningEffort,
          efforts.value
        )
      : '')
);
const modelEffortLabel = computed(() =>
  [
    selectedModel.value?.name || selectedModelId.value || translate('conversations.model'),
    effortPresentation(selectedEffort.value)
  ]
    .filter(Boolean)
    .join(' ')
);
function updateModelEffort(value: string) {
  if (modelSelectionDisabled.value) return;
  if (value.startsWith('model:')) return updateModel(value.slice(6));
  const effort = efforts.value.find((item) => value === `effort:${item}`);
  if (!effort) return;
  const conversation = snapshot.value?.conversation;
  if (props.draft && props.entry) props.entry.selectEffort(effort);
  else if (conversation)
    props.workspace.effortOverride.value = {
      conversationId: conversation.id,
      templateId: conversation.templateId,
      modelId: conversation.modelId,
      effort
    };
}
const templateName = computed(() => snapshot.value?.conversation.templateName ?? '');
const draftTemplates = computed(() => props.entry?.templates.value ?? []);
const draftTemplateId = computed(() => props.entry?.selectedTemplateId.value ?? '');
const draftTemplateLabel = computed(
  () =>
    draftTemplates.value.find((template) => template.id === draftTemplateId.value)?.name ??
    translate('conversations.templatePlaceholder')
);
const templateSelectionDisabled = computed(() =>
  props.draft
    ? props.readonly || submitting.value
    : actionsBlocked.value ||
      props.templateChangeBlocked === true ||
      snapshot.value?.conversation.status !== 'ACTIVE' ||
      snapshot.value.conversation.activity.status !== 'IDLE' ||
      activeRun.value !== undefined ||
      submitting.value ||
      pendingAttachments.value ||
      configurationUpdating.value ||
      props.workspace.templateChanging.value
);
const menuTemplates = computed(() =>
  props.draft ? draftTemplates.value : existingTemplates.value
);
const menuTemplateId = computed(() =>
  props.draft ? draftTemplateId.value : snapshot.value?.conversation.templateId
);
watch([menuTemplateId, selectedModelId], () => {
  if (!props.draft) props.workspace.effortOverride.value = undefined;
  else if (snapshot.value) props.entry?.selectEffort(undefined);
});
const menuTemplateLabel = computed(() =>
  props.draft ? draftTemplateLabel.value : templateName.value
);
const loadedTemplateLabel = computed(() =>
  templateName.value === ''
    ? ''
    : translate('conversations.loadedTemplateNamed', { name: templateName.value })
);
const canAcceptFiles = () => !disposed && !composerReadonly.value;
const attachmentInput = createComposerAttachmentInputService({
  canAcceptFiles,
  targetKey: attachmentTarget,
  addFiles: queueFiles,
  confirmDrop: confirmDroppedAttachments,
  rejectDirectory: () =>
    showMessage(translate('conversations.folderAttachmentUnsupported'), 'warning'),
  setDragging: (dragging) => (draggingAttachments.value = dragging)
});

watch(input, () => {
  messageIntent = undefined;
});

const attachmentBindings = computed(attachmentInput.bindings);
const filePicker = useConversationFilePicker({
  target: () => attachmentOwner.value,
  watchId: attachmentWatchId,
  failed: () => props.workspace.watchFailureCode?.value !== undefined,
  writable: canAcceptFiles,
  accept: (files) => attachmentBindings.value.onAttachText(files)
});

function queueFiles(files: Iterable<File>): void {
  if (props.draft && props.entry) {
    props.entry.addFiles(files);
    return;
  }
  for (const file of files) {
    if (attachments.value.length >= 32) {
      showMessage(translate('conversations.attachmentLimit'), 'warning');
      break;
    }
    const attachment = reactive(createConversationAttachment(file));
    attachments.value = [...attachments.value, attachment];
    messageIntent = undefined;
    if (!props.draft || snapshot.value !== undefined) void uploadAttachment(attachment);
  }
}

async function uploadAttachment(attachment: ConversationAttachment): Promise<void> {
  attachment.status = 'UPLOADING';
  try {
    if (isBmpAttachment(attachment.file)) {
      // Conversion is local. A replacement Watch must not inherit the pending upload.
      const owner = attachmentInput.target();
      const file = await normalizeComposerImage(attachment.file);
      attachment.controller.signal.throwIfAborted();
      applyConvertedImage(attachment, file);
      attachment.name = file.name;
      if (!attachmentInput.isCurrent(owner)) {
        attachment.status = 'FAILED';
        attachment.error = translate('conversations.attachmentUploadPaused');
        return;
      }
    }
    await uploadConversationAttachment(attachment, props.workspace.uploadFile);
  } catch (error) {
    attachment.status = 'FAILED';
    attachment.error = conversationErrorMessage(error);
  }
}

function retryAttachment(attachmentId: string): void {
  if (composerReadonly.value) return;
  if (props.draft && props.entry) {
    void props.entry
      .retryAttachment(attachmentId)
      .catch((error) => showMessage(conversationErrorMessage(error), 'error', error));
    return;
  }
  const attachment = attachments.value.find((candidate) => candidate.id === attachmentId);
  if (attachment === undefined || attachment.status !== 'FAILED') return;
  messageIntent = undefined;
  void uploadAttachment(attachment);
}

function removeAttachment(attachmentId: string): void {
  if (props.draft && props.entry) {
    props.entry.removeAttachment(attachmentId);
    return;
  }
  const attachment = attachments.value.find((candidate) => candidate.id === attachmentId);
  attachment?.controller.abort();
  if (attachment?.previewUrl !== null && attachment?.previewUrl !== undefined)
    URL.revokeObjectURL(attachment.previewUrl);
  attachments.value = attachments.value.filter((candidate) => candidate.id !== attachmentId);
  messageIntent = undefined;
}

function messageFingerprint(): string {
  return JSON.stringify({
    input: input.value,
    references: references.value,
    attachments: completedAttachmentIds.value,
    modelId: selectedModelId.value,
    reasoningEffort: effortOverride.value,
    templateId: snapshot.value?.conversation.templateId ?? draftTemplateId.value
  });
}

async function selectTemplate(templateId: string): Promise<void> {
  if (props.draft) {
    props.entry?.selectTemplate(templateId);
    messageIntent = undefined;
    props.reloadModels?.(true);
    return;
  }
  const conversation = snapshot.value?.conversation;
  const target = existingTemplates.value.find((template) => template.id === templateId);
  if (
    templateSelectionDisabled.value ||
    conversation === undefined ||
    target === undefined ||
    templateId === conversation.templateId
  )
    return;
  const watchId = props.workspace.selectedWatchId();
  try {
    await MarMessageBox.confirm(
      translate('conversations.templateSwitchConfirmation', { name: target.name }),
      translate('conversations.templateSwitchTitle'),
      {
        signal: dialogSignal(),
        confirmButtonText: translate('conversations.switchTemplate'),
        cancelButtonText: translate('common.cancel')
      }
    );
  } catch {
    return;
  }
  if (
    disposed ||
    templateSelectionDisabled.value ||
    props.workspace.selectedWatchId() !== watchId ||
    snapshot.value?.conversation.id !== conversation.id ||
    snapshot.value.conversation.nodeId !== conversation.nodeId ||
    snapshot.value.conversation.templateId !== conversation.templateId ||
    snapshot.value.conversation.activeVersionId !== conversation.activeVersionId
  )
    return;
  try {
    await props.workspace.switchTemplate(templateId, conversation.templateId);
    messageIntent = undefined;
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  }
}

async function handleTemplateMenuVisibility(visible: boolean): Promise<void> {
  templateMenuOpen.value = visible;
  if (!visible) return;
  if (props.draft) {
    props.reloadTemplates?.(true);
    return;
  }
  const conversation = snapshot.value?.conversation;
  if (conversation === undefined || templatesLoading.value) return;
  templatesLoading.value = true;
  templatesFailed.value = false;
  try {
    const templates = await props.workspace.listTemplateOptions();
    if (
      snapshot.value?.conversation.id === conversation.id &&
      snapshot.value.conversation.nodeId === conversation.nodeId
    )
      existingTemplates.value = templates;
  } catch (error) {
    templatesFailed.value = true;
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    templatesLoading.value = false;
  }
}

async function confirmDroppedAttachments(files: readonly File[]): Promise<boolean> {
  try {
    await MarMessageBox.confirm(
      translate('conversations.confirmDroppedAttachments', { count: files.length }),
      translate('conversations.confirmDroppedAttachmentsTitle'),
      {
        signal: dialogSignal(),
        confirmButtonText: translate('conversations.confirmUpload'),
        cancelButtonText: translate('conversations.cancel')
      }
    );
    return true;
  } catch {
    return false;
  }
}

async function send(intent: ComposerDeliveryIntent = 'SEND'): Promise<void> {
  if (sendDisabled.value) return;
  sentHistory?.reset();
  const { goal, prompt } = conversationGoalInput(
    input.value,
    runner.activeCommandStates.value.length > 0
  );
  if (goal === 'begin' || goal === 'clear') {
    const original = input.value;
    if ((await changeGoal(goal)) && input.value === original) input.value = '';
    return;
  }
  if (props.draft && props.entry) {
    try {
      if (
        await props.entry.submit(
          effortOverride.value,
          references.value,
          goal === 'start' ? prompt : undefined
        )
      )
        emit('started');
    } catch (error) {
      if (errorCode(error) !== 'CONVERSATION_START_CANCELLED')
        showMessage(conversationErrorMessage(error), 'error', error);
    }
    return;
  }
  let submittedIntent: typeof messageIntent;
  try {
    if (snapshot.value === undefined) return;
    const submittedContext = selectedSubmissionContext.value;
    const clearSubmittedText = chatDraft!.captureSubmission();
    const submittedMessage = messageFingerprint();
    const submittedAttachments = attachments.value;
    const fingerprint = JSON.stringify({ intent, goal, message: submittedMessage });
    if (messageIntent?.fingerprint !== fingerprint)
      messageIntent = { fingerprint, clientMessageId: createUuid() };
    submittedIntent = messageIntent;
    emit('submittingMessage');
    await props.workspace.sendMessage({
      historyBody: input.value,
      ...(goal ? { goal } : {}),
      prompt: serializeComposerMessage([], prompt, references.value),
      attachmentIds: completedAttachmentIds.value,
      clientMessageId: submittedIntent.clientMessageId,
      modelId: selectedModelId.value,
      ...(effortOverride.value ? { reasoningEffort: effortOverride.value } : {}),
      deliveryIntent: intent
    });
    if (disposed || submittedContext !== selectedSubmissionContext.value) {
      clearSubmittedText();
      return;
    }
    if (
      messageIntent !== submittedIntent ||
      messageFingerprint() !== submittedMessage ||
      attachments.value !== submittedAttachments
    )
      return;
    clearSubmittedText();
    references.value = [];
    for (const attachment of attachments.value)
      if (attachment.previewUrl !== null) URL.revokeObjectURL(attachment.previewUrl);
    attachments.value = [];
    messageIntent = undefined;
  } catch (error) {
    if (messageIntent === submittedIntent && errorCode(error) !== undefined)
      messageIntent = undefined;
    if (errorCode(error) !== 'CONVERSATION_START_CANCELLED')
      showMessage(conversationErrorMessage(error), 'error', error);
  }
}

let unregisterModelShortcut: (() => void) | undefined;
let unregisterComposerActions: (() => void) | undefined;
onMounted(() => {
  unregisterModelShortcut = registerComposerModelShortcut(
    () => composer.value?.editorElement,
    () => modelSelect.value?.openModelMenu() === true
  );
  unregisterComposerActions = registerComposerShortcuts({
    owner: () => composer.value?.editorElement,
    canSend: () => !props.mobileViewport && !referencePicker.open.value && !goalPicker.value,
    canStop: () => canStopCurrent.value && !referencePicker.open.value && !goalPicker.value,
    send: (intent) => {
      void send(intent);
    },
    stop: () => {
      void stop();
    }
  });
});

async function updateModel(modelId: string): Promise<void> {
  if (modelSelectionDisabled.value || modelId === selectedModelId.value) return;
  if (props.draft === true && snapshot.value === undefined) {
    try {
      props.entry?.selectModel(modelId);
      messageIntent = undefined;
    } catch (error) {
      showMessage(conversationErrorMessage(error), 'error', error);
    }
    return;
  }
  configurationUpdating.value = true;
  try {
    await props.workspace.updateConfiguration({ modelId });
    messageIntent = undefined;
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    configurationUpdating.value = false;
  }
}

async function stop(): Promise<void> {
  const context = selectedSubmissionContext.value;
  if (context === undefined || !canStopCurrent.value) return;
  pendingStops.add(context);
  try {
    await props.workspace.interrupt();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    pendingStops.delete(context);
  }
}

async function changeGoal(goal: 'begin' | 'clear' | 'start', objective?: string) {
  if (composerReadonly.value) return false;
  runner.dismissPicker();
  if (goal === 'begin' && (queue.value?.goal || runner.activeCommandStates.value.length)) {
    showMessage(translate('goal.alreadyActive'), 'info');
    return true;
  }
  if (props.draft) {
    if (goal === 'begin') runner.stageDraftCommand(commands.command.value, '/goal');
    else runner.reset();
    return true;
  }
  try {
    await props.workspace.sendMessage({
      goal,
      prompt: objective ?? (goal === 'clear' ? '/goal --clear' : '/goal'),
      attachmentIds: [],
      clientMessageId: createUuid(),
      modelId: selectedModelId.value,
      ...(effortOverride.value ? { reasoningEffort: effortOverride.value } : {})
    });
    return true;
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
    return false;
  }
}
const editor = createComposerQueueService();
const { editingContent, editingQueueItemId, draggingQueueItemId } = editor;
watch(
  selectedSubmissionContext,
  () => {
    sentHistory?.reset();
    editor.finishEditing();
    draggingQueueItemId.value = undefined;
  },
  { flush: 'sync' }
);
watch(queue, (value) => {
  if (!value?.items.some((item) => item.queueItemId === editingQueueItemId.value))
    editor.finishEditing();
});
async function mutateQueue(
  command: ConversationQueueCommand,
  edit?: { content: string; saved: () => boolean }
) {
  const context = selectedSubmissionContext.value;
  if (composerReadonly.value || !context) return false;
  try {
    await props.workspace.changeQueue(command, edit);
    return !disposed && context === selectedSubmissionContext.value;
  } catch (error) {
    if (!disposed && context === selectedSubmissionContext.value)
      showMessage(conversationErrorMessage(error), 'error', error);
    return false;
  }
}
function reorderQueue(target: string) {
  const current = queue.value;
  const source = draggingQueueItemId.value;
  draggingQueueItemId.value = undefined;
  if (!current || !source || source === target) return;
  const ids = current.items.map((item) => item.queueItemId);
  const from = ids.indexOf(source),
    to = ids.indexOf(target);
  if (from < 0 || to < 0) return;
  ids.splice(from, 1);
  ids.splice(to, 0, source);
  void mutateQueue({ action: 'reorder', expectedVersion: current.version, queueItemIds: ids });
}
function captureQueueEdit(queueItemId: string, text: string) {
  if (!text.trim() || editingQueueItemId.value !== queueItemId) return;
  return {
    content: editor.serializeEditedContent(text),
    saved: () => {
      if (
        disposed ||
        inputReadonly.value ||
        editingQueueItemId.value !== queueItemId ||
        editingContent.value !== text
      )
        return false;
      editor.finishEditing();
      return true;
    }
  };
}
async function saveQueue(queueItemId: string) {
  const edit = captureQueueEdit(queueItemId, editingContent.value);
  if (edit && (await mutateQueue({ action: 'edit', queueItemId, content: edit.content })))
    edit.saved();
}
async function executeQueue({ queueItemId }: { queueItemId: string }, text?: string) {
  const edit = text === undefined ? undefined : captureQueueEdit(queueItemId, text);
  if (text !== undefined && !edit) return;
  if (queue.value?.items.some((item) => item.queueItemId === queueItemId))
    await mutateQueue({ action: 'execute', queueItemId }, edit);
}

function attachmentError(attachment: ConversationAttachment): string | undefined {
  return props.draft && attachment.error !== undefined
    ? conversationErrorMessage(new Error(attachment.error))
    : attachment.error;
}

function conversationErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
    case 'NODE_OFFLINE':
      return translate('conversationActivity.nodeOffline');
    case 'COMPOSER_MESSAGE_TOO_LARGE':
    case 'SECRET_NOT_FOUND':
    case 'UPLOAD_CANCELLED':
    case 'COMPOSER_IMAGE_CONVERSION_FAILED':
    case 'COMPOSER_IMAGE_LIMIT_EXCEEDED':
      return errorMessage(error);
    case 'CONVERSATION_QUEUE_FULL':
      return translate('generated.sessionPresentation.queueFull');
    case 'QUEUE_VERSION_CONFLICT':
      return translate('generated.workspaceQueueService.theQueueOrderChangedTryAgain', {
        value0: errorMessage(error)
      });
    case 'CONVERSATION_DRAFT_PAUSED':
      return translate('conversations.firstMessagePaused');
    case 'CONVERSATION_DRAFT_DISPOSED':
      return translate('conversations.firstMessageDisposed');
    case 'CONVERSATION_WATCH_NOT_READY':
      return translate('conversations.firstMessageWatchRequired');
    case 'CONVERSATION_TEMPLATE_REQUIRED':
      return translate('conversations.templateRequired');
    case 'CONVERSATION_MODEL_REQUIRED':
      return translate('conversations.modelUnavailable');
    case 'CONVERSATION_QUOTA_EXCEEDED':
    case 'CONVERSATION_UPLOAD_QUOTA_EXCEEDED':
      return translate('conversations.quotaExceeded');
    case 'CONVERSATION_UPLOAD_TOO_LARGE':
      return translate('conversations.attachmentTooLarge');
    case 'CONVERSATION_UPLOAD_INVALID_NAME':
      return translate('conversations.attachmentInvalidName');
    case 'CONVERSATION_UPLOAD_CONFLICT':
      return translate('conversations.attachmentConflict');
    case 'CONVERSATION_HOSTING_STORAGE_FULL':
      return translate('conversations.storageFull');
    case 'CONVERSATION_RUN_ACTIVE':
      return translate('conversations.runActive');
    case 'CONVERSATION_REPLACE_UNSUPPORTED':
      return translate('conversations.replaceCurrentUnsupported');
    case 'CONVERSATION_UPGRADE_FAILED':
      return translate('conversations.upgradeFailed');
    default:
      return error instanceof Error ? error.message : translate('conversations.operationFailed');
  }
}

onBeforeUnmount(() => {
  referencePicker.close();
  unregisterModelShortcut?.();
  unregisterComposerActions?.();
  disposed = true;
  if (props.draft && props.entry) return;
  for (const attachment of attachments.value) {
    attachment.controller.abort();
    if (attachment.previewUrl !== null) URL.revokeObjectURL(attachment.previewUrl);
  }
});
const timelineBindings = computed(() => props.timeline && { ...props.timeline, quoteTarget });
const composerBindings = computed<WindowComposer | undefined>(() => {
  if (!props.draft && !snapshot.value) return;
  return {
    input: input.value,
    onInput: (cursor, source) => {
      sentHistory?.reset();
      if (source === 'paste') dismissPickers();
      else updateReference(cursor);
    },
    onCursor: updateReference,
    onDismissPickers: dismissPickers,
    onKeydown: (event, replace) => {
      if (event.defaultPrevented) return;
      if (goalPicker.value) {
        if (event.key === 'Escape') {
          event.preventDefault();
          runner.dismissPicker();
          return;
        }
        runner.onKeydown(event);
        if (event.key === 'Enter' && !props.mobileViewport && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          selectGoal();
          return;
        }
      }
      if (referencePicker.open.value) {
        if (event.key === 'Escape') {
          event.preventDefault();
          referencePicker.close();
          return;
        }
        if (event.key === 'Enter' && !props.mobileViewport && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          const entry = referencePicker.candidates.value[referencePicker.activeIndex.value];
          if (entry) selectReference(entry);
          return;
        }
        if (referencePicker.navigate(event)) return;
      }
      const direction = composerHistoryDirection(event);
      const chat = snapshot.value?.conversation;
      // Local recall follows editor writability, not remote Watch admission.
      if (!direction || !chat) return;
      if (
        sentHistory?.recall({ nodeId: chat.nodeId, conversationId: chat.id }, direction, replace)
      ) {
        event.preventDefault();
        referencePicker.close();
      }
    },
    'onUpdate:input': (value) => (input.value = value),
    placeholder: messagePlaceholder.value,
    working: working.value && !props.history?.initialLoadFailed,
    workingLabel: workingLabel.value,
    workingBusy:
      !actionsBlocked.value &&
      conversationActivityBusy(activeRun.value, props.workspace.turns.value),
    elapsedLabel: elapsedLabel.value,
    readonly: inputReadonly.value,
    dropTarget: draggingAttachments.value,
    mobileViewport: props.mobileViewport,
    commandStates: runner.activeCommandStates.value,
    onCloseCommand: () => void changeGoal('clear'),
    loading: configurationUpdating.value || props.workspace.templateChanging.value,
    submitting: submitting.value,
    skillTokens: [],
    fileReferences: references.value,
    secretContext: attachmentTarget(),
    secretClient:
      snapshot.value || props.entry
        ? props.workspace.secretClient(
            snapshot.value
              ? {
                  nodeId: snapshot.value.conversation.nodeId,
                  conversationId: snapshot.value.conversation.id
                }
              : { draftId: props.entry!.secretDraftId.value }
          )
        : undefined,
    'onUpdate:fileReferences': (next) => {
      references.value = next;
    },
    onRemoveReference: (key) =>
      (references.value = references.value.filter(
        (reference) => composerReferenceKey(reference) !== key
      )),
    onSubmit: send,
    ...attachmentBindings.value
  };
});
</script>

<template>
  <ConversationWindow
    ref="conversationWindow"
    hosted
    :draft="draft"
    :disconnected="connected === false"
    :node-offline="nodeOffline"
    :pending="pending"
    :history="history"
    :timeline="timelineBindings"
    :composer="composerBindings"
  >
    <template #picker>
      <ComposerCommandPicker
        v-if="goalPicker"
        open
        :commands="runner.visibleCommands.value"
        :skills="[]"
        :quick-prompts="[]"
        :quick-prompts-loading="false"
        :quick-prompts-failed="false"
        picker-kind="runner"
        :skills-enabled="false"
        :skills-loading="false"
        :skills-failed="false"
        :active-index="0"
        :loading="false"
        :failed="false"
        @select="selectGoal"
      />
      <ComposerReferencePicker
        :open="referencePicker.open.value"
        :candidates="referencePicker.candidates.value"
        :active-index="referencePicker.activeIndex.value"
        :loading="referencePicker.loading.value"
        :query="referencePicker.match.value?.query ?? ''"
        :file-ready="!!snapshot"
        :unavailable-hint="translate('conversations.fileReferenceAfterCreation')"
        :file-error="referencePicker.fileError.value"
        :capacity-exceeded="referencePicker.capacityExceeded.value"
        :file-more="referencePicker.fileMore.value"
        @activate="referencePicker.activeIndex.value = $event"
        @select="selectReference"
      />
    </template>
    <template #queue>
      <ComposerQueue
        :image-resource-url="timeline?.imageResourceUrl"
        :open-attachment="
          timeline?.onOpenFile
            ? (file) => timeline?.onOpenFile?.(file.path, undefined, undefined, false, file)
            : undefined
        "
        v-if="queue && (queue.items.length || queue.goal?.goal)"
        :key="selectedSubmissionContext ?? ''"
        :items="queue.items"
        :paused="queue.paused"
        :loading="composerReadonly"
        :goal="queue.goal"
        @save-goal="changeGoal('start', $event)"
        @clear-goal="changeGoal('clear')"
        :editing-queue-item-id="editingQueueItemId"
        :editing-content="editingContent"
        @drag-start="draggingQueueItemId = $event"
        @reorder="reorderQueue"
        @edit="editor.startEditing"
        @cancel-edit="editor.finishEditing"
        @update-content="editingContent = $event"
        @save="saveQueue"
        @execute="executeQueue"
        @delete-item="mutateQueue({ action: 'delete', queueItemId: $event })"
      />
    </template>
    <template #attachments>
      <ComposerAttachmentList
        class="conversation-attachments"
        :error-detail="attachmentError"
        :attachments="attachments"
        :remove-disabled="readonly || (draft && submitting)"
        :remove-label="(name) => translate('conversations.removeAttachment', { name })"
        @preview="previewId = $event.id"
        @remove-attachment="removeAttachment"
        v-slot="{ attachment }"
      >
        <small
          v-if="attachment.status === 'PENDING'"
          class="attachment-progress"
          role="status"
          aria-live="polite"
        >
          {{ translate('conversations.uploadAfterCreate') }}
        </small>
        <small
          v-else-if="attachment.status === 'UPLOADING'"
          class="attachment-progress"
          role="status"
          aria-live="polite"
        >
          {{
            translate('conversations.uploadProgress', {
              value: Math.round(
                (attachment.receivedBytes / Math.max(1, attachment.file.size)) * 100
              )
            })
          }}
        </small>
        <small v-else-if="attachment.status === 'COMPLETED'" role="status" aria-live="polite">
          {{ translate('conversations.uploaded') }}
        </small>
        <button
          v-if="attachment.status === 'FAILED'"
          v-tooltip="translate('conversations.retryAttachment')"
          class="composer-attachment-retry mar-icon-action"
          type="button"
          :disabled="composerReadonly"
          :aria-label="
            translate('conversations.retryAttachmentNamed', {
              name: attachment.name
            })
          "
          @click="retryAttachment(attachment.id)"
        >
          <MarIcon name="refresh" aria-hidden="true" />
        </button>
      </ComposerAttachmentList>
    </template>

    <template #toolbar>
      <div
        class="conversation-composer-toolbar mar-composer-toolbar"
        :class="{ 'is-mobile': mobileViewport }"
      >
        <input
          :key="filePicker.key"
          ref="fileInput"
          class="conversation-file-input"
          type="file"
          multiple
          :disabled="filePicker.disabled"
          @click="filePicker.open"
          @cancel="filePicker.cancel"
          @change="filePicker.change"
        />
        <ComposerAttachmentMenu
          :key="`menu-${filePicker.key}`"
          class="conversation-attachment-menu"
          button-class="conversation-icon-button"
          :input="fileInput"
          :disabled="composerReadonly"
          :label="translate('conversations.addAttachment')"
        />
        <ComposerModelEffortSelect
          v-if="snapshot || (draft && draftTemplateId)"
          ref="modelSelect"
          model-shortcut
          class="conversation-model-slot"
          :model-effort-label="modelEffortLabel"
          :configuration-disabled="modelSelectionDisabled"
          :models="modelChoices"
          :efforts="efforts"
          :selected-model="selectedModelId"
          :selected-effort="selectedEffort"
          :effort-label="effortPresentation"
          :loading="draft && draftModelsLoading"
          @update-model-effort="updateModelEffort"
        />
        <MarDropdown
          v-if="!draft || !snapshot"
          class="conversation-template-menu conversation-model-menu"
          :disabled="templateSelectionDisabled"
          trigger="click"
          @command="selectTemplate(String($event))"
          @visible-change="handleTemplateMenuVisibility"
        >
          <button
            v-tooltip="{ content: menuTemplateLabel, disabled: templateMenuOpen }"
            class="conversation-template-trigger mar-composer-dropdown-trigger"
            type="button"
            :disabled="templateSelectionDisabled"
            :aria-label="translate('conversations.chooseTemplate')"
            :aria-description="menuTemplateLabel"
            :aria-busy="draft && draftTemplatesLoading ? true : undefined"
          >
            <MarIcon
              :name="
                draft && menuTemplatesLoading && !templateMenuOpen
                  ? 'loading-action'
                  : 'environment-link'
              "
              aria-hidden="true"
            />
            <span>{{ menuTemplateLabel }}</span>
            <MarIcon name="chevron-down" aria-hidden="true" />
          </button>
          <template #dropdown>
            <MarDropdownMenu>
              <MarDropdownItem v-if="menuTemplatesLoading" disabled>
                <MarIcon v-if="draft" name="loading-action" aria-hidden="true" />
                {{ translate('common.loading') }}
              </MarDropdownItem>
              <MarDropdownItem v-else-if="menuTemplatesFailed" disabled>
                {{ translate('conversations.templateOptionsFailed') }}
              </MarDropdownItem>
              <MarDropdownItem
                v-for="template in menuTemplatesLoading || menuTemplatesFailed ? [] : menuTemplates"
                :key="template.id"
                :command="template.id"
                :disabled="!template.available || (!draft && template.id === menuTemplateId)"
                :class="{ 'is-selected': template.id === menuTemplateId }"
              >
                {{ template.name }}
              </MarDropdownItem>
              <MarDropdownItem
                v-if="!menuTemplatesLoading && !menuTemplatesFailed && menuTemplates.length === 0"
                disabled
              >
                {{
                  translate(
                    draft ? 'conversations.noTemplates' : 'conversations.noSameNodeTemplates'
                  )
                }}
              </MarDropdownItem>
            </MarDropdownMenu>
          </template>
        </MarDropdown>
        <span
          v-tooltip="loadedTemplateLabel"
          v-else-if="templateName"
          class="conversation-template-name"
          :aria-label="loadedTemplateLabel"
        >
          <MarIcon name="environment-link" aria-hidden="true" />
          <span>{{ templateName }}</span>
        </span>
        <MarButton
          v-if="draft && draftModelsFailed && draftTemplateId"
          link
          @click="reloadModels?.(true)"
        >
          {{ translate('conversations.modelOptionsRetry') }}
        </MarButton>
        <span v-if="modelUnavailable" class="conversation-model-unavailable" aria-live="polite">
          {{ translate('conversations.modelUnavailable') }}
        </span>
        <div class="conversation-composer-actions">
          <ComposerKeyboardHint
            :mobile-viewport="mobileViewport"
            :disabled="composerReadonly"
            :steer="canReplaceCurrent"
          />
          <button
            v-tooltip="
              stopStatus === 'CANCELLING'
                ? translate('generated.composerToolbar.stopping')
                : translate('conversations.stop')
            "
            v-if="stopStatus !== 'IDLE'"
            class="conversation-stop-button mar-composer-action mar-composer-stop-action"
            type="button"
            :disabled="!canStopCurrent"
            :aria-label="translate('conversations.stop')"
            @click="stop"
          >
            <MarIcon name="stop" aria-hidden="true" />
          </button>
          <ComposerSendButton
            v-tooltip="
              shortcutTooltip(
                sendLabel,
                !mobileViewport && !sendDisabled ? [composerSendKeys[0]] : []
              )
            "
            v-if="stopStatus === 'IDLE' || (stopStatus === 'RUNNING' && inputHasContent)"
            class="conversation-send-button mar-composer-action"
            :disabled="sendDisabled"
            :mobile-viewport="mobileViewport"
            :can-steer="canReplaceCurrent"
            :context-key="`${selectedSubmissionContext ?? draftTemplateId}:${activeRun?.id ?? ''}`"
            :submitting="submitting"
            :label="sendLabel"
            @send="send('SEND')"
            @steer="send('REPLACE_CURRENT')"
          />
        </div>
      </div>
    </template>
  </ConversationWindow>
  <ImagePreviewDialogs
    v-if="previewAttachment"
    :attachment="previewAttachment"
    :attachment-open="true"
    :conversation="undefined"
    :conversation-open="false"
    @update:attachment-open="previewId = undefined"
  />
</template>

<style scoped>
.conversation-file-input {
  display: none;
}

.conversation-composer-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: inherit;
  margin-inline-start: auto;
}

.conversation-attachment-menu :deep(.conversation-icon-button:disabled) {
  cursor: not-allowed;
  opacity: 0.45;
}

.conversation-model-slot {
  min-width: 0;
  max-width: 60%;
}

.conversation-model-menu {
  min-width: 0;
  max-width: 100%;
}

.conversation-template-trigger,
.conversation-template-name {
  display: inline-flex;
  min-height: var(--mar-compact-control-size);
  min-width: 0;
  max-width: 100%;
  align-items: center;
  gap: var(--composer-dropdown-trigger-gap);
  box-sizing: border-box;
  font-size: var(--mar-font-size-control);
  line-height: 1;
}

.conversation-template-trigger {
  border: 0;
  padding-block: 0;
  cursor: pointer;
}

.conversation-template-trigger > span,
.conversation-template-name > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-template-trigger:enabled > .mar-icon[data-mar-icon='environment-link'],
.conversation-template-name > .mar-icon {
  color: var(--mar-text-secondary);
}

.conversation-template-trigger > .mar-icon[data-mar-icon='environment-link'],
.conversation-template-name > .mar-icon[data-mar-icon='environment-link'] {
  width: 14px;
  height: 14px;
}

.conversation-template-menu,
.conversation-template-name {
  max-width: min(22rem, 42%);
}

.conversation-template-name {
  overflow: hidden;
  padding-inline: var(--composer-dropdown-trigger-padding);
  white-space: nowrap;
  background: transparent;
  color: var(--mar-text-primary);
}

.conversation-model-unavailable {
  min-width: 0;
  color: var(--mar-color-warning-text);
  font-size: var(--mar-font-size-meta);
  line-height: 1.35;
  overflow-wrap: anywhere;
}

@media (max-width: 767px) {
  .conversation-composer-toolbar {
    display: grid;
    grid-template-rows: minmax(var(--composer-toolbar-row-height), auto);
    grid-template-columns: auto minmax(0, max-content) fit-content(40%) 1fr;
  }

  .conversation-attachment-menu {
    grid-column: 1;
    grid-row: 1;
  }

  .conversation-model-unavailable {
    grid-column: 1 / -1;
    grid-row: 2;
  }

  .conversation-model-slot {
    max-width: 100%;
    grid-column: 2;
    grid-row: 1;
  }

  .conversation-model-menu {
    width: 100%;
  }

  .conversation-template-name,
  .conversation-template-menu {
    width: 100%;
    max-width: 100%;
    grid-column: 3;
    grid-row: 1;
  }

  .conversation-composer-actions {
    grid-column: 4;
    grid-row: 1;
  }
}
</style>
