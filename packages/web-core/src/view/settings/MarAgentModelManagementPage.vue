<script setup lang="ts">
import '../../styles/management-detail.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarCheckbox, MarCheckboxGroup } from '@myagentroam/mar-ui/checkbox';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarDivider } from '@myagentroam/mar-ui/divider';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarLink } from '@myagentroam/mar-ui/link';
import { MarResult } from '@myagentroam/mar-ui/result';
import { MarTabPane, MarTabs } from '@myagentroam/mar-ui/tabs';
import { MarTag, type TagProps } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';
import { computed, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  XAI_SUBSCRIPTION_BASE_URL,
  modelSocks5UrlSchema,
  resolveMarAgentDefaultReasoningEffort
} from '@myagentroam/protocol';
import type {
  CodexCredentialDetails,
  CodexCredentialOwnership,
  CodexCredentialSummary,
  CodexCredentialUsage,
  CodexLoginAttempt,
  CodexModelImportResult,
  MarAgentContextGcMode,
  MarAgentModelSummary,
  MarAgentModelTransportTestResult,
  MarAgentResponsesTransport,
  ResourceOwnership
} from '@myagentroam/protocol';
import type { NodeSummary } from '../../model/workbench';
import {
  CodexLoginAttemptPoller,
  buildCodexModelImportRequest,
  codexCredentialErrorMessageKey,
  credentialRefreshOutcome,
  createCodexCredentialManagementService,
  eligibleMarAgentTransportTestNodes,
  modelProtocolChoice,
  modelSupportsNodeTransport,
  type CodexImportDraft
} from '../../service/codex-credential-management-service';
import { translate } from '../../service/locale-preference-service';
import { createManagementOrderState } from '../../service/management-order-state';
import {
  createModelManagementCollectionService,
  type ManagedModelSummary as ModelSummary,
  type ModelReasoningEffort as ReasoningEffort
} from '../../service/model-management-collection-service';
import { createModelTransportTestService } from '../../service/model-transport-test-service';
import { createCodexCatalogInteractionService } from '../../service/codex-catalog-interaction-service';
import {
  proxyUpdate,
  networkProxySelectionFrom,
  type NetworkProxySelection
} from '../../model/network-proxy-selection.js';
import { runnerUsageWindowLabel } from '../../service/runner-usage-service';
import { errorCode } from '../../util/api-error';
import {
  marAgentReasoningEffortOptions,
  orderMarAgentReasoningEfforts
} from '../../util/mar-agent-reasoning-effort.js';
import { codexUsageTokenCountLabel, errorMessage } from '../../util/workbench-presentation';
import ConnectorManagement from './ConnectorManagement.vue';
import NetworkProxyField from './NetworkProxyField.vue';
import ModelPreferenceForm from './ModelPreferenceForm.vue';
import ChatGPTManageUsageButton from './ChatGPTManageUsageButton.vue';

type ProtocolChoice = ReturnType<typeof modelProtocolChoice>;
type TransportChoice = 'WEBSOCKET' | 'HTTP_2' | 'HTTP_1_1';
const hintPrefix = useId();

type ActiveTab = 'modelOrder' | 'models' | 'codexCredentials' | 'connectors' | 'compact';
type CredentialAction = 'EDIT' | 'TEST' | 'REMOVE' | 'REFRESH';

interface ModelDraft {
  proxySelection: NetworkProxySelection;
  id: string;
  name: string;
  protocol: ProtocolChoice;
  baseUrl: string;
  credentialId: string;
  apiKey: string;
  modelId: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  inputCapabilities: MarAgentModelSummary['inputCapabilities'];
  outputCapabilities: ['TEXT'];
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort;
  conversationModel: boolean;
  subagentModel: boolean;
  unifiedCompact: boolean;
  titleGeneration: boolean;
  codeMode: boolean;
  contextGcMode: MarAgentContextGcMode;
  serviceTier: NonNullable<MarAgentModelSummary['serviceTier']>;
  hostedWebSearch: boolean;
  useResourceUrl: boolean;
  responsesTransport: MarAgentResponsesTransport | undefined;
  responsesNativeVideo: boolean;
  responsesPreviousResponseId: boolean;
  enabled: boolean;
  sortOrder: number;
}

interface CredentialLoginDraft {
  type: 'CODEX_OAUTH' | 'CHATGPT_OAUTH' | 'XAI_OAUTH';
  nodeId: string;
  name: string;
  proxySelection: NetworkProxySelection;
  targetCredentialId?: string;
}

type MutableCodexImportDraft = {
  -readonly [Key in keyof CodexImportDraft]: CodexImportDraft[Key];
};

interface CatalogRow extends MutableCodexImportDraft {
  readonly displayName: string;
  readonly description?: string;
  readonly warnings: readonly string[];
  readonly reasoningEfforts: readonly ReasoningEffort[];
  readonly defaultReasoningEffort: ReasoningEffort;
  readonly unsupportedReasoningEfforts: readonly string[];
  readonly requiredInputs: readonly 'contextWindowTokens'[];
}

const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly nodes: readonly NodeSummary[];
  readonly canManageModels?: boolean;
  readonly canManageCompact?: boolean;
  readonly compactPreferredOrganizationId?: number | undefined;
  readonly modelContext?: Readonly<Record<string, unknown>>;
  readonly modelOwnershipRules?: FormRules;
  readonly prepareModel?: (model?: ModelSummary) => Promise<void>;
  readonly modelOwnership?: () => ResourceOwnership | undefined;
  readonly catalogContext?: Readonly<Record<string, unknown>>;
  readonly catalogOwnershipRules?: FormRules;
  readonly prepareCatalog?: (credential: CodexCredentialSummary) => Promise<void>;
  readonly catalogOwnership?: () => ResourceOwnership | undefined;
  readonly credentialContext?: Readonly<Record<string, unknown>>;
  readonly credentialOwnershipRules?: FormRules;
  readonly prepareCredential?: (credential?: CodexCredentialSummary) => Promise<void>;
  readonly credentialOwnership?: () =>
    CodexCredentialOwnership | { readonly ownerType: 'PERSONAL' };
  readonly credentialScopeLabel?: (ownership: CodexCredentialOwnership) => string;
  readonly connectorContext?: Readonly<Record<string, unknown>>;
  readonly connectorOwnershipRules?: FormRules;
  readonly prepareConnector?: () => Promise<void>;
  readonly connectorOwnership?: () => ResourceOwnership | undefined;
  readonly connectorOwnershipLabel?: (ownership: ResourceOwnership) => string;
}>();
const credentialService = createCodexCredentialManagementService(props.request);
const canManageModels = computed(() => props.canManageModels !== false);
const credentialOwnershipValue = ref<CodexCredentialOwnership | { readonly ownerType: 'PERSONAL' }>(
  { ownerType: 'PERSONAL' }
);
function currentModelProxyOwnership(): ResourceOwnership | null | undefined {
  try {
    return props.modelOwnership?.();
  } catch {
    return null;
  }
}
function currentCredentialProxyOwnership(): ResourceOwnership | null | undefined {
  try {
    const ownership = props.credentialOwnership?.() ?? credentialOwnershipValue.value;
    return ownership.ownerType === 'PERSONAL' ? undefined : ownership;
  } catch {
    return null;
  }
}
const modelProxyOwnership = computed(currentModelProxyOwnership);
const credentialProxyOwnership = computed(currentCredentialProxyOwnership);
const activeTab = ref<ActiveTab>(canManageModels.value ? 'models' : 'modelOrder');
// Model, personal-order, and OAuth credential tabs render the server response as-is.
// Those reads already return the full authorized set with no page or limit, and the
// expected volume is small, so the shared 20-item management page would only hide rows.
// Connector management and Compact are not these list tabs. Other management lists keep paging.
const managedModels = createModelManagementCollectionService(
  props.request,
  '/api/admin/mar-agent/models',
  () => canManageModels.value
);
const userModels = createModelManagementCollectionService(
  props.request,
  '/api/mar-agent/models',
  () => true
);
const { models, loading, savingOrder } = managedModels;
const {
  models: personalModels,
  loading: personalOrderLoading,
  savingOrder: savingPersonalOrder
} = userModels;
const credentials = ref<readonly CodexCredentialSummary[]>([]);
const credentialLoading = ref(false);
const credentialsLoaded = ref(false);
let credentialLoadSequence = 0;
const saving = ref(false);
const {
  sorting,
  draggedId: draggedModelId,
  startSorting,
  cancelSorting,
  finishSorting,
  dragStart,
  dragOver
} = createManagementOrderState(
  models,
  () => props.writable && !savingOrder.value && !loading.value
);
const {
  sorting: personalSorting,
  draggedId: draggedPersonalModelId,
  startSorting: startPersonalSorting,
  cancelSorting: cancelPersonalSorting,
  finishSorting: finishPersonalSorting,
  dragStart: personalDragStart,
  dragOver: personalDragOver
} = createManagementOrderState(
  personalModels,
  () => props.writable && !savingPersonalOrder.value && !personalOrderLoading.value
);
const modelTransportTest = createModelTransportTestService(
  credentialService.testModel,
  async (result) => {
    modelTestResult.value = result;
    await load(false);
  }
);
const { testingIds } = modelTransportTest;
const dialog = ref(false);
const editingId = ref<string>();
const duplicatingId = ref<string>();
const savedCredentialProtocol = ref<ProtocolChoice>();
const editingCredentialType = ref<ModelSummary['credentialType']>();
const canKeepCredential = computed(() =>
  editingCredentialType.value === 'INLINE_API_KEY'
    ? !isOAuthProtocol(draft.protocol)
    : editingCredentialType.value === 'CREDENTIAL_REF' &&
      draft.protocol === savedCredentialProtocol.value
);
const formRef = ref<FormInstance>();
const draft = reactive<ModelDraft>(emptyDraft());
const modelFormModel = computed(() => ({ ...draft, ...props.modelContext }));
const selectedModelDetail = ref<ModelSummary>();
const credentialDialog = ref(false);
const credentialFormRef = ref<FormInstance>();
const credentialSaving = ref(false);
let credentialLoginStarting = false;
const credentialDraft = reactive<CredentialLoginDraft>(emptyCredentialDraft());
const eligibleLoginNodes = computed(() =>
  props.nodes.filter(
    (node) =>
      node.connected &&
      !node.disabled &&
      node.capabilities.chatgptLogin?.apiVersion === 1 &&
      node.capabilities.chatgptLogin.loopback
  )
);
function isOAuthProtocol(protocol: ProtocolChoice): boolean {
  return protocol === 'CODEX' || protocol === 'CHATGPT' || protocol === 'GROK';
}
function oauthBaseUrl(protocol: ProtocolChoice): string {
  if (protocol === 'CODEX') return 'https://chatgpt.com/backend-api/codex';
  return protocol === 'GROK' ? XAI_SUBSCRIPTION_BASE_URL : 'https://api.openai.com/v1';
}
function oauthCredentialType(protocol: ProtocolChoice): CodexCredentialSummary['type'] {
  if (protocol === 'CHATGPT') return 'CHATGPT_OAUTH';
  return protocol === 'GROK' ? 'XAI_OAUTH' : 'CODEX_OAUTH';
}
function grokTransport(): MarAgentResponsesTransport {
  return { transport: 'HTTP', httpVersion: '1.1' };
}
const availableModelCredentials = computed(() =>
  credentials.value.filter(
    (credential) =>
      credential.type === oauthCredentialType(draft.protocol) &&
      credential.authorization !== 'UNAUTHORIZED'
  )
);
const credentialEditId = ref<string>();
let credentialEditSequence = 0;
const loginAttemptDialog = ref(false);
const loginAttempt = ref<CodexLoginAttempt>();
const loginAttemptRefreshing = ref(false);
const countdownNow = ref(Date.now());
let countdownTimer: ReturnType<typeof setInterval> | undefined;
const credentialActions = ref(new Map<string, CredentialAction>());
const selectedCredentialDetails = ref<CodexCredentialDetails>();
const selectedCredentialUsage = ref<CodexCredentialUsage>();
const credentialDetailOpen = ref(false);
const credentialDetailLoading = ref(false);
const credentialUsageLoading = ref(false);
let credentialDetailSequence = 0;
const catalogDialog = ref(false);
const catalogInteraction = createCodexCatalogInteractionService(credentialService);
const { catalog, loading: catalogLoading, importing: catalogImporting } = catalogInteraction;
const catalogFormRef = ref<FormInstance>();
const catalogCredential = ref<CodexCredentialSummary>();
const catalogRows = ref<CatalogRow[]>([]);
const importResult = ref<CodexModelImportResult>();
const importResultDialog = computed({
  get: () => importResult.value !== undefined,
  set: (value) => {
    if (!value) importResult.value = undefined;
  }
});
const modelTestDialog = ref(false);
const modelTestModel = ref<ModelSummary>();
const modelTestNodeId = ref('');
const modelTestResult = ref<MarAgentModelTransportTestResult>();
let modelDialogSequence = 0;

const loginPoller = new CodexLoginAttemptPoller(credentialService, {
  onChange: (attempt) => {
    loginAttempt.value = attempt;
    if (attempt.status === 'PENDING') startCountdown();
    else stopCountdown();
  },
  onTerminal: (attempt) => {
    // The dialog owns the terminal result; refreshing the list is a separate operation.
    if (attempt.status === 'SUCCEEDED') void loadCredentials(false);
  },
  onError: (error) => showCodexRequestError(error, 'marAgentModels.codexLoginFailed')
});

const modelDetailOpen = computed({
  get: () => selectedModelDetail.value !== undefined,
  set: (value) => {
    if (!value) selectedModelDetail.value = undefined;
  }
});
const responsesTransportChoice = computed<TransportChoice>({
  get: () => {
    const transport = draft.responsesTransport;
    if (transport?.transport === 'WEBSOCKET') return 'WEBSOCKET';
    return transport?.httpVersion === '2' ? 'HTTP_2' : 'HTTP_1_1';
  },
  set: (value) => {
    draft.responsesTransport = transportFromChoice(value);
  }
});
const loginAttemptSeconds = computed(() => {
  const attempt = loginAttempt.value;
  return attempt?.status === 'PENDING' && attempt.expiresAt !== undefined
    ? Math.max(0, Math.ceil((attempt.expiresAt - countdownNow.value) / 1000))
    : 0;
});
const eligibleTestNodes = computed(() => {
  const model = modelTestModel.value;
  if (model === undefined) return [];
  return eligibleMarAgentTransportTestNodes(props.nodes).filter(
    (node) =>
      (model.proxyConfigured !== true ||
        node.capabilities.marAgentRuntimeCredentials?.modelSocks5Proxy === true) &&
      modelSupportsNodeTransport(
        node,
        model.responsesTransport,
        model.serviceTier,
        modelProtocolChoice(model) === 'GROK',
        model.responsesPreviousResponseId === true
      )
  );
});
const selectedCatalogCount = computed(() => catalogRows.value.filter((row) => row.selected).length);
const defaultReasoningEffortOptions = computed<readonly ReasoningEffort[]>(() =>
  draft.reasoningEfforts.length > 0
    ? orderMarAgentReasoningEfforts(draft.reasoningEfforts)
    : marAgentReasoningEffortOptions
);
const rules = computed<FormRules>(() => ({
  inputCapabilities: [
    {
      validator: (_rule, _value, callback) => {
        if (
          draft.inputCapabilities.includes('VIDEO') &&
          !draft.responsesNativeVideo &&
          !draft.inputCapabilities.includes('IMAGE')
        )
          return callback(new Error(translate('marAgentModels.videoNeedsImage')));
        callback();
      }
    }
  ],
  name: [{ required: true, whitespace: true, message: translate('marAgentModels.nameRequired') }],
  protocol: [{ required: true, message: translate('marAgentModels.protocolRequired') }],
  baseUrl: [
    { required: true, message: translate('marAgentModels.urlRequired') },
    {
      validator: (_rule, value, callback) => {
        if (isOAuthProtocol(draft.protocol)) return callback();
        try {
          new URL(String(value));
          callback();
        } catch {
          callback(new Error(translate('marAgentModels.urlInvalid')));
        }
      }
    }
  ],
  apiKey: [
    {
      validator: (_rule, value, callback) => {
        if (isOAuthProtocol(draft.protocol)) return callback();
        if (String(value ?? '').trim() || canKeepCredential.value) return callback();
        callback(new Error(translate('marAgentModels.keyRequired')));
      }
    }
  ],
  proxySelection: [
    {
      validator: (_rule, _value, callback) => {
        const selection = draft.proxySelection;
        if (
          !isOAuthProtocol(draft.protocol) &&
          selection.kind === 'RESOURCE' &&
          !selection.reference.id
        )
          return callback(new Error(translate('networkProxyManagement.pick')));
        const proxy = selection.kind === 'INLINE' ? selection.socks5Url.trim() : '';
        if (
          isOAuthProtocol(draft.protocol) ||
          selection.kind !== 'INLINE' ||
          !proxy ||
          modelSocks5UrlSchema.safeParse(proxy).success
        )
          return callback();
        callback(new Error(translate('marAgentModels.codexProxyInvalid')));
      }
    }
  ],
  credentialId: [
    {
      validator: (_rule, value, callback) => {
        if (!isOAuthProtocol(draft.protocol)) return callback();
        if (String(value ?? '').trim() || canKeepCredential.value) return callback();
        callback(new Error(translate('marAgentModels.credentialRequired')));
      }
    }
  ],
  modelId: [
    { required: true, whitespace: true, message: translate('marAgentModels.modelRequired') }
  ],
  maxOutputTokens: [
    {
      validator: (_rule, value, callback) =>
        Number(value) < draft.contextWindowTokens
          ? callback()
          : callback(new Error(translate('marAgentModels.outputLessThanContext')))
    }
  ],
  defaultReasoningEffort: [
    {
      required: true,
      message: translate('marAgentModels.defaultReasoningEffortRequired'),
      trigger: 'change'
    },
    {
      validator: (_rule, value, callback) =>
        draft.reasoningEfforts.length === 0 ||
        draft.reasoningEfforts.includes(value as ReasoningEffort)
          ? callback()
          : callback(new Error(translate('marAgentModels.defaultReasoningEffortUnsupported'))),
      trigger: 'change'
    }
  ]
}));
const credentialRules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      whitespace: true,
      message: translate('marAgentModels.credentialNameRequired')
    }
  ],
  nodeId: [
    {
      validator: (_rule, value, callback) => {
        if (
          credentialEditId.value !== undefined ||
          credentialDraft.type !== 'CHATGPT_OAUTH' ||
          eligibleLoginNodes.value.some((node) => node.id === value)
        )
          return callback();
        callback(new Error(translate('marAgentModels.chatgptLocalNodeRequired')));
      },
      trigger: 'change'
    }
  ],
  proxySelection: [
    {
      validator: (_rule, _value, callback) => {
        const selection = credentialDraft.proxySelection;
        if (selection.kind === 'RESOURCE' && !selection.reference.id)
          return callback(new Error(translate('networkProxyManagement.pick')));
        if (selection.kind !== 'INLINE' || !selection.socks5Url.trim()) return callback();
        try {
          const url = new URL(selection.socks5Url.trim());
          if (url.protocol !== 'socks5:') throw new Error();
          callback();
        } catch {
          callback(new Error(translate('marAgentModels.codexProxyInvalid')));
        }
      }
    }
  ]
}));
watch(activeTab, (tab) => {
  if (tab === 'codexCredentials') {
    void loadCredentials();
  } else if (tab === 'modelOrder') {
    void loadPersonalModels();
  }
});
watch(canManageModels, (allowed) => {
  if (allowed) return;
  // Invalidate pending detail reads even when their form has not opened yet.
  modelDialogSequence += 1;
  dialog.value = false;
  activeTab.value = 'modelOrder';
});
watch(
  dialog,
  (open) => {
    if (!open) {
      modelDialogSequence += 1;
      saving.value = false;
      draft.apiKey = '';
      draft.proxySelection = { kind: 'DIRECT' };
    }
  },
  { flush: 'sync' }
);
watch(
  credentialDialog,
  (open) => {
    if (!open) resetCredentialDialog();
  },
  { flush: 'sync' }
);
watch(credentialDetailOpen, (open) => {
  if (!open) resetCredentialDetails();
});
watch(catalogDialog, (open) => {
  if (!open) resetCatalogDialog();
});
watch(modelTestDialog, (open) => {
  if (!open) {
    modelTransportTest.invalidate();
    modelTestResult.value = undefined;
    modelTestModel.value = undefined;
    modelTestNodeId.value = '';
  }
});
watch(modelTestNodeId, () => {
  modelTransportTest.invalidate();
  modelTestResult.value = undefined;
});
watch(eligibleTestNodes, (nodes) => {
  if (!nodes.some((node) => node.id === modelTestNodeId.value)) modelTestNodeId.value = '';
});
watch(
  () => [...draft.reasoningEfforts],
  (efforts) => {
    draft.defaultReasoningEffort = resolveMarAgentDefaultReasoningEffort(
      draft.defaultReasoningEffort,
      efforts
    );
  }
);

function emptyDraft(): ModelDraft {
  return {
    id: '',
    name: '',
    protocol: 'ANTHROPIC_MESSAGES',
    baseUrl: 'https://api.anthropic.com',
    credentialId: '',
    apiKey: '',
    proxySelection: { kind: 'DIRECT' },
    modelId: '',
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    defaultReasoningEffort: 'medium',
    conversationModel: true,
    subagentModel: false,
    unifiedCompact: false,
    titleGeneration: false,
    codeMode: false,
    contextGcMode: 'off',
    serviceTier: 'default',
    hostedWebSearch: false,
    useResourceUrl: false,
    responsesTransport: undefined,
    responsesNativeVideo: false,
    responsesPreviousResponseId: false,
    enabled: true,
    sortOrder: 0
  };
}

function emptyCredentialDraft(): CredentialLoginDraft {
  return { name: '', proxySelection: { kind: 'DIRECT' }, type: 'CODEX_OAUTH', nodeId: '' };
}

async function load(showLoading = true) {
  if (!canManageModels.value) {
    activeTab.value = 'codexCredentials';
    await loadCredentials(showLoading);
    return;
  }
  try {
    await managedModels.load(showLoading);
  } catch (error) {
    showMessage(
      error instanceof Error ? errorMessage(error) : translate('marAgentModels.loadFailed'),
      'error',
      error
    );
  }
}

async function loadPersonalModels(showLoading = true) {
  try {
    await userModels.load(showLoading);
  } catch (error) {
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('marAgentModels.personalOrderLoadFailed'),
      'error',
      error
    );
  }
}

async function loadCredentials(showLoading = true): Promise<void> {
  const current = ++credentialLoadSequence;
  if (showLoading) credentialLoading.value = true;
  try {
    const next = await credentialService.listCredentials();
    if (current !== credentialLoadSequence) return;
    credentials.value = next;
    credentialsLoaded.value = true;
  } catch (error) {
    if (current !== credentialLoadSequence) return;
    if (showLoading) {
      credentials.value = [];
      credentialsLoaded.value = false;
    }
    showCodexRequestError(error, 'marAgentModels.codexLoadFailed');
  } finally {
    if (current === credentialLoadSequence) credentialLoading.value = false;
  }
}

async function ensureCredentials(): Promise<void> {
  if (!credentialsLoaded.value) await loadCredentials(false);
}

async function openCreate() {
  const sequence = ++modelDialogSequence;
  try {
    await props.prepareModel?.();
  } catch (error) {
    showMessage(errorMessage(error), 'error', error);
    return;
  }
  await ensureCredentials();
  if (sequence !== modelDialogSequence) return;
  Object.assign(draft, emptyDraft());
  draft.sortOrder = Math.max(-1, ...models.value.map((model) => model.sortOrder)) + 1;
  editingId.value = undefined;
  duplicatingId.value = undefined;
  savedCredentialProtocol.value = undefined;
  editingCredentialType.value = undefined;
  dialog.value = true;
}

function changeProtocol(protocol: ProtocolChoice): void {
  const previous = draft.protocol;
  draft.protocol = protocol;
  const oauth = isOAuthProtocol(protocol);
  if (
    !oauth &&
    [
      'https://api.anthropic.com',
      oauthBaseUrl('OPENAI_RESPONSES'),
      oauthBaseUrl('CODEX'),
      oauthBaseUrl('GROK'),
      ''
    ].includes(draft.baseUrl)
  ) {
    draft.baseUrl =
      protocol === 'ANTHROPIC_MESSAGES' ? 'https://api.anthropic.com' : oauthBaseUrl(protocol);
  }
  if (
    oauth &&
    draft.credentialId &&
    !availableModelCredentials.value.some((credential) => credential.id === draft.credentialId)
  )
    draft.credentialId = '';
  if (!oauth || protocol === 'GROK') draft.serviceTier = 'default';
  if (protocol === 'ANTHROPIC_MESSAGES') {
    draft.hostedWebSearch = false;
    draft.responsesTransport = undefined;
    draft.responsesNativeVideo = false;
    draft.responsesPreviousResponseId = false;
  } else {
    if (previous === 'ANTHROPIC_MESSAGES') {
      draft.responsesPreviousResponseId = oauth && protocol !== 'GROK';
      draft.hostedWebSearch = protocol === 'GROK';
    }
    if (
      protocol === 'GROK' &&
      draft.responsesTransport?.transport === 'HTTP' &&
      draft.responsesTransport.httpVersion === '2'
    )
      draft.responsesTransport = grokTransport();
    draft.responsesTransport ??=
      protocol === 'GROK' ? grokTransport() : oauth ? { transport: 'WEBSOCKET' } : undefined;
  }
  formRef.value?.clearValidate();
  if (oauth) void ensureCredentials();
}

async function saveOrder() {
  try {
    const result = await managedModels.saveOrder();
    if (result === undefined) return;
    finishSorting();
    showMessage(translate('marAgentModels.orderSaved'), 'success');
    if (result.refreshError !== undefined)
      showMessage(
        result.refreshError instanceof Error
          ? errorMessage(result.refreshError)
          : translate('marAgentModels.loadFailed'),
        'error',
        result.refreshError
      );
  } catch (error) {
    showMessage(
      error instanceof Error ? errorMessage(error) : translate('marAgentModels.orderSaveFailed'),
      'error',
      error
    );
  }
}

async function savePersonalOrder() {
  try {
    const result = await userModels.saveOrder();
    if (result === undefined) return;
    finishPersonalSorting();
    showMessage(translate('marAgentModels.personalOrderSaved'), 'success');
    if (result.refreshError !== undefined)
      showMessage(
        result.refreshError instanceof Error
          ? errorMessage(result.refreshError)
          : translate('marAgentModels.personalOrderLoadFailed'),
        'error',
        result.refreshError
      );
  } catch (error) {
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('marAgentModels.personalOrderSaveFailed'),
      'error',
      error
    );
  }
}

async function openEdit(model: ModelSummary, duplicate = false) {
  const sequence = ++modelDialogSequence;
  let proxySelection: NetworkProxySelection = { kind: 'DIRECT' };
  try {
    await props.prepareModel?.(duplicate ? undefined : model);
    if ((model.credentialType ?? 'INLINE_API_KEY') === 'INLINE_API_KEY') {
      const details = await managedModels.connectionDetails(model.id);
      if (details === undefined) return;
      proxySelection = networkProxySelectionFrom(details);
    }
  } catch (error) {
    if (sequence === modelDialogSequence) showMessage(errorMessage(error), 'error', error);
    return;
  }
  await ensureCredentials();
  if (sequence !== modelDialogSequence) return;
  const credentialType = model.credentialType ?? 'INLINE_API_KEY';
  const protocol = modelProtocolChoice(model);
  Object.assign(draft, {
    id: model.id,
    name: model.name,
    protocol: modelProtocolChoice(model),
    baseUrl: model.baseUrl,
    credentialId: '',
    apiKey: '',
    proxySelection,
    modelId: model.modelId,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    inputCapabilities: [...model.inputCapabilities],
    outputCapabilities: [...model.outputCapabilities],
    reasoningEfforts: [...model.reasoningEfforts],
    defaultReasoningEffort: model.defaultReasoningEffort,
    conversationModel: model.conversationModel ?? true,
    subagentModel: model.subagentModel ?? false,
    unifiedCompact: model.unifiedCompact ?? false,
    titleGeneration: model.titleGeneration,
    codeMode: model.codeMode,
    contextGcMode: model.contextGcMode ?? 'off',
    serviceTier: model.serviceTier ?? 'default',
    hostedWebSearch: model.hostedWebSearch,
    useResourceUrl: model.metadata?.useResourceUrl ?? false,
    responsesTransport:
      protocol === 'GROK'
        ? (model.responsesTransport ?? grokTransport())
        : credentialType === 'CREDENTIAL_REF'
          ? (model.responsesTransport ?? { transport: 'WEBSOCKET' })
          : model.responsesTransport,
    responsesNativeVideo:
      model.responsesNativeVideo ??
      (model.protocol === 'OPENAI_RESPONSES' && model.inputCapabilities.includes('VIDEO')),
    responsesPreviousResponseId: model.responsesPreviousResponseId ?? false,
    enabled: model.enabled,
    sortOrder: model.sortOrder
  });
  editingId.value = duplicate ? undefined : model.id;
  duplicatingId.value = duplicate ? model.id : undefined;
  savedCredentialProtocol.value = protocol;
  editingCredentialType.value = credentialType;
  if (duplicate) {
    draft.id = '';
    draft.name = translate('marAgentModels.copyName', { name: model.name });
    draft.sortOrder = Math.max(-1, ...models.value.map((value) => value.sortOrder)) + 1;
  }
  dialog.value = true;
}

async function save() {
  const canSave = () => dialog.value && canManageModels.value && props.writable;
  if (saving.value || !canSave()) return;
  const sequence = modelDialogSequence;
  saving.value = true;
  try {
    if (!(await formRef.value?.validate().catch(() => false))) return;
    if (sequence !== modelDialogSequence || !canSave()) return;
    const result = await managedModels.saveModel({
      ...(editingId.value === undefined ? {} : { editingId: editingId.value }),
      ...(duplicatingId.value === undefined ? {} : { duplicatingId: duplicatingId.value }),
      body: modelSaveBody()
    });
    if (result === undefined) return;
    if (sequence === modelDialogSequence) {
      const message = duplicatingId.value ? 'marAgentModels.duplicated' : 'marAgentModels.saved';
      dialog.value = false;
      showMessage(translate(message), 'success');
    }
    await finishModelMutationRefresh(result.refresh);
  } catch (error) {
    if (sequence === modelDialogSequence)
      showMessage(
        error instanceof Error ? errorMessage(error) : translate('marAgentModels.loadFailed'),
        'error',
        error
      );
  } finally {
    if (sequence === modelDialogSequence) saving.value = false;
  }
}

async function finishModelMutationRefresh(refresh: Promise<unknown | undefined> | undefined) {
  if (refresh === undefined) return load(false);
  const error = await refresh;
  if (error !== undefined)
    showMessage(
      error instanceof Error ? errorMessage(error) : translate('marAgentModels.loadFailed'),
      'error',
      error
    );
}

const effectiveProtocol = computed(() =>
  isOAuthProtocol(draft.protocol) ? 'OPENAI_RESPONSES' : draft.protocol
);
const inputOptions = computed(() =>
  effectiveProtocol.value === 'OPENAI_RESPONSES'
    ? (['IMAGE', 'AUDIO', 'VIDEO'] as const)
    : (['IMAGE', 'VIDEO'] as const)
);
function toggleInput(capability: 'IMAGE' | 'AUDIO' | 'VIDEO', enabled: boolean) {
  const next = new Set(draft.inputCapabilities);
  if (enabled) next.add(capability);
  else next.delete(capability);
  if (!next.has('VIDEO')) draft.responsesNativeVideo = false;
  draft.inputCapabilities = [...next];
}
function modelSaveBody(): Record<string, unknown> {
  const oauth = isOAuthProtocol(draft.protocol);
  const grok = draft.protocol === 'GROK';
  const proxySelection = oauth ? undefined : draft.proxySelection;
  const body: Record<string, unknown> = {
    ...(proxySelection ? proxyUpdate(proxySelection) : { socks5Url: null }),
    name: draft.name.trim(),
    protocol: effectiveProtocol.value,
    baseUrl: oauth ? oauthBaseUrl(draft.protocol) : draft.baseUrl.trim(),
    modelId: draft.modelId.trim(),
    contextWindowTokens: draft.contextWindowTokens,
    maxOutputTokens: draft.maxOutputTokens,
    inputCapabilities: draft.inputCapabilities.filter(
      (cap) => effectiveProtocol.value === 'OPENAI_RESPONSES' || cap !== 'AUDIO'
    ),
    outputCapabilities: draft.outputCapabilities,
    reasoningEfforts: draft.reasoningEfforts,
    defaultReasoningEffort: draft.defaultReasoningEffort,
    conversationModel: draft.conversationModel,
    subagentModel: draft.subagentModel,
    unifiedCompact: draft.unifiedCompact,
    titleGeneration: draft.titleGeneration,
    codeMode: draft.codeMode,
    contextGcMode: draft.contextGcMode,
    ...(oauth && !grok ? { serviceTier: draft.serviceTier } : {}),
    hostedWebSearch: draft.hostedWebSearch,
    metadata: { useResourceUrl: draft.useResourceUrl },
    ...(effectiveProtocol.value === 'OPENAI_RESPONSES' && draft.inputCapabilities.includes('VIDEO')
      ? { responsesNativeVideo: draft.responsesNativeVideo }
      : {}),
    responsesPreviousResponseId:
      draft.protocol === 'ANTHROPIC_MESSAGES' ? false : draft.responsesPreviousResponseId,
    enabled: draft.enabled,
    sortOrder: draft.sortOrder,
    ...(draft.protocol !== 'ANTHROPIC_MESSAGES' && draft.responsesTransport !== undefined
      ? { responsesTransport: draft.responsesTransport }
      : {})
  };
  if (editingId.value === undefined) {
    const ownership = props.modelOwnership?.();
    if (ownership !== undefined) body.ownership = ownership;
  }
  if (oauth && draft.credentialId.trim())
    body.credential = { type: 'CREDENTIAL_REF', credentialId: draft.credentialId };
  else if (!oauth && draft.apiKey.trim())
    body.credential = { type: 'INLINE_API_KEY', value: draft.apiKey };
  return body;
}

async function remove(model: ModelSummary) {
  let result: Awaited<ReturnType<typeof managedModels.removeModel>>;
  try {
    await MarMessageBox.confirm(
      translate('marAgentModels.confirmRemove', { name: model.name }),
      translate('marAgentModels.removeTitle'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          result = await managedModels.removeModel(model.id);
        },
        confirmButtonText: translate('marAgentModels.remove'),
        cancelButtonText: translate('marAgentModels.cancel')
      }
    );

    if (result === undefined) return;
    showMessage(translate('marAgentModels.removed'), 'success');
    await finishModelMutationRefresh(result.refresh);
  } catch (error) {
    if (error !== 'cancel')
      showMessage(
        error instanceof Error ? errorMessage(error) : translate('marAgentModels.removeFailed'),
        'error',
        error
      );
  }
}

function openModelTest(model: ModelSummary): void {
  modelTransportTest.invalidate();
  modelTestResult.value = undefined;
  modelTestModel.value = model;
  modelTestNodeId.value = '';
  if (eligibleTestNodes.value.length === 0) {
    showMessage(translate('marAgentModels.modelTestNoNode'), 'error');
    modelTestModel.value = undefined;
    return;
  }
  modelTestDialog.value = true;
}

async function test(model: ModelSummary) {
  if (!modelTestNodeId.value) return;
  modelTestResult.value = undefined;
  try {
    await modelTransportTest.test(model.id, modelTestNodeId.value);
  } catch (error) {
    showCodexRequestError(error, 'marAgentModels.testConnectionFailed');
  }
}

function openModelDetails(model: ModelSummary): void {
  if (sorting.value) return;
  selectedModelDetail.value = model;
}

async function openCredentialDetails(credential: CodexCredentialSummary): Promise<void> {
  const sequence = ++credentialDetailSequence;
  credentialDetailOpen.value = true;
  credentialDetailLoading.value = true;
  credentialUsageLoading.value = false;
  selectedCredentialDetails.value = undefined;
  selectedCredentialUsage.value = undefined;
  try {
    const details = await credentialService.credentialDetails(credential.id);
    if (sequence !== credentialDetailSequence || !credentialDetailOpen.value) return;
    selectedCredentialDetails.value = details;
  } catch (error) {
    if (sequence !== credentialDetailSequence) return;
    credentialDetailOpen.value = false;
    showCodexRequestError(error, 'marAgentModels.codexCredentialDetailsLoadFailed');
  } finally {
    if (sequence === credentialDetailSequence) credentialDetailLoading.value = false;
  }
}

async function loadCredentialUsage(credentialId: string): Promise<void> {
  const sequence = credentialDetailSequence;
  if (credentialUsageLoading.value) return;
  credentialUsageLoading.value = true;
  selectedCredentialUsage.value = undefined;
  try {
    const usage = await credentialService.credentialUsage(credentialId);
    if (
      sequence !== credentialDetailSequence ||
      !credentialDetailOpen.value ||
      selectedCredentialDetails.value?.credential.id !== credentialId
    )
      return;
    selectedCredentialUsage.value = usage;
  } catch (error) {
    if (sequence !== credentialDetailSequence || !credentialDetailOpen.value) return;
    showCodexRequestError(error, 'marAgentModels.codexUsageLoadFailed');
  } finally {
    if (sequence === credentialDetailSequence) credentialUsageLoading.value = false;
  }
}

function resetCredentialDetails(): void {
  credentialDetailSequence += 1;
  credentialDetailLoading.value = false;
  credentialUsageLoading.value = false;
  selectedCredentialDetails.value = undefined;
  selectedCredentialUsage.value = undefined;
}

async function openCredentialLogin(credential?: CodexCredentialSummary): Promise<void> {
  const sequence = ++credentialEditSequence;
  try {
    await props.prepareCredential?.(credential);
    const details = credential
      ? selectedCredentialDetails.value?.credential.id === credential.id
        ? selectedCredentialDetails.value
        : await credentialService.credentialDetails(credential.id)
      : undefined;
    if (sequence !== credentialEditSequence) return;
    credentialOwnershipValue.value = credential?.ownership ?? { ownerType: 'PERSONAL' };
    credentialDetailOpen.value = false;
    credentialEditId.value = undefined;
    Object.assign(credentialDraft, emptyCredentialDraft(), {
      name: credential?.name ?? '',
      type: credential?.type ?? 'CODEX_OAUTH',
      proxySelection:
        details === undefined ? { kind: 'DIRECT' } : networkProxySelectionFrom(details),
      targetCredentialId: credential?.id
    });
    credentialDialog.value = true;
  } catch (error) {
    if (sequence === credentialEditSequence)
      showCodexRequestError(error, 'marAgentModels.codexLoginFailed');
  }
}

async function openCredentialEdit(
  credential: CodexCredentialSummary,
  loadedDetails?: CodexCredentialDetails
): Promise<void> {
  if (!beginCredentialAction(credential.id, 'EDIT')) return;
  const sequence = ++credentialEditSequence;
  try {
    const details = loadedDetails ?? (await credentialService.credentialDetails(credential.id));
    if (sequence !== credentialEditSequence) return;
    await props.prepareCredential?.(details.credential);
    if (sequence !== credentialEditSequence) return;
    credentialOwnershipValue.value = details.credential.ownership;
    credentialEditId.value = credential.id;
    Object.assign(credentialDraft, {
      name: details.credential.name,
      type: details.credential.type,
      nodeId: '',
      proxySelection: networkProxySelectionFrom(details),
      targetCredentialId: undefined
    });
    credentialDetailOpen.value = false;
    credentialDialog.value = true;
  } catch (error) {
    if (sequence === credentialEditSequence)
      showCodexRequestError(error, 'marAgentModels.codexCredentialDetailsLoadFailed');
  } finally {
    finishCredentialAction(credential.id, 'EDIT');
  }
}

async function submitCredentialLogin(): Promise<void> {
  if (credentialSaving.value) return;
  const sequence = credentialEditSequence;
  credentialSaving.value = true;
  let editingCredentialId: string | undefined;
  try {
    if (!(await credentialFormRef.value?.validate().catch(() => false))) return;
    if (sequence !== credentialEditSequence || !credentialDialog.value) return;
    editingCredentialId = credentialEditId.value;
    if (editingCredentialId !== undefined) {
      await credentialService.updateCredential(editingCredentialId, {
        name: credentialDraft.name,
        ownership: props.credentialOwnership?.() ?? credentialOwnershipValue.value,
        ...proxyUpdate(credentialDraft.proxySelection)
      });
      if (sequence === credentialEditSequence) {
        credentialDialog.value = false;
        showMessage(translate('marAgentModels.codexCredentialUpdated'), 'success');
      }
      await loadCredentials(false);
      return;
    }
    credentialLoginStarting = true;
    const attempt = await loginPoller.begin({
      ...(credentialDraft.type === 'CHATGPT_OAUTH'
        ? { type: 'CHATGPT_OAUTH' as const, nodeId: credentialDraft.nodeId }
        : credentialDraft.type === 'XAI_OAUTH'
          ? { type: 'XAI_OAUTH' as const }
          : {}),
      name: credentialDraft.name,
      ownership: props.credentialOwnership?.() ?? credentialOwnershipValue.value,
      ...proxyUpdate(credentialDraft.proxySelection),
      ...(credentialDraft.targetCredentialId === undefined
        ? {}
        : { targetCredentialId: credentialDraft.targetCredentialId })
    });
    if (!attempt || sequence !== credentialEditSequence) return;
    credentialLoginStarting = false;
    loginAttempt.value = attempt;
    credentialDialog.value = false;
    loginAttemptDialog.value = true;
  } catch (error) {
    if (sequence !== credentialEditSequence) return;
    showCodexRequestError(
      error,
      editingCredentialId === undefined
        ? 'marAgentModels.codexLoginFailed'
        : 'marAgentModels.codexCredentialUpdateFailed'
    );
  } finally {
    if (sequence === credentialEditSequence) {
      credentialLoginStarting = false;
      credentialSaving.value = false;
    }
  }
}

function resetCredentialDialog(): void {
  if (credentialLoginStarting) void loginPoller.cancel().catch(() => undefined);
  credentialLoginStarting = false;
  credentialSaving.value = false;
  credentialEditSequence += 1;
  credentialEditId.value = undefined;
  Object.assign(credentialDraft, emptyCredentialDraft());
}

async function cancelLoginAttempt(): Promise<void> {
  try {
    await loginPoller.cancel();
    loginAttempt.value = undefined;
    loginAttemptDialog.value = false;
    stopCountdown();
  } catch (error) {
    showCodexRequestError(error, 'marAgentModels.codexLoginCancelFailed');
  }
}

async function refreshLoginAttempt(): Promise<void> {
  if (loginAttemptRefreshing.value || loginAttempt.value?.status !== 'PENDING') return;
  loginAttemptRefreshing.value = true;
  try {
    await loginPoller.refresh();
  } finally {
    loginAttemptRefreshing.value = false;
  }
}

async function refreshCredential(credential: CodexCredentialSummary): Promise<void> {
  await credentialAction(
    credential.id,
    'REFRESH',
    async () => {
      const refreshed = await credentialService.refreshCredential(credential.id);
      credentials.value = credentials.value.map((current) =>
        current.id === refreshed.id ? refreshed : current
      );
      if (selectedCredentialDetails.value?.credential.id === refreshed.id)
        selectedCredentialDetails.value = {
          ...selectedCredentialDetails.value,
          credential: refreshed
        };
      const outcome = credentialRefreshOutcome(credential, refreshed);
      if (outcome === 'DEFERRED')
        showMessage(
          translate('marAgentModels.chatgptRefreshDeferred', {
            time: formatTimestamp(refreshed.earliestRefreshAt)
          }),
          'info'
        );
      else if (outcome === 'DEGRADED')
        showMessage(translate('marAgentModels.codexRefreshDegraded'), 'warning');
      else if (outcome === 'UNCHANGED')
        showMessage(translate('marAgentModels.codexRefreshUnchanged'), 'info');
      else showMessage(translate('marAgentModels.codexRefreshSucceeded'), 'success');
      await loadCredentials(false);
    },
    'marAgentModels.codexRefreshFailed'
  );
}

async function testCredential(credential: CodexCredentialSummary): Promise<void> {
  await credentialAction(
    credential.id,
    'TEST',
    async () => {
      const result = await credentialService.testCredential(credential.id);
      showMessage(
        translate(
          result.success ? 'marAgentModels.codexTestSucceeded' : 'marAgentModels.codexTestFailed'
        ),
        result.success ? 'success' : 'error'
      );
      await loadCredentials(false);
    },
    'marAgentModels.codexTestFailed'
  );
}

async function removeCredential(credential: CodexCredentialSummary): Promise<void> {
  try {
    await MarMessageBox.confirm(
      translate('marAgentModels.codexConfirmRemove', { name: credential.name }),
      translate('marAgentModels.codexRemoveTitle'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          if (!beginCredentialAction(credential.id, 'REMOVE')) throw 'cancel';
          try {
            await credentialService.removeCredential(credential.id);
          } finally {
            finishCredentialAction(credential.id, 'REMOVE');
          }
        },
        confirmButtonText: translate('marAgentModels.remove'),
        cancelButtonText: translate('marAgentModels.cancel')
      }
    );
    if (lifetime.signal.aborted) return;
    credentialDetailOpen.value = false;
    showMessage(translate('marAgentModels.codexRemoved'), 'success');
    await loadCredentials(false);
  } catch (error) {
    if (error !== 'cancel') showCodexRequestError(error, 'marAgentModels.codexRemoveFailed');
  }
}

async function credentialAction(
  credentialId: string,
  kind: CredentialAction,
  action: () => Promise<void>,
  fallbackKey: string
): Promise<void> {
  if (!beginCredentialAction(credentialId, kind)) return;
  try {
    await action();
  } catch (error) {
    showCodexRequestError(error, fallbackKey);
  } finally {
    finishCredentialAction(credentialId, kind);
  }
}

function credentialActionBusy(credentialId: string): boolean {
  return credentialActions.value.has(credentialId);
}

function credentialActionIs(credentialId: string, kind: CredentialAction): boolean {
  return credentialActions.value.get(credentialId) === kind;
}

function beginCredentialAction(credentialId: string, kind: CredentialAction): boolean {
  if (credentialActionBusy(credentialId)) return false;
  const next = new Map(credentialActions.value);
  next.set(credentialId, kind);
  credentialActions.value = next;
  return true;
}

function finishCredentialAction(credentialId: string, kind: CredentialAction): void {
  if (!credentialActionIs(credentialId, kind)) return;
  const next = new Map(credentialActions.value);
  next.delete(credentialId);
  credentialActions.value = next;
}

async function openCatalog(credential: CodexCredentialSummary): Promise<void> {
  credentialDetailOpen.value = false;
  catalogCredential.value = credential;
  catalogDialog.value = true;
  catalogRows.value = [];
  try {
    const loaded = await catalogInteraction.open(credential.id, async () => {
      await props.prepareCatalog?.(credential);
    });
    if (loaded === undefined) return;
    catalogRows.value = loaded.models.map((model) => ({
      upstreamModelId: model.upstreamModelId,
      displayName: model.displayName,
      ...(model.description === undefined ? {} : { description: model.description }),
      selected: false,
      name: model.displayName,
      contextWindowTokens: model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
      warnings: model.warnings,
      reasoningEfforts: orderMarAgentReasoningEfforts(model.reasoningEfforts),
      defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
        model.defaultReasoningEffort,
        model.reasoningEfforts
      ),
      unsupportedReasoningEfforts: model.unsupportedReasoningEfforts,
      requiredInputs: model.requiredInputs
    }));
  } catch (error) {
    showCodexRequestError(error, 'marAgentModels.codexCatalogLoadFailed');
    catalogDialog.value = false;
  }
}

async function importCatalogModels(): Promise<void> {
  const sequence = catalogInteraction.currentRevision();
  const credential = catalogCredential.value;
  const currentCatalog = catalog.value;
  if (credential === undefined || currentCatalog === undefined) return;
  if (selectedCatalogCount.value === 0) {
    showMessage(translate('marAgentModels.codexCatalogSelectionRequired'), 'warning');
    return;
  }
  if (!(await catalogFormRef.value?.validate().catch(() => false))) return;
  if (!catalogInteraction.isCurrent(sequence) || catalogImporting.value) return;
  try {
    const ownership = props.catalogOwnership?.();
    const request = {
      ...buildCodexModelImportRequest(currentCatalog, catalogRows.value),
      ...(ownership === undefined ? {} : { ownership })
    };
    await catalogInteraction.importModels(sequence, credential.id, request, async (result) => {
      importResult.value = result;
      catalogDialog.value = false;
      showMessage(translate('marAgentModels.codexImportSucceeded'), 'success');
      await Promise.all([load(false), loadCredentials(false)]);
    });
  } catch (error) {
    if (errorCode(error) === 'CODEX_CATALOG_CHANGED') {
      showMessage(translate('marAgentModels.codexErrorCatalogChanged'), 'warning', error);
      await openCatalog(credential);
    } else if (errorCode(error) === 'CODEX_MODEL_IMPORT_LIMIT_REQUIRED') {
      showMessage(translate('marAgentModels.codexCatalogLimitsRequired'), 'error', error);
    } else {
      showCodexRequestError(error, 'marAgentModels.codexImportFailed');
    }
  }
}

function resetCatalogDialog(): void {
  catalogInteraction.reset();
  catalogCredential.value = undefined;
  catalogRows.value = [];
}

function showCodexRequestError(error: unknown, fallbackKey: string): void {
  const code = errorCode(error);
  const key = code === undefined ? undefined : codexCredentialErrorMessageKey(code);
  showMessage(
    key === undefined
      ? errorMessageOrFallback(error, fallbackKey)
      : errorMessage(error, translate(key)),
    'error',
    error
  );
}

function loginFailureDetail({ code, message }: CodexLoginAttempt): string | undefined {
  if (!code) return message;
  const key = codexCredentialErrorMessageKey(code);
  const reason = key === undefined ? message : translate(key);
  const diagnostic = translate('errors.diagnosticCode', { value: code });
  return reason && reason !== code ? `${reason} ${diagnostic}` : diagnostic;
}

function errorMessageOrFallback(error: unknown, fallbackKey: string): string {
  return error instanceof Error ? errorMessage(error) : translate(fallbackKey);
}

function startCountdown(): void {
  countdownNow.value = Date.now();
  if (countdownTimer !== undefined) return;
  countdownTimer = setInterval(() => (countdownNow.value = Date.now()), 1000);
}

function stopCountdown(): void {
  if (countdownTimer !== undefined) clearInterval(countdownTimer);
  countdownTimer = undefined;
}

function transportFromChoice(value: TransportChoice): MarAgentResponsesTransport {
  if (value === 'WEBSOCKET') return { transport: 'WEBSOCKET' };
  return { transport: 'HTTP', httpVersion: value === 'HTTP_2' ? '2' : '1.1' };
}

function serviceTierLabel(model: ModelSummary): string {
  const tier = model.serviceTier ?? 'default';
  if (tier === 'default') return translate('marAgentModels.serviceTierDefault');
  if (tier === 'priority' || tier === 'fast') return translate('marAgentModels.serviceTierFast');
  if (tier === 'ultrafast') return translate('marAgentModels.serviceTierUltrafast');
  return tier;
}

function protocolLabel(model: ModelSummary): string {
  const protocol = modelProtocolChoice(model);
  return translate(
    protocol === 'CODEX'
      ? 'marAgentModels.protocolCodex'
      : protocol === 'CHATGPT'
        ? 'marAgentModels.chatgptCredential'
        : protocol === 'GROK'
          ? 'marAgentModels.grokProtocol'
          : protocol === 'OPENAI_RESPONSES'
            ? 'marAgentModels.protocolOpenAI'
            : 'marAgentModels.protocolAnthropic'
  );
}

function statusLabel(status: ModelSummary['lastTestStatus']): string {
  if (status === 'SUCCEEDED') return translate('marAgentModels.statusSucceeded');
  if (status === 'FAILED') return translate('marAgentModels.statusFailed');
  return translate('marAgentModels.statusUnverified');
}

function statusType(status: ModelSummary['lastTestStatus']): TagProps['type'] {
  return status === 'SUCCEEDED' ? 'success' : status === 'FAILED' ? 'danger' : 'info';
}

function statusDetail(model: ModelSummary): string {
  if (model.lastTestStatus !== 'FAILED') return statusLabel(model.lastTestStatus);
  return translate(
    model.lastTestCode === 'MAR_AGENT_MODEL_AUTH_FAILED'
      ? 'marAgentModels.testAuthFailed'
      : 'marAgentModels.testConnectionFailed'
  );
}

function modelTestValue(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function credentialStatusLabel(
  status: CodexCredentialSummary['status'],
  authorization?: CodexCredentialSummary['authorization']
): string {
  if (authorization === 'UNAUTHORIZED') return translate('marAgentModels.chatgptUnauthorized');
  if (status === 'ACTIVE') return translate('marAgentModels.codexStatusActive');
  if (status === 'DEGRADED') return translate('marAgentModels.codexStatusDegraded');
  return translate('marAgentModels.codexStatusReauth');
}

function credentialScopeLabel(ownership: CodexCredentialOwnership): string {
  return (
    props.credentialScopeLabel?.(ownership) ??
    translate('marAgentModels.codexCredentialScopePersonal')
  );
}

function credentialStatusType(
  status: CodexCredentialSummary['status'],
  authorization?: CodexCredentialSummary['authorization']
): TagProps['type'] {
  if (authorization === 'UNAUTHORIZED') return 'warning';
  return status === 'ACTIVE' ? 'success' : status === 'DEGRADED' ? 'warning' : 'danger';
}

function formatTimestamp(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : managementDateTime(value);
}

function subscriptionPeriodLabel(
  period: NonNullable<CodexCredentialUsage['subscription']>['period']
): string {
  if (period === 'WEEKLY') return translate('marAgentModels.grokUsagePeriodWeekly');
  if (period === 'MONTHLY') return translate('marAgentModels.grokUsagePeriodMonthly');
  return translate('marAgentModels.grokUsagePeriodUnknown');
}

function formatUsdCents(value: number | null): string {
  return value === null
    ? '—'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value / 100);
}

function formatUsagePercentage(value: number | null): string {
  return value === null ? '—' : `${value}%`;
}

function formatRemainingUsagePercentage(value: number | null): string {
  return value === null ? '—' : `${Number((100 - value).toFixed(2))}%`;
}

function formatUsageStatsTimeZone(value: string): string {
  const timezone = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'longOffset'
  })
    .formatToParts(new Date(`${value}T12:00:00.000Z`))
    .find((part) => part.type === 'timeZoneName')?.value;
  return timezone?.replace('GMT', 'UTC') ?? 'UTC';
}

function nodeLabel(node: NodeSummary): string {
  return node.displayName?.trim() || node.id;
}

function importStatusLabel(status: CodexModelImportResult['items'][number]['status']): string {
  return translate(`marAgentModels.codexImportStatus${status}`);
}

async function refreshModels() {
  await load(false);
  return models.value;
}

onMounted(() => {
  void (canManageModels.value ? load() : loadPersonalModels());
});
const lifetime = new AbortController();
onBeforeUnmount(() => {
  lifetime.abort();
  credentialLoadSequence += 1;
  modelDialogSequence += 1;
  modelTransportTest.dispose();
  credentialDetailSequence += 1;
  catalogInteraction.dispose();
  managedModels.dispose();
  userModels.dispose();
  credentialEditSequence += 1;
  draft.apiKey = '';
  draft.proxySelection = { kind: 'DIRECT' };
  Object.assign(credentialDraft, emptyCredentialDraft());
  loginPoller.dispose();
  stopCountdown();
});
</script>

<template>
  <section class="mar-management-page mar-agent-model-management">
    <MarTabs v-model="activeTab" class="management-tabs">
      <MarTabPane
        v-if="canManageModels"
        :label="translate('marAgentModels.modelsTab')"
        name="models"
      >
        <div class="mar-table-actions">
          <MarButton :icon="marIcon('refresh')" :disabled="loading || sorting" @click="load()">{{
            translate('marAgentModels.refresh')
          }}</MarButton>
          <MarButton v-if="writable && !sorting" :icon="marIcon('queue')" @click="startSorting">{{
            translate('marAgentModels.adjustOrder')
          }}</MarButton>
          <MarButton
            v-if="writable && sorting"
            type="primary"
            :icon="marIcon('check')"
            :loading="savingOrder"
            @click="saveOrder"
            >{{ translate('marAgentModels.saveOrder') }}</MarButton
          >
          <MarButton
            v-if="writable && sorting"
            :icon="marIcon('close')"
            :disabled="savingOrder"
            @click="cancelSorting"
            >{{ translate('marAgentModels.cancel') }}</MarButton
          >
          <MarButton
            v-if="writable && !sorting"
            type="primary"
            :icon="marIcon('plus')"
            @click="openCreate"
            >{{ translate('marAgentModels.add') }}</MarButton
          >
        </div>
        <MarTable
          :class="{ 'clickable-rows': !sorting }"
          :data="models"
          :aria-busy="loading"
          @row-click="openModelDetails"
        >
          <template v-if="loading" #loading
            ><span role="progressbar" :aria-label="translate('common.loading')"
              ><MarBusyIndicator class="mar-read-loading-indicator" /></span
          ></template>
          <MarTableColumn v-if="sorting" :label="translate('marAgentModels.order')" width="92">
            <template #default="{ row, $index }">
              <div
                class="order-handle"
                :class="{ 'is-dragging': draggedModelId === row.id }"
                :draggable="sorting"
                @dragstart="dragStart(row.id, $event)"
                @dragenter.prevent="dragOver(row.id)"
                @dragover.prevent
                @dragend="draggedModelId = undefined"
              >
                <MarIcon name="queue" /><span>{{ $index + 1 }}</span>
              </div>
            </template>
          </MarTableColumn>
          <MarTableColumn prop="name" :label="translate('marAgentModels.name')" min-width="150" />
          <MarTableColumn :label="translate('marAgentModels.protocol')" min-width="170">
            <template #default="{ row }">{{ protocolLabel(row) }}</template>
          </MarTableColumn>
          <MarTableColumn
            prop="modelId"
            :label="translate('marAgentModels.model')"
            min-width="150"
          />
          <MarTableColumn :label="translate('marAgentModels.availability')" width="110">
            <template #default="{ row }">
              <MarTag :type="row.enabled ? 'success' : 'info'" effect="plain">{{
                translate(row.enabled ? 'marAgentModels.enabled' : 'marAgentModels.disabled')
              }}</MarTag>
            </template>
          </MarTableColumn>
          <!-- Capability labels are read-only; the explicit reorder mode owns model priority. -->
          <MarTableColumn
            prop="conversationModel"
            :label="translate('marAgentModels.conversationModel')"
            width="130"
          >
            <template #default="{ row }">{{
              translate(
                row.conversationModel !== false ? 'marAgentModels.yes' : 'marAgentModels.no'
              )
            }}</template>
          </MarTableColumn>
          <MarTableColumn
            prop="subagentModel"
            :label="translate('marAgentModels.subagentModel')"
            min-width="150"
          >
            <template #default="{ row }">{{
              translate(row.subagentModel ? 'marAgentModels.yes' : 'marAgentModels.no')
            }}</template>
          </MarTableColumn>
          <MarTableColumn
            prop="unifiedCompact"
            :label="translate('marAgentModels.unifiedCompact')"
            min-width="150"
          >
            <template #default="{ row }">{{
              translate(row.unifiedCompact ? 'marAgentModels.yes' : 'marAgentModels.no')
            }}</template>
          </MarTableColumn>
          <slot name="model-access-column" />
          <MarTableColumn :label="translate('marAgentModels.status')" width="130">
            <template #default="{ row }">
              <MarTag
                :type="statusType(row.lastTestStatus)"
                effect="plain"
                v-tooltip="statusDetail(row)"
                >{{ statusLabel(row.lastTestStatus) }}</MarTag
              >
            </template>
          </MarTableColumn>
          <MarTableColumn v-if="!sorting" :label="translate('marAgentModels.actions')" width="450">
            <template #default="{ row }">
              <div class="mar-row-actions" @click.stop>
                <MarButton v-if="writable" link :icon="marIcon('edit')" @click="openEdit(row)">{{
                  translate('marAgentModels.edit')
                }}</MarButton>
                <MarButton
                  v-if="writable"
                  link
                  :icon="marIcon('copy')"
                  @click="openEdit(row, true)"
                  >{{ translate('marAgentModels.duplicate') }}</MarButton
                >
                <slot name="model-actions" :model="row" />
                <MarButton
                  link
                  :icon="marIcon('connection')"
                  :loading="testingIds.has(row.id)"
                  :disabled="!writable || testingIds.has(row.id)"
                  @click="openModelTest(row)"
                  >{{ translate('marAgentModels.test') }}</MarButton
                >
                <MarButton
                  v-if="writable"
                  link
                  type="danger"
                  :icon="marIcon('delete')"
                  @click="remove(row)"
                  >{{ translate('marAgentModels.remove') }}</MarButton
                >
              </div>
            </template>
          </MarTableColumn>
        </MarTable>
      </MarTabPane>
      <MarTabPane :label="translate('marAgentModels.codexCredentialsTab')" name="codexCredentials">
        <div class="mar-table-actions">
          <MarButton
            :icon="marIcon('refresh')"
            :disabled="credentialLoading"
            @click="loadCredentials()"
            >{{ translate('marAgentModels.refresh') }}</MarButton
          >
          <MarButton
            v-if="writable"
            type="primary"
            :icon="marIcon('plus')"
            @click="openCredentialLogin()"
            >{{ translate('marAgentModels.codexAddCredential') }}</MarButton
          >
        </div>
        <MarTable
          class="clickable-rows"
          :data="credentials"
          :aria-busy="credentialLoading"
          @row-click="openCredentialDetails"
        >
          <template v-if="credentialLoading" #loading
            ><span role="progressbar" :aria-label="translate('common.loading')"
              ><MarBusyIndicator class="mar-read-loading-indicator" /></span
          ></template>
          <MarTableColumn
            prop="name"
            :label="translate('marAgentModels.credentialName')"
            min-width="160"
          />
          <MarTableColumn :label="translate('marAgentModels.credentialType')" min-width="160">
            <template #default="{ row }">{{
              translate(
                row.type === 'CHATGPT_OAUTH'
                  ? 'marAgentModels.chatgptCredential'
                  : row.type === 'XAI_OAUTH'
                    ? 'marAgentModels.grokSubscriptionCredential'
                    : 'marAgentModels.codexLegacyCredential'
              )
            }}</template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.codexCredentialScope')" min-width="180">
            <template #default="{ row }">{{ credentialScopeLabel(row.ownership) }}</template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.status')" width="140">
            <template #default="{ row }">
              <MarTag :type="credentialStatusType(row.status, row.authorization)" effect="plain">{{
                credentialStatusLabel(row.status, row.authorization)
              }}</MarTag>
            </template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.codexAccount')" min-width="150">
            <template #default="{ row }">{{ row.accountId }}</template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.codexTokenExpiry')" min-width="180">
            <template #default="{ row }">{{ formatTimestamp(row.accessTokenExpiresAt) }}</template>
          </MarTableColumn>
          <MarTableColumn
            :label="translate('marAgentModels.chatgptEarliestRefresh')"
            min-width="180"
          >
            <template #default="{ row }">{{ formatTimestamp(row.earliestRefreshAt) }}</template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.actions')" width="350">
            <template #default="{ row }">
              <div class="mar-row-actions" @click.stop>
                <MarButton
                  v-if="writable"
                  link
                  :icon="marIcon('edit')"
                  :loading="credentialActionIs(row.id, 'EDIT')"
                  :disabled="credentialActionBusy(row.id)"
                  @click="openCredentialEdit(row)"
                >
                  {{ translate('marAgentModels.edit') }}
                </MarButton>
                <MarButton
                  v-if="writable"
                  link
                  :icon="marIcon('connection')"
                  :loading="credentialActionIs(row.id, 'TEST')"
                  :disabled="credentialActionBusy(row.id)"
                  @click="testCredential(row)"
                >
                  {{ translate('marAgentModels.test') }}
                </MarButton>
                <MarButton
                  v-if="writable"
                  link
                  type="danger"
                  :icon="marIcon('delete')"
                  :loading="credentialActionIs(row.id, 'REMOVE')"
                  :disabled="credentialActionBusy(row.id)"
                  @click="removeCredential(row)"
                >
                  {{ translate('marAgentModels.remove') }}
                </MarButton>
              </div>
            </template>
          </MarTableColumn>
        </MarTable>
      </MarTabPane>
      <MarTabPane
        v-if="canManageModels"
        :label="translate('marAgentModels.connectorsTab')"
        name="connectors"
      >
        <ConnectorManagement
          v-if="activeTab === 'connectors'"
          :request="request"
          :writable="writable"
          :ownership="connectorOwnership"
          :ownership-context="connectorContext"
          :ownership-rules="connectorOwnershipRules"
          :prepare-ownership="prepareConnector"
          :ownership-label="connectorOwnershipLabel"
        >
          <template #owner-picker>
            <slot name="connector-owner-picker" />
          </template>
          <template #actions="{ instance, template }">
            <slot name="connector-actions" :instance="instance" :template="template" />
          </template>
        </ConnectorManagement>
        <slot name="connector-extensions" />
      </MarTabPane>
      <MarTabPane
        v-if="canManageCompact !== false"
        :label="translate('promptCompletion.advanced')"
        name="compact"
      >
        <template v-if="activeTab === 'compact'">
          <h3>{{ translate('promptCompletion.compact') }}</h3>
          <ModelPreferenceForm
            kind="compact"
            :request="request"
            :writable="writable"
            :preferred-organization-id="compactPreferredOrganizationId"
          />
          <MarDivider />
          <h3>{{ translate('promptCompletion.title') }}</h3>
          <ModelPreferenceForm
            kind="prompt"
            :request="request"
            :writable="writable"
            :preferred-organization-id="compactPreferredOrganizationId"
          />
          <MarDivider />
          <h3>{{ translate('memory.modelTitle') }}</h3>
          <ModelPreferenceForm
            kind="memory"
            :request="request"
            :writable="writable"
            :preferred-organization-id="compactPreferredOrganizationId"
          />
        </template>
      </MarTabPane>
      <MarTabPane :label="translate('marAgentModels.personalOrderTab')" name="modelOrder">
        <p class="selection-rule">{{ translate('marAgentModels.personalOrderHint') }}</p>
        <div class="mar-table-actions">
          <MarButton
            :icon="marIcon('refresh')"
            :disabled="personalOrderLoading || personalSorting"
            @click="loadPersonalModels()"
            >{{ translate('marAgentModels.refresh') }}</MarButton
          >
          <MarButton
            v-if="writable && !personalSorting"
            :icon="marIcon('queue')"
            @click="startPersonalSorting"
            >{{ translate('marAgentModels.adjustPersonalOrder') }}</MarButton
          >
          <MarButton
            v-if="writable && personalSorting"
            type="primary"
            :icon="marIcon('check')"
            :loading="savingPersonalOrder"
            @click="savePersonalOrder"
            >{{ translate('marAgentModels.saveOrder') }}</MarButton
          >
          <MarButton
            v-if="writable && personalSorting"
            :icon="marIcon('close')"
            :disabled="savingPersonalOrder"
            @click="cancelPersonalSorting"
            >{{ translate('marAgentModels.cancel') }}</MarButton
          >
        </div>
        <MarTable :data="personalModels" :aria-busy="personalOrderLoading">
          <template v-if="personalOrderLoading" #loading
            ><span role="progressbar" :aria-label="translate('common.loading')"
              ><MarBusyIndicator class="mar-read-loading-indicator" /></span
          ></template>
          <MarTableColumn
            v-if="personalSorting"
            :label="translate('marAgentModels.order')"
            width="92"
          >
            <template #default="{ row, $index }">
              <div
                class="order-handle"
                :class="{ 'is-dragging': draggedPersonalModelId === row.id }"
                :draggable="personalSorting"
                @dragstart="personalDragStart(row.id, $event)"
                @dragenter.prevent="personalDragOver(row.id)"
                @dragover.prevent
                @dragend="draggedPersonalModelId = undefined"
              >
                <MarIcon name="queue" /><span>{{ $index + 1 }}</span>
              </div>
            </template>
          </MarTableColumn>
          <MarTableColumn prop="name" :label="translate('marAgentModels.name')" min-width="150" />
          <MarTableColumn :label="translate('marAgentModels.protocol')" min-width="170">
            <template #default="{ row }">{{ protocolLabel(row) }}</template>
          </MarTableColumn>
          <MarTableColumn
            prop="modelId"
            :label="translate('marAgentModels.model')"
            min-width="150"
          />
        </MarTable>
      </MarTabPane>
    </MarTabs>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="dialog"
      v-model="dialog"
      :doing="saving"
      :title="
        duplicatingId
          ? translate('marAgentModels.duplicate')
          : editingId
            ? translate('marAgentModels.edit')
            : translate('marAgentModels.add')
      "
      width="min(720px, calc(100vw - 32px))"
    >
      <MarForm
        ref="formRef"
        scroll-to-error
        :model="modelFormModel"
        :disabled="saving || !writable"
        :rules="{ ...modelOwnershipRules, ...rules }"
        label-position="top"
      >
        <slot name="model-ownership" :editing="editingId !== undefined" />
        <p v-if="duplicatingId" class="mar-form-hint">
          {{ translate('marAgentModels.duplicateHint') }}
        </p>
        <div class="model-grid mar-ui-form-grid">
          <MarFormItem :label="translate('marAgentModels.name')" prop="name">
            <MarInput v-model="draft.name" />
          </MarFormItem>
          <MarFormItem :label="translate('marAgentModels.protocol')" prop="protocol">
            <MarSelect
              :model-value="draft.protocol"
              @change="changeProtocol"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption :label="translate('marAgentModels.protocolCodex')" value="CODEX" />
              <MarOption :label="translate('marAgentModels.chatgptCredential')" value="CHATGPT" />
              <MarOption :label="translate('marAgentModels.grokProtocol')" value="GROK" />
              <MarOption
                :label="translate('marAgentModels.protocolAnthropic')"
                value="ANTHROPIC_MESSAGES"
              />
              <MarOption
                :label="translate('marAgentModels.protocolOpenAI')"
                value="OPENAI_RESPONSES"
              />
            </MarSelect>
          </MarFormItem>
        </div>
        <MarFormItem
          v-if="!isOAuthProtocol(draft.protocol)"
          :label="translate('marAgentModels.url')"
          prop="baseUrl"
        >
          <MarInput v-model="draft.baseUrl" />
        </MarFormItem>
        <MarFormItem
          v-if="isOAuthProtocol(draft.protocol)"
          :label="translate('marAgentModels.codexCredential')"
          prop="credentialId"
        >
          <MarSelect
            v-model="draft.credentialId"
            filterable
            :placeholder="
              canKeepCredential
                ? translate('marAgentModels.credentialKeepHint')
                : translate('marAgentModels.credentialSelect')
            "
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="credential in availableModelCredentials"
              :key="credential.id"
              :label="credential.name"
              :value="credential.id"
            />
          </MarSelect>
        </MarFormItem>
        <MarFormItem v-else :label="translate('marAgentModels.key')" prop="apiKey">
          <MarInput
            v-model="draft.apiKey"
            type="password"
            show-password
            :password-toggle-label="translate('marAgentModels.showPassword')"
            :placeholder="canKeepCredential ? translate('marAgentModels.keyHint') : ''"
            ><template #password-icon="{ visible }"
              ><MarIcon :name="visible ? 'view' : 'view-off'" /></template
          ></MarInput>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.codexProxy')" prop="proxySelection">
          <NetworkProxyField
            v-if="!isOAuthProtocol(draft.protocol)"
            v-model="draft.proxySelection"
            :request="request"
            :ownership="modelProxyOwnership"
          />
          <p v-else class="mar-form-hint">
            {{ translate('marAgentModels.modelProxyCredentialHint') }}
          </p>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.model')" prop="modelId">
          <MarInput v-model="draft.modelId" maxlength="256" />
        </MarFormItem>
        <div class="model-grid mar-ui-form-grid">
          <MarFormItem :label="translate('marAgentModels.context')">
            <MarInputNumber
              v-model="draft.contextWindowTokens"
              :aria-label="translate('marAgentModels.context')"
              :min="1"
              ><template #decrease-icon><MarIcon name="subtract" /></template
              ><template #increase-icon><MarIcon name="plus" /></template
            ></MarInputNumber>
          </MarFormItem>
          <MarFormItem :label="translate('marAgentModels.output')" prop="maxOutputTokens">
            <MarInputNumber
              v-model="draft.maxOutputTokens"
              :aria-label="translate('marAgentModels.output')"
              :min="1"
              ><template #decrease-icon><MarIcon name="subtract" /></template
              ><template #increase-icon><MarIcon name="plus" /></template
            ></MarInputNumber>
          </MarFormItem>
        </div>
        <MarFormItem
          v-if="draft.protocol !== 'ANTHROPIC_MESSAGES'"
          :label="translate('marAgentModels.transport')"
        >
          <MarSelect
            v-model="responsesTransportChoice"
            :aria-describedby="`${hintPrefix}-transport`"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption :label="translate('marAgentModels.transportWebSocket')" value="WEBSOCKET" />
            <MarOption
              v-if="draft.protocol !== 'GROK'"
              :label="translate('marAgentModels.transportHttp2')"
              value="HTTP_2"
            />
            <MarOption :label="translate('marAgentModels.transportHttp1')" value="HTTP_1_1" />
          </MarSelect>
          <p :id="`${hintPrefix}-transport`" class="mar-form-hint">
            {{ translate('marAgentModels.transportStoreHint') }}
          </p>
        </MarFormItem>
        <MarFormItem
          v-if="isOAuthProtocol(draft.protocol) && draft.protocol !== 'GROK'"
          :label="translate('marAgentModels.serviceTier')"
        >
          <MarSelect
            v-model="draft.serviceTier"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption :label="translate('marAgentModels.serviceTierDefault')" value="default" />
            <MarOption :label="translate('marAgentModels.serviceTierFast')" value="priority" />
            <MarOption
              :label="translate('marAgentModels.serviceTierUltrafast')"
              value="ultrafast"
            />
          </MarSelect>
        </MarFormItem>
        <MarFormItem class="model-enabled" :label="translate('marAgentModels.enabled')">
          <MarSwitch v-model="draft.enabled" />
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.contextGc')" prop="contextGcMode">
          <MarSelect
            v-model="draft.contextGcMode"
            :aria-label="translate('marAgentModels.contextGc')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption :label="translate('marAgentModels.contextGcOff')" value="off" />
            <MarOption :label="translate('marAgentModels.contextGcAuto')" value="auto" />
          </MarSelect>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.inputTypes')" prop="inputCapabilities">
          <div class="model-input-types">
            <MarCheckbox :model-value="true" disabled>{{
              translate('marAgentModels.text')
            }}</MarCheckbox>
            <MarCheckbox
              v-for="cap in inputOptions"
              :key="cap"
              :model-value="draft.inputCapabilities.includes(cap)"
              @change="(value) => toggleInput(cap, Boolean(value))"
              >{{
                translate(
                  cap === 'IMAGE'
                    ? 'marAgentModels.image'
                    : cap === 'AUDIO'
                      ? 'marAgentModels.audio'
                      : 'marAgentModels.video'
                )
              }}</MarCheckbox
            >
            <MarCheckbox
              v-if="
                effectiveProtocol === 'OPENAI_RESPONSES' &&
                draft.inputCapabilities.includes('VIDEO')
              "
              :model-value="draft.responsesNativeVideo"
              @change="
                (value) => {
                  draft.responsesNativeVideo = Boolean(value);
                  formRef?.clearValidate('inputCapabilities');
                }
              "
              >{{ translate('marAgentModels.nativeVideo') }}</MarCheckbox
            >
          </div>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.capabilities')">
          <div class="model-capabilities">
            <MarCheckbox v-model="draft.conversationModel">{{
              translate('marAgentModels.conversationModel')
            }}</MarCheckbox>
            <MarCheckbox v-model="draft.subagentModel">{{
              translate('marAgentModels.subagentModel')
            }}</MarCheckbox>
            <MarCheckbox v-model="draft.unifiedCompact">{{
              translate('marAgentModels.unifiedCompact')
            }}</MarCheckbox>
            <MarCheckbox v-model="draft.titleGeneration">{{
              translate('marAgentModels.titleGeneration')
            }}</MarCheckbox>
            <MarCheckbox v-model="draft.codeMode">{{
              translate('marAgentModels.codeMode')
            }}</MarCheckbox>
            <MarCheckbox v-model="draft.useResourceUrl">{{
              translate('marAgentModels.useResourceUrl')
            }}</MarCheckbox>
            <MarCheckbox
              v-model="draft.hostedWebSearch"
              :disabled="draft.protocol === 'ANTHROPIC_MESSAGES' ? true : undefined"
              >{{ translate('marAgentModels.webSearch') }}</MarCheckbox
            >
            <MarCheckbox
              v-model="draft.responsesPreviousResponseId"
              :disabled="draft.protocol === 'ANTHROPIC_MESSAGES' ? true : undefined"
              >{{ translate('marAgentModels.responsesContinuation') }}</MarCheckbox
            >
          </div>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.reasoningEfforts')">
          <MarCheckboxGroup
            v-model="draft.reasoningEfforts"
            :aria-label="translate('marAgentModels.reasoningEfforts')"
          >
            <MarCheckbox
              v-for="effort in marAgentReasoningEffortOptions"
              :key="effort"
              :label="effort"
              :value="effort"
            >
              {{ effort }}
            </MarCheckbox>
          </MarCheckboxGroup>
        </MarFormItem>
        <MarFormItem
          :label="translate('marAgentModels.defaultReasoningEffort')"
          prop="defaultReasoningEffort"
        >
          <MarSelect
            v-model="draft.defaultReasoningEffort"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="effort in defaultReasoningEffortOptions"
              :key="effort"
              :label="effort"
              :value="effort"
            />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <template #footer>
        <MarButton :disabled="saving" @click="dialog = false">{{
          translate('marAgentModels.cancel')
        }}</MarButton>
        <MarButton type="primary" :loading="saving" :disabled="!writable" @click="save">{{
          translate('marAgentModels.save')
        }}</MarButton>
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="modelTestDialog && modelTestModel"
      v-model="modelTestDialog"
      :title="translate('marAgentModels.modelTestTitle')"
      width="min(520px, calc(100vw - 32px))"
    >
      <p class="dialog-summary">{{ translate('marAgentModels.modelTestSummary') }}</p>
      <MarForm label-position="top">
        <MarFormItem :label="translate('marAgentModels.name')">
          <MarInput :model-value="modelTestModel.name" disabled />
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.modelTestNode')">
          <MarSelect
            v-model="modelTestNodeId"
            :placeholder="translate('marAgentModels.modelTestNodeRequired')"
            filterable
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="node in eligibleTestNodes"
              :key="node.id"
              :label="nodeLabel(node)"
              :value="node.id"
            />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <section v-if="modelTestResult" class="model-test-result" aria-live="polite">
        <h3>{{ translate('marAgentModels.modelTestResultTitle') }}</h3>
        <div class="model-test-result-heading">
          <MarTag :type="modelTestResult.success ? 'success' : 'danger'">
            {{
              translate(
                modelTestResult.success
                  ? 'marAgentModels.modelTestSuccess'
                  : 'marAgentModels.modelTestFailure'
              )
            }}
          </MarTag>
        </div>
        <MarDescriptions :column="1" border>
          <MarDescriptionsItem :label="translate('marAgentModels.modelTestCode')">
            {{ modelTestValue(modelTestResult.code) }}
          </MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.modelTestHttpStatus')">
            {{ modelTestValue(modelTestResult.httpStatus) }}
          </MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.modelTestMessage')">
            {{ modelTestValue(modelTestResult.message) }}
          </MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.modelTestServerRequestId')">
            {{ modelTestValue(modelTestResult.requestId) }}
          </MarDescriptionsItem>
        </MarDescriptions>
        <template v-if="!modelTestResult.success && modelTestResult.response">
          <MarDescriptions class="model-test-response-details" :column="1" border>
            <MarDescriptionsItem :label="translate('marAgentModels.modelTestUpstreamRequestId')">
              {{ modelTestValue(modelTestResult.response.requestId) }}
            </MarDescriptionsItem>
            <MarDescriptionsItem :label="translate('marAgentModels.modelTestContentType')">
              {{ modelTestValue(modelTestResult.response.contentType) }}
            </MarDescriptionsItem>
            <MarDescriptionsItem :label="translate('marAgentModels.modelTestRetryAfter')">
              {{ modelTestValue(modelTestResult.response.retryAfter) }}
            </MarDescriptionsItem>
          </MarDescriptions>
          <div class="model-test-response-body-label">
            {{ translate('marAgentModels.modelTestResponseBody') }}
          </div>
          <MarInput
            class="model-test-response-body"
            type="textarea"
            readonly
            :model-value="modelTestResult.response.body"
            :autosize="{ minRows: 3, maxRows: 12 }"
          />
          <p v-if="modelTestResult.response.bodyTruncated" class="mar-form-hint">
            {{ translate('marAgentModels.modelTestResponseBodyTruncated') }}
          </p>
        </template>
      </section>
      <template #footer>
        <MarButton @click="modelTestDialog = false">{{
          translate('marAgentModels.cancel')
        }}</MarButton>
        <MarButton
          type="primary"
          :disabled="!modelTestNodeId"
          :loading="testingIds.has(modelTestModel.id)"
          @click="test(modelTestModel)"
          >{{ translate('marAgentModels.test') }}</MarButton
        >
      </template>
    </MarDialog>

    <slot name="model-extensions" :refresh="refreshModels" />
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="credentialDialog"
      v-model="credentialDialog"
      :doing="credentialSaving"
      :title="
        credentialEditId
          ? translate('marAgentModels.codexEditCredentialTitle')
          : credentialDraft.targetCredentialId
            ? translate('marAgentModels.codexReloginTitle')
            : translate('marAgentModels.codexAddCredential')
      "
      width="min(620px, calc(100vw - 32px))"
      @closed="resetCredentialDialog"
    >
      <MarForm
        ref="credentialFormRef"
        :disabled="credentialSaving"
        scroll-to-error
        :model="{ ...credentialContext, ...credentialDraft }"
        :rules="{ ...credentialOwnershipRules, ...credentialRules }"
        label-position="top"
      >
        <MarFormItem :label="translate('marAgentModels.credentialType')">
          <MarSelect
            v-model="credentialDraft.type"
            :disabled="
              credentialEditId !== undefined || credentialDraft.targetCredentialId !== undefined
            "
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              value="CODEX_OAUTH"
              :label="translate('marAgentModels.codexLegacyCredential')"
            />
            <MarOption
              value="CHATGPT_OAUTH"
              :label="translate('marAgentModels.chatgptCredential')"
            />
            <MarOption
              value="XAI_OAUTH"
              :label="translate('marAgentModels.grokSubscriptionCredential')"
            />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="credentialDraft.type === 'CHATGPT_OAUTH' && credentialEditId === undefined"
          :label="translate('marAgentModels.chatgptLocalNode')"
          prop="nodeId"
        >
          <MarSelect
            v-model="credentialDraft.nodeId"
            :aria-describedby="`${hintPrefix}-node`"
            filterable
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="node in eligibleLoginNodes"
              :key="node.id"
              :value="node.id"
              :label="node.displayName ?? node.registeredAddress"
            />
          </MarSelect>
          <span :id="`${hintPrefix}-node`" class="mar-form-hint">{{
            translate('marAgentModels.chatgptLocalNodeHint')
          }}</span>
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.credentialName')" prop="name">
          <MarInput v-model="credentialDraft.name" />
        </MarFormItem>
        <slot name="credential-ownership">
          <MarFormItem :label="translate('marAgentModels.codexCredentialScope')">
            <MarSelect
              model-value="PERSONAL"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                value="PERSONAL"
                :label="translate('marAgentModels.codexCredentialScopePersonal')"
            /></MarSelect>
          </MarFormItem>
        </slot>
        <p v-if="credentialDraft.type === 'XAI_OAUTH'" class="dialog-summary">
          {{ translate('marAgentModels.grokExperimentalHint') }}
        </p>
        <MarFormItem :label="translate('marAgentModels.codexProxy')" prop="proxySelection">
          <NetworkProxyField
            v-model="credentialDraft.proxySelection"
            :request="request"
            :ownership="credentialProxyOwnership"
          />
        </MarFormItem>
      </MarForm>
      <template #footer>
        <MarButton :disabled="credentialSaving" @click="credentialDialog = false">{{
          translate('marAgentModels.cancel')
        }}</MarButton>
        <MarButton type="primary" :loading="credentialSaving" @click="submitCredentialLogin">{{
          translate(
            credentialEditId
              ? 'marAgentModels.save'
              : credentialDraft.type === 'CHATGPT_OAUTH'
                ? 'marAgentModels.chatgptStartLogin'
                : 'marAgentModels.codexStartLogin'
          )
        }}</MarButton>
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="loginAttemptDialog && loginAttempt"
      v-model="loginAttemptDialog"
      :title="
        translate(
          loginAttempt.type === 'CHATGPT_OAUTH'
            ? 'marAgentModels.chatgptLoginTitle'
            : loginAttempt.type === 'XAI_OAUTH'
              ? 'marAgentModels.grokLoginTitle'
              : 'marAgentModels.codexDeviceLoginTitle'
        )
      "
      width="min(560px, calc(100vw - 32px))"
      :show-close="loginAttempt.status !== 'PENDING'"
      :close-on-click-modal="false"
      :close-on-press-escape="loginAttempt.status !== 'PENDING'"
    >
      <template v-if="loginAttempt.status === 'PENDING'">
        <p class="dialog-summary">
          {{
            translate(
              loginAttempt.type === 'CHATGPT_OAUTH'
                ? 'marAgentModels.chatgptLoginHint'
                : loginAttempt.type === 'XAI_OAUTH'
                  ? 'marAgentModels.grokDeviceLoginSummary'
                  : 'marAgentModels.codexDeviceLoginSummary'
            )
          }}
        </p>
        <div v-if="loginAttempt.userCode" class="device-login-code">
          {{ loginAttempt.userCode }}
        </div>
        <MarLink
          :href="loginAttempt.verificationUri"
          :underline="false"
          target="_blank"
          type="primary"
        >
          {{ loginAttempt.verificationUri }}
        </MarLink>
        <p class="mar-form-hint">
          {{
            translate(
              loginAttempt.type === 'CHATGPT_OAUTH'
                ? 'marAgentModels.chatgptLoginExpires'
                : loginAttempt.type === 'XAI_OAUTH'
                  ? 'marAgentModels.grokDeviceLoginExpires'
                  : 'marAgentModels.codexDeviceLoginExpires',
              { seconds: loginAttemptSeconds }
            )
          }}
        </p>
      </template>
      <MarResult
        v-else-if="loginAttempt.status === 'SUCCEEDED'"
        role="status"
        icon="success"
        :title="translate('marAgentModels.codexLoginSucceeded')"
        ><template #icon
          ><MarIcon
            name="success"
            size="64"
            style="color: var(--mar-color-success-text)" /></template
      ></MarResult>
      <MarResult
        v-else
        role="alert"
        icon="error"
        :title="translate('marAgentModels.codexLoginFailed')"
        :sub-title="loginFailureDetail(loginAttempt)"
        ><template #icon
          ><MarIcon name="error" size="64" style="color: var(--mar-color-danger-text)" /></template
      ></MarResult>
      <template #footer>
        <template v-if="loginAttempt.status === 'PENDING'">
          <MarButton
            :icon="marIcon('refresh')"
            :loading="loginAttemptRefreshing"
            @click="refreshLoginAttempt"
            >{{ translate('marAgentModels.codexRefreshLoginStatus') }}</MarButton
          >
          <MarButton @click="cancelLoginAttempt">{{
            translate('marAgentModels.cancel')
          }}</MarButton>
        </template>
        <MarButton v-else @click="loginAttemptDialog = false">{{
          translate('marAgentModels.close')
        }}</MarButton>
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="modelDetailOpen && selectedModelDetail"
      v-model="modelDetailOpen"
      :title="translate('marAgentModels.details')"
      width="min(720px, calc(100vw - 32px))"
    >
      <MarDescriptions class="mar-detail-descriptions" :column="1" border>
        <MarDescriptionsItem :label="translate('marAgentModels.modelConfigurationId')">
          <code>{{ selectedModelDetail.id }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.name')">{{
          selectedModelDetail.name
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.protocol')">{{
          protocolLabel(selectedModelDetail)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.model')">{{
          selectedModelDetail.modelId
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.url')">
          <code class="model-detail-url">{{ selectedModelDetail.baseUrl }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.availability')">
          <MarTag :type="selectedModelDetail.enabled ? 'success' : 'info'" effect="plain">{{
            translate(
              selectedModelDetail.enabled ? 'marAgentModels.enabled' : 'marAgentModels.disabled'
            )
          }}</MarTag>
        </MarDescriptionsItem>
        <slot name="model-access-details" :model="selectedModelDetail" />
        <MarDescriptionsItem :label="translate('marAgentModels.status')">
          <MarTag :type="statusType(selectedModelDetail.lastTestStatus)" effect="plain">{{
            statusLabel(selectedModelDetail.lastTestStatus)
          }}</MarTag>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.context')">{{
          selectedModelDetail.contextWindowTokens
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.output')">{{
          selectedModelDetail.maxOutputTokens
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.defaultReasoningEffort')">{{
          selectedModelDetail.defaultReasoningEffort
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.conversationModel')">{{
          translate(
            selectedModelDetail.conversationModel !== false
              ? 'marAgentModels.yes'
              : 'marAgentModels.no'
          )
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.subagentModel')">{{
          translate(selectedModelDetail.subagentModel ? 'marAgentModels.yes' : 'marAgentModels.no')
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.unifiedCompact')">{{
          translate(selectedModelDetail.unifiedCompact ? 'marAgentModels.yes' : 'marAgentModels.no')
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.titleGeneration')">{{
          translate(
            selectedModelDetail.titleGeneration ? 'marAgentModels.yes' : 'marAgentModels.no'
          )
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.codeMode')">{{
          translate(selectedModelDetail.codeMode ? 'marAgentModels.yes' : 'marAgentModels.no')
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="
            selectedModelDetail.credentialType === 'CREDENTIAL_REF' &&
            modelProtocolChoice(selectedModelDetail) !== 'GROK'
          "
          :label="translate('marAgentModels.serviceTier')"
          >{{ serviceTierLabel(selectedModelDetail) }}</MarDescriptionsItem
        >
      </MarDescriptions>
      <template #footer>
        <MarButton @click="modelDetailOpen = false">{{ translate('common.close') }}</MarButton>
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="credentialDetailOpen"
      v-model="credentialDetailOpen"
      :title="translate('marAgentModels.codexCredentialDetails')"
      width="min(720px, calc(100vw - 32px))"
    >
      <div v-mar-loading:region="credentialDetailLoading">
        <MarDescriptions v-if="selectedCredentialDetails" :column="1" border>
          <MarDescriptionsItem :label="translate('marAgentModels.codexCredentialId')">
            <code>{{ selectedCredentialDetails.credential.id }}</code>
          </MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.credentialName')">{{
            selectedCredentialDetails.credential.name
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexCredentialScope')">{{
            credentialScopeLabel(selectedCredentialDetails.credential.ownership)
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.status')">{{
            credentialStatusLabel(
              selectedCredentialDetails.credential.status,
              selectedCredentialDetails.credential.authorization
            )
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexAccount')">{{
            selectedCredentialDetails.credential.accountId
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexTokenExpiry')">{{
            formatTimestamp(selectedCredentialDetails.credential.accessTokenExpiresAt)
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.chatgptEarliestRefresh')">{{
            formatTimestamp(selectedCredentialDetails.credential.earliestRefreshAt)
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexLastRefresh')">{{
            formatTimestamp(selectedCredentialDetails.credential.lastRefreshAt)
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexLastChecked')">{{
            formatTimestamp(selectedCredentialDetails.credential.lastCheckedAt)
          }}</MarDescriptionsItem>
          <MarDescriptionsItem :label="translate('marAgentModels.codexProxy')">
            <code class="credential-proxy-url">{{
              selectedCredentialDetails.networkProxy
                ? selectedCredentialDetails.networkProxy.status === 'AVAILABLE'
                  ? selectedCredentialDetails.networkProxy.name
                  : translate(
                      'errors.NETWORK_PROXY_' + selectedCredentialDetails.networkProxy.status
                    )
                : (selectedCredentialDetails.socks5Url ??
                  translate('marAgentModels.networkProxyDirect'))
            }}</code>
          </MarDescriptionsItem>
        </MarDescriptions>
        <section
          v-if="
            selectedCredentialUsage && selectedCredentialDetails?.credential.type === 'XAI_OAUTH'
          "
          class="credential-usage"
        >
          <h3>{{ translate('marAgentModels.grokUsageTitle') }}</h3>
          <div class="credential-usage-summary">
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsagePercentage') }}</span>
              <strong>{{
                formatUsagePercentage(selectedCredentialUsage.subscription?.usedPercentage ?? null)
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsageRemainingPercentage') }}</span>
              <strong>{{
                formatRemainingUsagePercentage(
                  selectedCredentialUsage.subscription?.usedPercentage ?? null
                )
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsagePeriod') }}</span>
              <strong>{{
                selectedCredentialUsage.subscription
                  ? subscriptionPeriodLabel(selectedCredentialUsage.subscription.period)
                  : '—'
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsageResetsAt') }}</span>
              <strong>{{
                formatTimestamp(selectedCredentialUsage.subscription?.resetsAt ?? null)
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsagePrepaidBalance') }}</span>
              <strong>{{
                formatUsdCents(selectedCredentialUsage.subscription?.prepaidBalanceCents ?? null)
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.grokUsageQueriedAt') }}</span>
              <strong>{{ formatTimestamp(selectedCredentialUsage.fetchedAt) }}</strong>
            </div>
          </div>
        </section>
        <section v-else-if="selectedCredentialUsage" class="credential-usage">
          <h3>{{ translate('marAgentModels.codexUsageTitle') }}</h3>
          <div class="credential-usage-summary">
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.codexUsageLifetimeTokens') }}</span>
              <strong>{{
                codexUsageTokenCountLabel(selectedCredentialUsage.profile.lifetimeTokens)
              }}</strong>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.codexUsageCurrentDayTokens') }}</span>
              <strong>{{
                codexUsageTokenCountLabel(selectedCredentialUsage.profile.currentDayTokens)
              }}</strong>
              <small v-if="selectedCredentialUsage.profile.statsAsOf" class="credential-usage-date">
                {{
                  translate('marAgentModels.codexUsageStatsAsOf', {
                    value: selectedCredentialUsage.profile.statsAsOf,
                    timezone: formatUsageStatsTimeZone(selectedCredentialUsage.profile.statsAsOf)
                  })
                }}
              </small>
            </div>
            <div class="credential-usage-metric">
              <span>{{ translate('marAgentModels.codexUsageLastSevenDaysTokens') }}</span>
              <strong>{{
                codexUsageTokenCountLabel(selectedCredentialUsage.profile.lastSevenDaysTokens)
              }}</strong>
            </div>
          </div>
          <h4>{{ translate('marAgentModels.codexUsageLimitsTitle') }}</h4>
          <MarDescriptions :column="1" border>
            <MarDescriptionsItem
              v-for="(window, index) in selectedCredentialUsage.windows"
              :key="`${window.id}-${index}`"
              :label="runnerUsageWindowLabel(window)"
            >
              <div class="credential-usage-window">
                <strong>{{
                  translate('marAgentModels.codexUsageUsed', {
                    percentage: window.usedPercentage
                  })
                }}</strong>
                <span>{{
                  translate('marAgentModels.codexUsageResetsAt', {
                    value: formatTimestamp(window.resetsAt)
                  })
                }}</span>
              </div>
            </MarDescriptionsItem>
            <MarDescriptionsItem :label="translate('marAgentModels.codexUsageQueriedAt')">
              {{ formatTimestamp(selectedCredentialUsage.fetchedAt) }}
            </MarDescriptionsItem>
          </MarDescriptions>
        </section>
      </div>
      <template #footer>
        <div v-if="selectedCredentialDetails" class="credential-detail-actions">
          <ChatGPTManageUsageButton
            v-if="selectedCredentialDetails.credential.type === 'CHATGPT_OAUTH'"
          />
          <MarButton
            v-if="
              selectedCredentialDetails.credential.type === 'CODEX_OAUTH' ||
              selectedCredentialDetails.credential.type === 'XAI_OAUTH'
            "
            :icon="marIcon('info')"
            :loading="credentialUsageLoading"
            @click="loadCredentialUsage(selectedCredentialDetails.credential.id)"
            >{{ translate('marAgentModels.codexQueryUsage') }}</MarButton
          >
          <template v-if="writable">
            <MarButton
              :icon="marIcon('refresh')"
              :loading="credentialActionIs(selectedCredentialDetails.credential.id, 'REFRESH')"
              :disabled="credentialActionBusy(selectedCredentialDetails.credential.id)"
              @click="refreshCredential(selectedCredentialDetails.credential)"
              >{{ translate('marAgentModels.codexRefresh') }}</MarButton
            >
            <MarButton
              :icon="marIcon('key')"
              @click="openCredentialLogin(selectedCredentialDetails.credential)"
              >{{ translate('marAgentModels.codexRelogin') }}</MarButton
            >
            <MarButton
              v-if="canManageModels"
              :icon="marIcon('plus')"
              @click="openCatalog(selectedCredentialDetails.credential)"
              >{{ translate('marAgentModels.codexLoadCatalog') }}</MarButton
            >
          </template>
        </div>
        <MarButton @click="credentialDetailOpen = false">{{
          translate('marAgentModels.close')
        }}</MarButton>
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="catalogDialog"
      v-model="catalogDialog"
      :doing="catalogImporting"
      :title="translate('marAgentModels.codexCatalogTitle')"
      width="min(1180px, calc(100vw - 32px))"
    >
      <p v-if="catalogCredential" class="dialog-summary">
        {{ translate('marAgentModels.codexCatalogSummary', { name: catalogCredential.name }) }}
      </p>
      <MarForm
        ref="catalogFormRef"
        scroll-to-error
        :model="catalogContext ?? {}"
        :rules="catalogOwnershipRules"
        label-position="top"
      >
        <slot name="catalog-ownership" />
      </MarForm>
      <div v-mar-loading:region="catalogLoading" class="catalog-table-wrap">
        <MarTable :data="catalogRows" row-key="upstreamModelId">
          <MarTableColumn :label="translate('marAgentModels.select')" width="80">
            <template #default="{ row }">
              <MarCheckbox v-model="row.selected" :aria-label="row.upstreamModelId" />
            </template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.model')" min-width="220">
            <template #default="{ row }">
              <span class="catalog-model-name">{{ row.displayName }}</span>
              <code class="catalog-model-id">{{ row.upstreamModelId }}</code>
              <div class="catalog-reasoning">
                <span class="catalog-reasoning-label">{{
                  translate('marAgentModels.codexCatalogReasoningSupported')
                }}</span>
                <span>{{ row.reasoningEfforts.join(', ') || '—' }}</span>
              </div>
              <div class="catalog-reasoning">
                <span class="catalog-reasoning-label">{{
                  translate('marAgentModels.codexCatalogReasoningDefault')
                }}</span>
                <span>{{ row.defaultReasoningEffort }}</span>
              </div>
              <div class="catalog-reasoning">
                <span class="catalog-reasoning-label">{{
                  translate('marAgentModels.codexCatalogReasoningUnsupported')
                }}</span>
                <span>{{ row.unsupportedReasoningEfforts.join(', ') || '—' }}</span>
              </div>
              <MarAlert
                v-if="row.warnings.length"
                :title="translate('marAgentModels.codexCatalogWarning')"
                type="warning"
                :closable="false"
              />
            </template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.name')" min-width="180">
            <template #default="{ row }"
              ><MarInput v-model="row.name" :disabled="!row.selected"
            /></template>
          </MarTableColumn>
          <MarTableColumn :label="translate('marAgentModels.context')" min-width="150">
            <template #default="{ row }">
              <MarInputNumber
                v-if="row.requiredInputs.includes('contextWindowTokens')"
                v-model="row.contextWindowTokens"
                :min="1"
                :disabled="!row.selected"
                ><template #decrease-icon><MarIcon name="subtract" /></template
                ><template #increase-icon><MarIcon name="plus" /></template
              ></MarInputNumber>
              <span v-else>{{ row.contextWindowTokens }}</span>
            </template>
          </MarTableColumn>
        </MarTable>
      </div>
      <template #footer>
        <span class="dialog-footer-summary">{{
          translate('marAgentModels.codexCatalogSelected', { count: selectedCatalogCount })
        }}</span>
        <MarButton :disabled="catalogImporting" @click="catalogDialog = false">{{
          translate('marAgentModels.cancel')
        }}</MarButton>
        <MarButton
          type="primary"
          :disabled="selectedCatalogCount === 0"
          :loading="catalogImporting"
          @click="importCatalogModels"
          >{{ translate('marAgentModels.codexImport') }}</MarButton
        >
      </template>
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="importResultDialog"
      v-model="importResultDialog"
      :title="translate('marAgentModels.codexImportResultTitle')"
      width="min(640px, calc(100vw - 32px))"
    >
      <MarTable :data="importResult?.items ?? []">
        <MarTableColumn
          prop="upstreamModelId"
          :label="translate('marAgentModels.model')"
          min-width="220"
        />
        <MarTableColumn :label="translate('marAgentModels.status')" width="140">
          <template #default="{ row }">{{ importStatusLabel(row.status) }}</template>
        </MarTableColumn>
        <MarTableColumn
          prop="code"
          :label="translate('marAgentModels.resultCode')"
          min-width="180"
        />
      </MarTable>
      <template #footer>
        <MarButton @click="importResultDialog = false">{{
          translate('marAgentModels.close')
        }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.mar-agent-model-management .selection-rule {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  margin: 0 0 12px;
}
.mar-table-actions {
  margin-bottom: 16px;
}
.mar-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.model-detail-url {
  overflow-wrap: anywhere;
}
.model-grid {
  grid-template-columns: 1fr 1fr;
  column-gap: 16px;
}
.dialog-summary {
  margin: 0 0 16px;
  color: var(--mar-text-secondary);
  line-height: 1.6;
}
.model-test-result {
  margin-top: 20px;
}
.model-test-result h3 {
  margin: 0 0 10px;
  font-size: var(--mar-font-size-title);
}
.model-test-result-heading {
  margin-bottom: 12px;
}
.model-test-response-details {
  margin-top: 12px;
}
.model-test-response-body-label {
  margin: 16px 0 6px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.model-test-response-body :deep(textarea) {
  font-family: inherit;
  overflow-wrap: anywhere;
}
.device-login-code {
  width: fit-content;
  margin: 18px 0 12px;
  padding: 12px 18px;
  border: 1px solid var(--mar-border-subtle);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-fill-subtle);
  color: var(--mar-text-primary);
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-display);
  font-weight: 600;
  letter-spacing: 0.12em;
}
.catalog-table-wrap {
  min-height: 180px;
  overflow-x: auto;
}
.catalog-model-name {
  color: var(--mar-text-primary);
  font-weight: 400;
}
.catalog-model-id {
  display: block;
  margin-top: 4px;
  color: var(--mar-text-secondary);
  overflow-wrap: anywhere;
}
.catalog-reasoning {
  display: grid;
  grid-template-columns: minmax(120px, auto) 1fr;
  gap: 8px;
  margin-top: 8px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.45;
}
.catalog-reasoning-label {
  color: var(--mar-text-secondary);
}
.dialog-footer-summary {
  margin-inline-end: auto;
  color: var(--mar-text-secondary);
}
.credential-detail-actions {
  display: flex;
  flex-basis: 100%;
  min-inline-size: 0;
  flex-wrap: wrap;
  gap: 8px;
}
.credential-detail-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
.credential-proxy-url {
  overflow-wrap: anywhere;
}
.credential-usage {
  margin-top: 16px;
}
.credential-usage h3 {
  margin: 0 0 10px;
  font-size: var(--mar-font-size-title);
}
.credential-usage h4 {
  margin: 16px 0 8px;
  font-size: var(--mar-font-size-title);
}
.credential-usage-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--mar-border-subtle);
  border-radius: 6px;
  overflow: hidden;
}
.credential-usage-metric {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 10px 12px;
}
.credential-usage-metric + .credential-usage-metric {
  border-left: 1px solid var(--mar-border-subtle);
}
.credential-usage-metric span,
.credential-usage-date {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.credential-usage-metric strong {
  overflow: hidden;
  font-size: var(--mar-font-size-body);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.credential-usage-date {
  overflow-wrap: anywhere;
}
.credential-usage-window {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px 16px;
}
.credential-usage-window span {
  color: var(--mar-text-secondary);
}
.model-enabled {
  padding-block: 4px;
  border-block: 1px solid var(--mar-border-subtle);
}
.model-input-types {
  display: flex;
  flex-wrap: wrap;
  column-gap: clamp(12px, 3vw, 1rem);
}
.model-capabilities {
  display: grid;
  width: 100%;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px 1rem;
  overflow-wrap: anywhere;
}
.order-handle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding-inline: 6px;
  border-radius: 4px;
  color: var(--mar-text-secondary);
  cursor: grab;
  user-select: none;
}
.order-handle:hover {
  background: var(--mar-action-hover-overlay);
  color: var(--mar-text-primary);
}
.order-handle.is-dragging {
  opacity: 0.45;
  cursor: grabbing;
}
@media (max-width: 700px) {
  .model-capabilities {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: 12px;
  }
  .model-grid {
    grid-template-columns: 1fr;
  }
  .credential-usage-summary {
    grid-template-columns: 1fr;
  }
  .credential-usage-metric + .credential-usage-metric {
    border-top: 1px solid var(--mar-border-subtle);
    border-left: 0;
  }
  .dialog-footer-summary {
    flex-basis: 100%;
  }
}
@media (max-width: 360px) {
  .model-capabilities {
    grid-template-columns: 1fr;
  }
}
</style>
