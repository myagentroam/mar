<script setup lang="ts">
import { DEFAULT_CONVERSATION_MEMORY_BYTES } from '@myagentroam/protocol';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarTag, type TagProps } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import { createUuid } from '../../util/uuid.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { createManagementOrderState } from '../../service/management-order-state.js';
import { watchManagementPageFailure } from '../../service/management-page-feedback.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { MarMessageBox } from '../../service/message-box-service.js';
import type {
  ConversationTemplateDraft,
  ConversationTemplatePublishJob
} from '@myagentroam/protocol';
import type { NodeSummary, Workspace } from '../../model/workbench.js';
import {
  conversationTemplateBytesToMiB,
  conversationTemplateErrorMessageKey,
  conversationTemplateModelReferences,
  conversationTemplateModelSelectionIsAvailable,
  conversationTemplateMiBToBytes,
  createConversationTemplateService,
  sameConversationTemplateRequestContext,
  type AdminConversationTemplateSummary,
  type ConversationTemplateDetail,
  type ConversationTemplateConnectorOption,
  type ConversationTemplateModelOption,
  type ConversationTemplateRequestContext
} from '../../service/conversation-template-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorCode } from '../../util/api-error.js';
import { errorMessage, fileSizeLabel } from '../../util/workbench-presentation.js';
import { createManagementPageService } from '../../service/management-page-service.js';
import ManagementPagination from '@myagentroam/web-core/ManagementPagination.vue';

interface DraftForm {
  nodeId: string;
  workspaceId: string;
  name: string;
  description: string;
  allowedModels: string[];
  defaultModelId: string;
  connectorIds: string[];
  networkMode: 'NONE' | 'UNRESTRICTED';
  maxMemoryMiB: number;
  maxStorageMiB: number;
  maxUploadMiB: number;
  draftRevision?: number;
}

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly nodes: readonly NodeSummary[];
  readonly eligibleNode?: (node: NodeSummary) => boolean;
}>();

const service = createConversationTemplateService(props.request);
const sortBy = ref<string>();
const sortOrder = ref<string>();
const pagination = createManagementPageService<AdminConversationTemplateSummary>({
  clearOnLoadFailure: true,
  read: (page) => service.listAdminPage(page, sortBy.value, sortOrder.value),
  key: (template) => template.id,
  context: () => JSON.stringify([sortBy.value, sortOrder.value])
});
watchManagementPageFailure(pagination);
const tableLoading = computed(() => pagination.loading.value && !pagination.loadingMore.value);
const templates = pagination.items;
const models = ref<readonly ConversationTemplateModelOption[]>([]);
const workspaces = ref<readonly Workspace[]>([]);
const connectorOptions = ref<readonly ConversationTemplateConnectorOption[]>([]);
const detailWorkspaces = ref<readonly Workspace[]>([]);
const operationLoading = ref(false);
const loading = computed(() => operationLoading.value || pagination.loading.value);
const modelLoading = ref(false);
const modelLoadFailed = ref(false);
const connectorLoading = ref(false);
const draftAction = ref<'save' | 'test'>();
const draftBusy = computed(() => draftAction.value !== undefined);
const mutations = reactive(new Map<string, string>());
const orderRows = ref<AdminConversationTemplateSummary[]>([]);
const readingOrder = ref(false);
const savingOrder = ref(false);
const {
  sorting,
  draggedId,
  startSorting,
  finishSorting,
  cancelSorting,
  dragStart,
  dragOver,
  moveBy
} = createManagementOrderState(orderRows, () => props.writable && !savingOrder.value);
let writeAccess = new AbortController();
watch(
  () => props.writable,
  (allowed) => {
    if (allowed) writeAccess = new AbortController();
    else {
      writeAccess.abort();
      finishSorting();
    }
  },
  { flush: 'sync' }
);
const publishing = reactive(new Map<string, 'preflight' | 'job'>());
const confirming = new Set<string>();
const editDialogOpen = ref(false);
const detailDialogOpen = ref(false);
const editingTemplateId = ref<string>();
const detail = ref<ConversationTemplateDetail>();
const formRef = ref<FormInstance>();
let disposed = false;
let loadingOperations = 0;
let workspaceRequestContext: ConversationTemplateRequestContext = { sequence: 0 };
let modelRequestContext: ConversationTemplateRequestContext = { sequence: 0 };
let connectorRequestContext: ConversationTemplateRequestContext = { sequence: 0 };
let editRequestContext: ConversationTemplateRequestContext = { sequence: 0 };
let detailRequestContext: ConversationTemplateRequestContext = { sequence: 0 };

const draft = reactive<DraftForm>(emptyDraft());

const eligibleNodes = computed(() =>
  props.nodes.filter(
    (node) =>
      node.connected &&
      !node.disabled &&
      (props.eligibleNode?.(node) ?? true) &&
      node.capabilities.conversationHosting?.state === 'AVAILABLE'
  )
);
const availableModels = computed(() => models.value);
const displayedTemplates = templates;
const modelSelectionAvailable = computed(
  () =>
    !modelLoading.value &&
    conversationTemplateModelSelectionIsAvailable(
      draft.allowedModels,
      draft.defaultModelId,
      models.value
    )
);
const quotaRules: FormRules['maxStorageMiB'] = [
  {
    validator: (_rule, value, callback) =>
      typeof value === 'number' &&
      Number.isSafeInteger(conversationTemplateMiBToBytes(value)) &&
      value >= 1
        ? callback()
        : callback(new Error(translate('conversationTemplates.quotaRequired')))
  }
];
const rules = computed<FormRules>(() => ({
  nodeId: [{ required: true, message: translate('conversationTemplates.nodeRequired') }],
  workspaceId: [{ required: true, message: translate('conversationTemplates.workspaceRequired') }],
  name: [
    { required: true, whitespace: true, message: translate('conversationTemplates.nameRequired') }
  ],
  allowedModels: [
    {
      validator: (_rule, _value, callback) =>
        modelSelectionAvailable.value
          ? callback()
          : callback(new Error(translate('conversationTemplates.modelRequired')))
    }
  ],
  maxStorageMiB: quotaRules,
  maxMemoryMiB: quotaRules,
  maxUploadMiB: [
    {
      validator: (_rule, value, callback) =>
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 1 &&
        value <= draft.maxStorageMiB
          ? callback()
          : callback(new Error(translate('conversationTemplates.uploadQuotaInvalid')))
    }
  ]
}));

watch(
  () => [...draft.allowedModels],
  (modelIds) => {
    if (!modelIds.includes(draft.defaultModelId)) draft.defaultModelId = '';
  }
);

function nextRequestContext(
  current: ConversationTemplateRequestContext,
  resourceId?: string
): ConversationTemplateRequestContext {
  return {
    sequence: current.sequence + 1,
    ...(resourceId === undefined ? {} : { resourceId })
  };
}

function beginLoading(): void {
  loadingOperations += 1;
  operationLoading.value = true;
}

function endLoading(): void {
  loadingOperations = Math.max(0, loadingOperations - 1);
  operationLoading.value = loadingOperations > 0;
}

async function load(): Promise<void> {
  await pagination.load(true);
}
async function adjustOrder() {
  const { signal } = writeAccess;
  readingOrder.value = true;
  try {
    // Ordering is a directory operation, never a permutation of the visible page.
    const rows = await service.listAdmin();
    if (signal.aborted) return;
    orderRows.value = rows.filter((row) => row.status === 'ACTIVE');
    startSorting();
  } catch (error) {
    if (!signal.aborted)
      showMessage(templateError(error, 'conversationTemplates.loadFailed'), 'error', error);
  } finally {
    readingOrder.value = false;
  }
}
async function saveOrder() {
  const { signal } = writeAccess;
  savingOrder.value = true;
  try {
    await service.saveOrder(orderRows.value.map((row) => row.id));
    if (signal.aborted) return;
    finishSorting();
    sortBy.value = undefined;
    sortOrder.value = undefined;
    showMessage(translate('conversationTemplates.orderSaved'), 'success');
    await load();
  } catch (error) {
    if (!signal.aborted)
      showMessage(templateError(error, 'conversationTemplates.orderFailed'), 'error', error);
  } finally {
    savingOrder.value = false;
  }
}
function sortTemplates(input: { prop?: string; order?: string | null }): void {
  sortBy.value = input.order ? input.prop : undefined;
  sortOrder.value = input.order === 'descending' ? 'desc' : input.order ? 'asc' : undefined;
  void pagination.load(true);
}

async function loadModelOptions(nodeId: string): Promise<void> {
  const context = (modelRequestContext = nextRequestContext(modelRequestContext, nodeId));
  modelLoading.value = true;
  modelLoadFailed.value = false;
  try {
    const nextOptions = await service.listModelOptions(nodeId);
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      !sameConversationTemplateRequestContext(modelRequestContext, context)
    )
      return;
    models.value = nextOptions;
  } catch (error) {
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      !sameConversationTemplateRequestContext(modelRequestContext, context)
    )
      return;
    modelLoadFailed.value = true;
    showMessage(templateError(error, 'conversationTemplates.modelsLoadFailed'), 'error', error);
  } finally {
    if (sameConversationTemplateRequestContext(modelRequestContext, context))
      modelLoading.value = false;
  }
}

async function loadWorkspaces(nodeId: string): Promise<void> {
  const context = (workspaceRequestContext = nextRequestContext(workspaceRequestContext, nodeId));
  try {
    const nextWorkspaces = (
      await props.request<{ workspaces: readonly Workspace[] }>(
        `/api/workspaces?nodeId=${encodeURIComponent(nodeId)}`
      )
    ).workspaces;
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      !sameConversationTemplateRequestContext(workspaceRequestContext, context)
    )
      return;
    workspaces.value = nextWorkspaces;
  } catch (error) {
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      !sameConversationTemplateRequestContext(workspaceRequestContext, context)
    )
      return;
    workspaces.value = [];
    showMessage(templateError(error, 'conversationTemplates.workspacesLoadFailed'), 'error', error);
  }
}

async function loadConnectorOptions(nodeId: string, workspaceId: string): Promise<void> {
  const target = `${nodeId}:${workspaceId}`;
  const context = (connectorRequestContext = nextRequestContext(connectorRequestContext, target));
  connectorLoading.value = true;
  try {
    const nextOptions = await service.listConnectorOptions(nodeId, workspaceId);
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      draft.workspaceId !== workspaceId ||
      !sameConversationTemplateRequestContext(connectorRequestContext, context)
    )
      return;
    connectorOptions.value = nextOptions;
  } catch (error) {
    if (
      disposed ||
      draft.nodeId !== nodeId ||
      draft.workspaceId !== workspaceId ||
      !sameConversationTemplateRequestContext(connectorRequestContext, context)
    )
      return;
    connectorOptions.value = [];
    showMessage(templateError(error, 'conversationTemplates.connectorsLoadFailed'), 'error', error);
  } finally {
    if (sameConversationTemplateRequestContext(connectorRequestContext, context))
      connectorLoading.value = false;
  }
}

function changeNode(nodeId: string): void {
  workspaceRequestContext = nextRequestContext(workspaceRequestContext);
  modelRequestContext = nextRequestContext(modelRequestContext);
  connectorRequestContext = nextRequestContext(connectorRequestContext);
  draft.workspaceId = '';
  draft.allowedModels = [];
  draft.defaultModelId = '';
  modelLoadFailed.value = false;
  draft.connectorIds = [];
  workspaces.value = [];
  models.value = [];
  connectorOptions.value = [];
  modelLoading.value = false;
  connectorLoading.value = false;
  if (nodeId !== '') {
    void loadWorkspaces(nodeId);
    void loadModelOptions(nodeId);
  }
}

function changeWorkspace(workspaceId: string): void {
  connectorRequestContext = nextRequestContext(connectorRequestContext);
  draft.connectorIds = [];
  connectorOptions.value = [];
  connectorLoading.value = false;
  if (draft.nodeId !== '' && workspaceId !== '')
    void loadConnectorOptions(draft.nodeId, workspaceId);
}

function emptyDraft(): DraftForm {
  return {
    nodeId: '',
    workspaceId: '',
    name: '',
    description: '',
    allowedModels: [],
    defaultModelId: '',
    connectorIds: [],
    networkMode: 'NONE',
    maxMemoryMiB: conversationTemplateBytesToMiB(DEFAULT_CONVERSATION_MEMORY_BYTES),
    maxStorageMiB: 512,
    maxUploadMiB: 128
  };
}

function resetDraft(next: DraftForm): void {
  delete draft.draftRevision;
  Object.assign(draft, next);
}

function openCreate(): void {
  editRequestContext = nextRequestContext(editRequestContext);
  editingTemplateId.value = undefined;
  draftAction.value = undefined;
  const nodeId = eligibleNodes.value[0]?.id ?? '';
  resetDraft({ ...emptyDraft(), nodeId });
  workspaces.value = [];
  models.value = [];
  connectorOptions.value = [];
  editDialogOpen.value = true;
  if (nodeId !== '') {
    void loadWorkspaces(nodeId);
    void loadModelOptions(nodeId);
  }
}

async function openEdit(row: AdminConversationTemplateSummary): Promise<void> {
  if (!props.writable || mutations.has(row.id)) return;
  const { signal } = writeAccess;
  const context = (editRequestContext = nextRequestContext(editRequestContext, row.id));
  editingTemplateId.value = row.id;
  draftAction.value = undefined;
  beginLoading();
  try {
    const current = await service.detail(row.id);
    if (signal.aborted || !sameConversationTemplateRequestContext(editRequestContext, context))
      return;
    resetDraft(formFromDraft(current.draft));
    workspaces.value = [];
    models.value = [];
    connectorOptions.value = [];
    await Promise.all([
      loadWorkspaces(current.draft.nodeId),
      loadModelOptions(current.draft.nodeId),
      loadConnectorOptions(current.draft.nodeId, current.draft.workspaceId)
    ]);
    if (signal.aborted || !sameConversationTemplateRequestContext(editRequestContext, context))
      return;
    editDialogOpen.value = true;
  } catch (error) {
    if (signal.aborted || !sameConversationTemplateRequestContext(editRequestContext, context))
      return;
    showMessage(templateError(error, 'conversationTemplates.detailLoadFailed'), 'error', error);
  } finally {
    endLoading();
  }
}

async function openDetail(row: AdminConversationTemplateSummary): Promise<void> {
  const context = (detailRequestContext = nextRequestContext(detailRequestContext, row.id));
  beginLoading();
  try {
    const current = await service.detail(row.id);
    if (disposed || !sameConversationTemplateRequestContext(detailRequestContext, context)) return;
    let nextWorkspaces: readonly Workspace[] = [];
    try {
      nextWorkspaces = (
        await props.request<{ workspaces: readonly Workspace[] }>(
          `/api/workspaces?nodeId=${encodeURIComponent(current.draft.nodeId)}`
        )
      ).workspaces;
    } catch (error) {
      if (disposed || !sameConversationTemplateRequestContext(detailRequestContext, context))
        return;
      showMessage(
        templateError(error, 'conversationTemplates.workspacesLoadFailed'),
        'error',
        error
      );
    }
    if (disposed || !sameConversationTemplateRequestContext(detailRequestContext, context)) return;
    detail.value = current;
    detailWorkspaces.value = nextWorkspaces;
    detailDialogOpen.value = true;
  } catch (error) {
    if (disposed || !sameConversationTemplateRequestContext(detailRequestContext, context)) return;
    showMessage(templateError(error, 'conversationTemplates.detailLoadFailed'), 'error', error);
  } finally {
    endLoading();
  }
}

// A footer or successful save unmounts the dialog without emitting closed.
watch(
  editDialogOpen,
  (open) => {
    if (open) return;
    editRequestContext = nextRequestContext(editRequestContext);
    workspaceRequestContext = nextRequestContext(workspaceRequestContext);
    modelRequestContext = nextRequestContext(modelRequestContext);
    connectorRequestContext = nextRequestContext(connectorRequestContext);
    editingTemplateId.value = undefined;
    workspaces.value = [];
    models.value = [];
    connectorOptions.value = [];
    modelLoading.value = false;
    connectorLoading.value = false;
    draftAction.value = undefined;
    resetDraft(emptyDraft());
  },
  { flush: 'sync' }
);

watch(
  detailDialogOpen,
  (open) => {
    if (open) return;
    detailRequestContext = nextRequestContext(detailRequestContext);
    detail.value = undefined;
    detailWorkspaces.value = [];
  },
  { flush: 'sync' }
);

function formFromDraft(value: ConversationTemplateDraft): DraftForm {
  return {
    nodeId: value.nodeId,
    workspaceId: value.workspaceId,
    name: value.name,
    description: value.description,
    allowedModels: value.allowedModels.map((model) => model.modelId),
    defaultModelId: value.defaultModelId ?? '',
    connectorIds: [...value.connectorIds],
    networkMode: value.networkMode,
    maxMemoryMiB: conversationTemplateBytesToMiB(
      value.quotas.maxMemoryBytes ?? DEFAULT_CONVERSATION_MEMORY_BYTES
    ),
    maxStorageMiB: conversationTemplateBytesToMiB(value.quotas.maxStorageBytes),
    maxUploadMiB: conversationTemplateBytesToMiB(value.quotas.maxUploadBytes),
    draftRevision: value.revision
  };
}

function draftInput(): Record<string, unknown> {
  return {
    nodeId: draft.nodeId,
    workspaceId: draft.workspaceId,
    name: draft.name,
    description: draft.description,
    allowedModels: conversationTemplateModelReferences(draft.allowedModels, models.value),
    ...(draft.defaultModelId ? { defaultModelId: draft.defaultModelId } : {}),
    connectorIds: [...draft.connectorIds],
    networkMode: draft.networkMode,
    quotas: {
      maxMemoryBytes: conversationTemplateMiBToBytes(draft.maxMemoryMiB),
      maxStorageBytes: conversationTemplateMiBToBytes(draft.maxStorageMiB),
      maxUploadBytes: conversationTemplateMiBToBytes(draft.maxUploadMiB)
    },
    ...(draft.draftRevision === undefined ? {} : { draftRevision: draft.draftRevision })
  };
}

async function submitDraft(action: 'save' | 'test'): Promise<void> {
  const context = editRequestContext;
  const form = formRef.value;
  const { signal } = writeAccess;
  const current = () =>
    !signal.aborted &&
    props.writable &&
    editDialogOpen.value &&
    formRef.value === form &&
    sameConversationTemplateRequestContext(editRequestContext, context);
  if (!form || !current() || draftBusy.value || !modelSelectionAvailable.value) return;
  draftAction.value = action;
  try {
    if (!(await form.validate().catch(() => false)) || !current() || !modelSelectionAvailable.value)
      return;
    const input = draftInput();
    if (action === 'test') {
      if (context.resourceId === undefined) return;
      const inspection = await service.test(context.resourceId, input);
      if (!current()) return;
      showMessage(
        inspection.valid
          ? translate('conversationTemplates.testSucceeded')
          : translate('conversationTemplates.testFailed', {
              message: templateFailureMessage(inspection.code, inspection.message)
            }),
        inspection.valid ? 'success' : 'error'
      );
      return;
    }
    if (context.resourceId === undefined) await service.create(input);
    else await service.update(context.resourceId, input);
    if (disposed || !sameConversationTemplateRequestContext(editRequestContext, context)) return;
    editDialogOpen.value = false;
    showMessage(translate('conversationTemplates.saved'), 'success');
    await load();
  } catch (error) {
    if (!current()) return;
    const fallback =
      action === 'test'
        ? 'conversationTemplates.testFailedFallback'
        : 'conversationTemplates.saveFailed';
    showMessage(templateError(error, fallback), 'error', error);
  } finally {
    if (sameConversationTemplateRequestContext(editRequestContext, context))
      draftAction.value = undefined;
  }
}

async function publish(row: AdminConversationTemplateSummary): Promise<void> {
  if (
    !props.writable ||
    disposed ||
    mutations.has(row.id) ||
    confirming.has(row.id) ||
    publishing.has(row.id)
  )
    return;
  const { signal } = writeAccess;
  // The job pins a revision. Guard repeated publication from preflight onward, not draft editing.
  publishing.set(row.id, 'preflight');
  try {
    const draftDetail = await service.detail(row.id);
    const options = draftDetail.draft.allowedModels.length
      ? await service.listModelOptions(row.nodeId)
      : [];
    if (signal.aborted) return;
    if (draftDetail.draft.revision !== row.draftRevision) {
      showMessage(translate('conversationTemplates.errorRevisionConflict'), 'error');
      return;
    }
    if (
      !conversationTemplateModelSelectionIsAvailable(
        draftDetail.draft.allowedModels.map((model) => model.modelId),
        draftDetail.draft.defaultModelId,
        options
      )
    ) {
      showMessage(translate('conversationTemplates.errorModelInvalid'), 'error');
      return;
    }
    await MarMessageBox.confirm(
      translate('conversationTemplates.publishConfirmation', { name: row.name }),
      translate('conversationTemplates.publishTitle'),
      { ...confirmationOptions('conversationTemplates.publish'), signal }
    );
    if (signal.aborted) return;
    publishing.set(row.id, 'job');
    let job = await service.publish(row.id, row.draftRevision, createUuid());
    job = await awaitPublish(row.id, job);
    if (disposed) return;
    if (job.status === 'SUCCEEDED')
      showMessage(translate('conversationTemplates.publishSucceeded'), 'success');
    else if (job.status === 'FAILED')
      showMessage(
        templateFailureMessage(
          job.errorCode,
          translate('conversationTemplates.publishFailed', {
            code: job.errorCode ?? 'CONVERSATION_TEMPLATE_PUBLISH_FAILED'
          })
        ),
        'error'
      );
    else showMessage(translate('conversationTemplates.publishStillRunning'), 'info');
    await load();
    await refreshPublishedDetail(row.id);
  } catch (error) {
    if (!disposed && error !== 'cancel' && error !== 'close')
      showMessage(
        templateError(error, 'conversationTemplates.publishFailedFallback'),
        'error',
        error
      );
  } finally {
    publishing.delete(row.id);
  }
}

// A history read is independent of the completed job and belongs to the open detail only.
async function refreshPublishedDetail(id: string): Promise<void> {
  if (disposed || detail.value?.template.id !== id) return;
  const context = detailRequestContext;
  const current = () =>
    !disposed && sameConversationTemplateRequestContext(detailRequestContext, context);
  try {
    const next = await service.detail(id);
    if (current()) detail.value = next;
  } catch (error) {
    if (current())
      showMessage(templateError(error, 'conversationTemplates.detailLoadFailed'), 'error', error);
  }
}

async function awaitPublish(
  templateId: string,
  initial: ConversationTemplatePublishJob
): Promise<ConversationTemplatePublishJob> {
  let job = initial;
  for (let attempt = 0; attempt < 120 && !disposed; attempt += 1) {
    if (job.status === 'SUCCEEDED' || job.status === 'FAILED') return job;
    await delay(1000);
    if (disposed) return job;
    job = await service.publishStatus(templateId, job.id);
  }
  return job;
}

async function disable(row: AdminConversationTemplateSummary): Promise<void> {
  await confirmedMutation(
    row,
    'conversationTemplates.disable',
    'conversationTemplates.disableConfirmation',
    (deadline) => service.disable(row.id, deadline),
    'conversationTemplates.disabled',
    'conversationTemplates.disableFailed'
  );
}

async function archiveTemplate(row: AdminConversationTemplateSummary): Promise<void> {
  await confirmedMutation(
    row,
    'conversationTemplates.archive',
    'conversationTemplates.archiveConfirmation',
    (deadline) => service.archive(row.id, deadline),
    'conversationTemplates.archived',
    'conversationTemplates.archiveFailed'
  );
}

async function remove(row: AdminConversationTemplateSummary): Promise<void> {
  await confirmedMutation(
    row,
    'conversationTemplates.remove',
    'conversationTemplates.removeConfirmation',
    (deadline) => service.remove(row.id, deadline),
    'conversationTemplates.removed',
    'conversationTemplates.removeFailed',
    'danger'
  );
}

async function confirmedMutation(
  row: AdminConversationTemplateSummary,
  actionKey: string,
  confirmationKey: string,
  action: (deadline: AbortSignal) => Promise<void>,
  successKey: string,
  fallbackKey: string,
  type?: 'danger'
): Promise<void> {
  if (
    disposed ||
    !props.writable ||
    mutations.has(row.id) ||
    confirming.has(row.id) ||
    publishing.has(row.id)
  )
    return;
  const { signal } = writeAccess;
  // Reserve the action without disabling the modal's keyboard return target.
  confirming.add(row.id);
  try {
    await MarMessageBox.confirm(
      translate(confirmationKey, { name: row.name }),
      translate(`${actionKey}Title`),
      {
        ...confirmationOptions(actionKey, type),
        signal,
        submit: async (deadline) => {
          signal.throwIfAborted();
          mutations.set(row.id, actionKey);
          try {
            await action(deadline);
          } catch (error) {
            mutations.delete(row.id);
            throw error;
          }
        },
        submitError: (cause) => templateError(cause, fallbackKey)
      }
    );
    if (signal.aborted) return;
  } catch (error) {
    if (!signal.aborted && error !== 'cancel' && error !== 'close')
      showMessage(templateError(error, fallbackKey), 'error', error);
    return;
  } finally {
    confirming.delete(row.id);
    if (signal.aborted) mutations.delete(row.id);
  }
  showMessage(translate(successKey), 'success');
  try {
    await load();
  } finally {
    mutations.delete(row.id);
  }
}

function templateFailureMessage(code: string | null | undefined, fallback: string): string {
  const key = conversationTemplateErrorMessageKey(code ?? '');
  return key === undefined ? fallback : translate(key);
}

function templateError(error: unknown, fallbackKey: string): string {
  const key = conversationTemplateErrorMessageKey(errorCode(error) ?? '');
  if (key !== undefined) return translate(key);
  return error instanceof Error ? errorMessage(error) : translate(fallbackKey);
}

function confirmationOptions(actionKey: string, type?: 'danger') {
  return {
    ...(type && { type }),
    confirmButtonText: translate(actionKey),
    cancelButtonText: translate('conversationTemplates.cancel')
  };
}

function templateStatusLabel(row: AdminConversationTemplateSummary): string {
  if (row.status === 'ARCHIVED') return translate('conversationTemplates.statusArchived');
  if (row.status === 'DELETED') return translate('conversationTemplates.statusDeleted');
  return row.available
    ? translate('conversationTemplates.statusPublished')
    : translate('conversationTemplates.statusDraft');
}

function templateStatusType(row: AdminConversationTemplateSummary): TagProps['type'] {
  if (row.status === 'ARCHIVED' || row.status === 'DELETED') return 'info';
  return row.available ? 'success' : 'warning';
}

function nodeLabel(nodeId: string): string {
  const node = props.nodes.find((candidate) => candidate.id === nodeId);
  return node?.displayName || node?.registeredAddress || nodeId;
}

function workspaceLabel(workspaceId: string): string {
  const workspace = detailWorkspaces.value.find((candidate) => candidate.id === workspaceId);
  return workspace?.displayName || workspace?.path || workspaceId;
}

function formatDate(value: number): string {
  return managementDateTime(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

onBeforeUnmount(() => {
  disposed = true;
  writeAccess.abort();
  pagination.dispose();
});

onMounted(() => {
  pagination.start();
  void load();
});
</script>

<template>
  <section class="mar-management-page conversation-template-management">
    <template v-if="sorting">
      <div class="mar-table-actions">
        <MarButton
          icon="check"
          type="primary"
          :loading="savingOrder"
          :disabled="orderRows.length < 2"
          @click="saveOrder"
          >{{ translate('conversationTemplates.saveOrder') }}</MarButton
        >
        <MarButton icon="close" :disabled="savingOrder" @click="cancelSorting">{{
          translate('conversationTemplates.cancel')
        }}</MarButton>
      </div>
      <p>{{ translate('conversationTemplates.orderHint') }}</p>
      <MarTable :data="orderRows" row-key="id">
        <MarTableColumn :label="translate('conversationTemplates.order')" width="80">
          <template #default="{ row, $index }">
            <div
              class="order-handle"
              :draggable="!savingOrder"
              @dragstart="dragStart(row.id, $event)"
              @dragenter.prevent="dragOver(row.id)"
              @dragover.prevent
              @dragend="draggedId = undefined"
            >
              <MarIcon name="queue" /> {{ $index + 1 }}
            </div>
          </template>
        </MarTableColumn>
        <MarTableColumn
          prop="name"
          :label="translate('conversationTemplates.name')"
          min-width="110"
        />
        <MarTableColumn :label="translate('conversationTemplates.actions')" width="208">
          <template #default="{ row, $index }">
            <div class="mar-row-actions">
              <MarButton
                icon="chevron-up"
                link
                :disabled="savingOrder || $index === 0"
                :aria-label="translate('conversationTemplates.moveUp', { name: row.name })"
                @click="moveBy(row.id, -1)"
                >{{ translate('conversationTemplates.up') }}</MarButton
              >
              <MarButton
                icon="chevron-down"
                link
                :disabled="savingOrder || $index === orderRows.length - 1"
                :aria-label="translate('conversationTemplates.moveDown', { name: row.name })"
                @click="moveBy(row.id, 1)"
                >{{ translate('conversationTemplates.down') }}</MarButton
              >
            </div>
          </template>
        </MarTableColumn>
      </MarTable>
    </template>
    <div v-show="!sorting" class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="tableLoading" @click="load()">{{
        translate('conversationTemplates.refresh')
      }}</MarButton>
      <MarButton
        icon="queue"
        v-if="writable"
        :loading="readingOrder"
        :disabled="
          operationLoading ||
          savingOrder ||
          mutations.size > 0 ||
          publishing.size > 0 ||
          pagination.total.value < 2
        "
        @click="adjustOrder"
        >{{ translate('conversationTemplates.adjustOrder') }}</MarButton
      >
      <MarButton
        v-if="writable"
        type="primary"
        :icon="marIcon('plus')"
        :disabled="eligibleNodes.length === 0"
        @click="openCreate"
        >{{ translate('conversationTemplates.add') }}</MarButton
      >
    </div>
    <MarAlert
      v-if="!sorting && eligibleNodes.length === 0"
      type="warning"
      :closable="false"
      show-icon
      :title="translate('conversationTemplates.noEligibleNode')"
      ><template #icon><MarIcon name="warning" /></template
    ></MarAlert>
    <MarTable
      v-if="!sorting"
      :aria-busy="tableLoading"
      class="clickable-rows"
      :data="displayedTemplates"
      row-key="id"
      @row-click="openDetail"
      @sort-change="sortTemplates"
    >
      <template v-if="tableLoading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="name"
        sortable="custom"
        :label="translate('conversationTemplates.name')"
        min-width="180"
      />
      <MarTableColumn :label="translate('conversationTemplates.source')" min-width="180">
        <template #default="{ row }">{{ nodeLabel(row.nodeId) }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('conversationTemplates.version')" width="110">
        <template #default="{ row }">{{
          row.publishedVersion ?? translate('conversationTemplates.none')
        }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('conversationTemplates.status')" width="130">
        <template #default="{ row }">
          <MarTag :type="templateStatusType(row)" effect="plain">{{
            templateStatusLabel(row)
          }}</MarTag>
        </template>
      </MarTableColumn>
      <MarTableColumn
        prop="updatedAt"
        sortable="custom"
        :label="translate('conversationTemplates.updatedAt')"
        width="190"
      >
        <template #default="{ row }">{{ formatDate(row.updatedAt) }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('conversationTemplates.actions')" width="490">
        <template #default="{ row }">
          <div class="mar-row-actions" @click.stop>
            <MarButton
              v-if="writable && row.status !== 'DELETED'"
              link
              :icon="marIcon('edit')"
              :disabled="mutations.has(row.id)"
              @click="openEdit(row)"
              >{{ translate('conversationTemplates.edit') }}</MarButton
            >
            <slot name="row-actions" :row="row" :disabled="mutations.has(row.id)" />
            <MarButton
              v-if="writable && row.status === 'ACTIVE'"
              link
              v-bind="publishing.get(row.id) === 'preflight' ? {} : { icon: marIcon('upload') }"
              :loading="publishing.get(row.id) === 'job'"
              :aria-busy="publishing.has(row.id) || undefined"
              :aria-disabled="publishing.has(row.id) || undefined"
              :disabled="mutations.has(row.id)"
              @click="publish(row)"
            >
              <MarIcon v-if="publishing.get(row.id) === 'preflight'" name="loading-action" />
              {{ translate('conversationTemplates.publish') }}
            </MarButton>
            <MarButton
              v-if="writable && row.available"
              link
              :icon="marIcon('success')"
              :loading="mutations.get(row.id) === 'conversationTemplates.disable'"
              :disabled="mutations.has(row.id) || publishing.has(row.id)"
              @click="disable(row)"
              >{{ translate('conversationTemplates.disable') }}</MarButton
            >
            <MarButton
              v-if="writable && row.status === 'ACTIVE'"
              link
              :icon="marIcon('skill-source')"
              :loading="mutations.get(row.id) === 'conversationTemplates.archive'"
              :disabled="mutations.has(row.id) || publishing.has(row.id)"
              @click="archiveTemplate(row)"
              >{{ translate('conversationTemplates.archive') }}</MarButton
            >
            <MarButton
              v-if="writable && row.status !== 'DELETED'"
              link
              type="danger"
              :icon="marIcon('delete')"
              :loading="mutations.get(row.id) === 'conversationTemplates.remove'"
              :disabled="mutations.has(row.id) || publishing.has(row.id)"
              @click="remove(row)"
              >{{ translate('conversationTemplates.remove') }}</MarButton
            >
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
    <ManagementPagination
      v-if="!sorting"
      :total="pagination.total.value"
      :has-more="pagination.hasMore.value"
      :page="pagination.page.value"
      :mobile="pagination.mobileViewport.value"
      :mobile-visible-count="pagination.mobileVisibleCount.value"
      :loading="loading"
      :loading-more="pagination.loadingMore.value"
      @page="pagination.setPage"
      :failed="pagination.failure.value !== undefined"
      :incremental-failed="pagination.failure.value?.incremental === true"
      :error="pagination.failure.value?.error"
      :context-key="pagination.contextKey.value"
      @retry="pagination.retry"
      @load-more="pagination.loadMore"
    />

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="editDialogOpen"
      v-model="editDialogOpen"
      :doing="draftBusy"
      :title="
        editingTemplateId === undefined
          ? translate('conversationTemplates.add')
          : translate('conversationTemplates.edit')
      "
      width="min(880px, calc(100vw - 32px))"
      destroy-on-close
    >
      <MarForm
        ref="formRef"
        :disabled="!writable || draftBusy"
        scroll-to-error
        :model="draft"
        :rules="rules"
        label-position="top"
      >
        <div class="form-grid mar-ui-form-grid">
          <MarFormItem :label="translate('conversationTemplates.node')" prop="nodeId">
            <MarSelect
              v-model="draft.nodeId"
              filterable
              :disabled="editingTemplateId !== undefined ? true : undefined"
              @change="changeNode(String($event))"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption
                v-for="node in eligibleNodes"
                :key="node.id"
                :label="nodeLabel(node.id)"
                :value="node.id"
              />
            </MarSelect>
          </MarFormItem>
          <MarFormItem :label="translate('conversationTemplates.workspace')" prop="workspaceId">
            <MarSelect
              v-model="draft.workspaceId"
              filterable
              :disabled="editingTemplateId !== undefined ? true : undefined"
              @change="changeWorkspace(String($event))"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption
                v-for="workspace in workspaces"
                :key="workspace.id"
                :label="workspace.displayName || workspace.path"
                :value="workspace.id"
              />
            </MarSelect>
          </MarFormItem>
          <MarFormItem :label="translate('conversationTemplates.name')" prop="name">
            <MarInput v-model="draft.name" maxlength="128" show-word-limit />
          </MarFormItem>
        </div>
        <MarFormItem :label="translate('conversationTemplates.description')">
          <MarInput
            v-model="draft.description"
            type="textarea"
            :rows="2"
            maxlength="2000"
            show-word-limit
          />
        </MarFormItem>
        <div class="form-grid mar-ui-form-grid">
          <MarFormItem
            :label="translate('conversationTemplates.allowedModels')"
            prop="allowedModels"
          >
            <MarSelect
              v-model="draft.allowedModels"
              multiple
              filterable
              :loading="modelLoading"
              :disabled="draft.nodeId === '' ? true : undefined"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption
                v-for="model in availableModels"
                :key="model.modelId"
                :label="model.name"
                :value="model.modelId"
              />
            </MarSelect>
            <MarButton v-if="modelLoadFailed" link @click="loadModelOptions(draft.nodeId)">{{
              translate('common.retry')
            }}</MarButton>
            <template v-else-if="!modelLoading && !modelSelectionAvailable">
              <span>{{ translate('conversationTemplates.modelRequired') }}</span>
              <MarButton
                link
                @click="
                  draft.allowedModels = draft.allowedModels.filter((id) =>
                    models.some((m) => m.modelId === id)
                  )
                "
                >{{ translate('conversationTemplates.clearUnavailable') }}</MarButton
              >
            </template>
          </MarFormItem>
          <MarFormItem
            :label="translate('conversationTemplates.defaultModel')"
            prop="defaultModelId"
          >
            <MarSelect
              v-model="draft.defaultModelId"
              clearable
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption
                v-for="model in availableModels.filter((item) =>
                  draft.allowedModels.includes(item.modelId)
                )"
                :key="model.modelId"
                :label="model.name"
                :value="model.modelId"
              />
            </MarSelect>
          </MarFormItem>
        </div>
        <div class="form-grid mar-ui-form-grid">
          <MarFormItem :label="translate('conversationTemplates.connectorIds')">
            <MarSelect
              v-model="draft.connectorIds"
              multiple
              filterable
              :loading="connectorLoading"
              :disabled="draft.workspaceId === '' ? true : undefined"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption
                v-for="option in connectorOptions"
                :key="option.id"
                :label="
                  option.name.startsWith('connectors.') ? translate(option.name) : option.name
                "
                :value="option.id"
              />
            </MarSelect>
          </MarFormItem>
          <MarFormItem :label="translate('conversationTemplates.networkMode')">
            <MarSelect
              v-model="draft.networkMode"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption :label="translate('conversationTemplates.networkNone')" value="NONE" />
              <MarOption
                :label="translate('conversationTemplates.networkUnrestricted')"
                value="UNRESTRICTED"
              />
            </MarSelect>
          </MarFormItem>
        </div>
        <div class="quota-grid mar-ui-form-grid">
          <MarFormItem
            :label="translate('conversationTemplates.maxStorageBytes')"
            prop="maxStorageMiB"
          >
            <MarInputNumber
              v-model="draft.maxStorageMiB"
              :aria-label="translate('conversationTemplates.maxStorageBytes')"
              :min="1"
              :step="1"
              ><template #decrease-icon><MarIcon name="subtract" /></template
              ><template #increase-icon><MarIcon name="plus" /></template
            ></MarInputNumber>
          </MarFormItem>
          <MarFormItem
            :label="translate('conversationTemplates.maxUploadBytes')"
            prop="maxUploadMiB"
          >
            <MarInputNumber
              v-model="draft.maxUploadMiB"
              :aria-label="translate('conversationTemplates.maxUploadBytes')"
              :min="1"
              :step="1"
              ><template #decrease-icon><MarIcon name="subtract" /></template
              ><template #increase-icon><MarIcon name="plus" /></template
            ></MarInputNumber>
          </MarFormItem>
          <MarFormItem
            :label="translate('conversationTemplates.maxMemoryBytes')"
            prop="maxMemoryMiB"
          >
            <MarInputNumber
              v-model="draft.maxMemoryMiB"
              :aria-label="translate('conversationTemplates.maxMemoryBytes')"
              :min="1"
              :step="1"
              ><template #decrease-icon><MarIcon name="subtract" /></template
              ><template #increase-icon><MarIcon name="plus" /></template
            ></MarInputNumber>
          </MarFormItem>
        </div>
      </MarForm>
      <template #footer>
        <MarButton :disabled="draftBusy" @click="editDialogOpen = false">{{
          translate('conversationTemplates.cancel')
        }}</MarButton>
        <MarButton
          v-if="editingTemplateId !== undefined"
          :loading="draftAction === 'test'"
          :disabled="!writable || draftBusy || !modelSelectionAvailable"
          @click="submitDraft('test')"
          >{{ translate('conversationTemplates.testDraft') }}</MarButton
        >
        <MarButton
          type="primary"
          :loading="draftAction === 'save'"
          :disabled="!writable || draftBusy || !modelSelectionAvailable"
          @click="submitDraft('save')"
          >{{ translate('conversationTemplates.save') }}</MarButton
        >
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="detailDialogOpen && detail"
      v-model="detailDialogOpen"
      :title="detail.template.name"
      width="min(720px, calc(100vw - 32px))"
    >
      <MarDescriptions :column="2" border>
        <MarDescriptionsItem :label="translate('conversationTemplates.templateId')">
          <code>{{ detail.template.id }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('conversationTemplates.sourceNode')">{{
          nodeLabel(detail.draft.nodeId)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('conversationTemplates.sourceWorkspace')">{{
          workspaceLabel(detail.draft.workspaceId)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('conversationTemplates.currentVersion')">{{
          detail.template.publishedVersion ?? translate('conversationTemplates.none')
        }}</MarDescriptionsItem>
      </MarDescriptions>
      <h3>{{ translate('conversationTemplates.versions') }}</h3>
      <MarTable :data="detail.versions" max-height="240">
        <MarTableColumn
          prop="version"
          :label="translate('conversationTemplates.version')"
          width="90"
        />
        <MarTableColumn
          prop="fileCount"
          :label="translate('conversationTemplates.fileCount')"
          width="100"
        />
        <MarTableColumn :label="translate('conversationTemplates.totalBytes')" width="130">
          <template #default="{ row }">{{ fileSizeLabel(row.totalBytes) }}</template>
        </MarTableColumn>
        <MarTableColumn :label="translate('conversationTemplates.publishedAt')" min-width="180">
          <template #default="{ row }">{{ formatDate(row.publishedAt) }}</template>
        </MarTableColumn>
      </MarTable>
      <template #footer>
        <MarButton @click="detailDialogOpen = false">{{ translate('common.close') }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.conversation-template-management {
  overflow: auto;
}

.form-grid,
.quota-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 16px;
}

.form-grid :deep(.mar-ui-select),
.quota-grid :deep(.mar-ui-input-number) {
  width: 100%;
}

.order-handle {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: grab;
  user-select: none;
  min-height: 32px;
}
.conversation-template-management h3 {
  margin: 22px 0 8px;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-title);
}

@media (max-width: 767px) {
  .form-grid,
  .quota-grid {
    grid-template-columns: 1fr;
  }
}
</style>
