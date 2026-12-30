<script setup lang="ts" generic="Ownership = unknown">
import ManagementReadFailure from './ManagementReadFailure.vue';
import ManagementDetailButton from './ManagementDetailButton.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarLink } from '@myagentroam/mar-ui/link';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { watchManagementPageFailure } from '../../service/management-page-feedback.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';
import {
  computed,
  h,
  inject,
  onMounted,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type Component,
  useId
} from 'vue';
import type { NodeSummary } from '../../model/node.js';
import type { NodeUpgradeProgress } from '../../model/node-upgrade.js';
import {
  AuthenticationContextChangedError,
  WORKBENCH_HTTP_KEY
} from '../../service/workbench-http-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '../../service/management-url-service';
import NodeDetailsDialogs from './HostingNodeDetailsDialogs.vue';
import { createResourceHostingService } from '../../service/resource-hosting-service.js';
import { useDocumentationAvailability } from '../../service/documentation-availability.js';
import type {
  NodeDetailsData,
  NodeDetailsUpgradeState,
  WorkspaceDetailsData
} from './NodeDetailsDialogs.vue';
import ResourceManagementFilters from './ResourceManagementFilters.vue';
import { translate } from '../../service/locale-preference-service';
import type { RunnerUsage, RunnerUsageName } from '../../model/runner-usage';
import { errorCode } from '../../util/api-error.js';
import { errorMessage } from '../../util/workbench-presentation';
import {
  createManagementPageService,
  parseManagementPage
} from '../../service/management-page-service';
import type { ManagementPage } from '@myagentroam/protocol';
import ManagementPagination from './ManagementPagination.vue';
import type { ResourceRow } from '../../model/resource-management.js';
import type { ComputerUseCapability } from '@myagentroam/protocol';
export type { ResourceRow } from '../../model/resource-management.js';
type Row = ResourceRow<Ownership>;
const documentationAvailable = useDocumentationAvailability();
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly openRegistrationOnEntry?: boolean;
  readonly nodes?: readonly NodeSummary[] | undefined;
  readonly nodeUpgradeProgress?: Readonly<Record<string, NodeUpgradeProgress | null>> | undefined;
  /** Node management inside an enterprise deployment may be frozen for writes. */
  readonly licenseFrozen?: boolean | undefined;
  /** ADMIN-only administrative idle-upgrade context; ordinary workbench passes false. */
  readonly idleUpgradeAdmin?: boolean | undefined;
  readonly resourceType: 'NODE' | 'WORKSPACE';
  readonly showOwnerType?: boolean;
  readonly showOwner?: boolean;
  /** Replacing this predicate invalidates an unconfirmed batch, not a running one. */
  readonly includeInBatch?: (row: Row) => boolean;
  readonly resourcePath?: string;
  readonly nodePath?: string;
  readonly loadExtension?: () => Promise<void>;
  readonly queryExtension?: Readonly<Record<string, string | number | undefined>>;
  readonly ownershipTypeLabel?: (row: Row) => string;
  readonly ownershipTypeTag?: (row: Row) => 'info' | 'primary';
  readonly ownerLabel?: (row: Row) => string;
  readonly prepareEdit?: (row: Row) => void;
  readonly resourceEditBody?: (row: Row, displayName: string) => Record<string, unknown>;
  readonly registrationBody?: (displayName: string) => unknown;
  readonly detailsComponent?: Component;
  readonly detailsExtension?: (
    row: Row | undefined,
    update: (transform: (row: Row) => Row) => void
  ) => Record<string, unknown>;
}>();
const emit = defineEmits<{ changed: []; registrationOpen: [] }>();
const hosting = createResourceHostingService<Row>(props.request, () => ({
  writable: props.writable
}));

const http = inject(WORKBENCH_HTTP_KEY, undefined);
const pushingAllUpgrades = ref(false);
const pushingNodes = ref(new Set<string>());
const detailsRefreshing = ref(false);
let detailsRefreshRequest = 0;
let detailsGeneration = 0;

const details = shallowRef<Row>();
const editing = shallowRef<Row>();
const savingEdit = ref(false);
const lifetime = new AbortController();
const editName = ref('');
const editFormId = useId();
const editFormRef = ref<FormInstance>();
const registrationFormId = useId();
const registrationFormRef = ref<FormInstance>();
const registrationOpen = ref(
  props.resourceType === 'NODE' && props.writable && props.openRegistrationOnEntry === true
);
const registrationToken = ref('');
const registrationName = ref('');
const creatingRegistrationToken = ref(false);
const usageOpen = ref(false);
const usage = ref<RunnerUsage>();
const usageLoading = ref<RunnerUsageName>();
const usageStatuses = ref<readonly { runner: RunnerUsageName; available: boolean }[]>([]);
const detailsUpgradeState = computed<NodeDetailsUpgradeState | undefined>(() => {
  const row = details.value;
  if (row?.resourceType !== 'NODE') return undefined;
  const progress = liveProgress(row);
  return {
    label: progress
      ? `${upgradeLabel(row)} · ${translate('generated.resourceSharingPage.upgradeStartedAt', { value0: timeLabel(progress.createdAt) })} · ${translate('generated.resourceSharingPage.upgradeElapsed', { value0: Math.max(0, Math.floor(((progress.state === 'SUCCEEDED' || progress.state === 'FAILED' ? progress.updatedAt : clock.value) - progress.createdAt) / 60_000)) })} · ${translate('generated.resourceSharingPage.upgradeLastReportAt', { value0: timeLabel(progress.lastReportReceivedAt) })}`
      : upgradeLabel(row),
    canUpgrade: !singleUpgradeBlockReason(row),
    waitingForRuns:
      progress === null
        ? false
        : progress !== undefined
          ? progress.state === 'WAITING_FOR_RUNS' && progress.requestAccepted === true
          : row.metadata?.upgrade?.state === 'WAITING_FOR_RUNS',
    canCancelUpgrade: props.writable && row.manageable !== false
  };
});
const detailsNode = computed<NodeDetailsData | undefined>(() => {
  const row = details.value;
  if (row?.resourceType !== 'NODE') return undefined;
  return {
    id: row.nodeId,
    label: row.label,
    registeredAddress: row.registeredAddress,
    platform: row.platform,
    architecture: row.architecture,
    nodeAppVersion: row.nodeAppVersion,
    nodeVersion: row.nodeVersion,
    metadata: row.metadata,
    connected: row.connected,
    disabled: row.disabled,
    idleUpgradeEnabled: row.idleUpgradeEnabled,
    manageable: props.writable && row.manageable !== false,
    secretManageable: true,
    capabilities: row.capabilities
  };
});
const detailsWorkspace = computed<WorkspaceDetailsData | undefined>(() => {
  const row = details.value;
  if (row?.resourceType !== 'WORKSPACE' || row.workspaceId === null) return undefined;
  return { id: row.workspaceId, label: row.label, path: row.path };
});
const keyword = ref('');
const statusFilter = ref<'' | 'online' | 'offline' | 'disabled'>('');
const urlNamespace = props.resourceType === 'NODE' ? 'nodes' : 'workspaces';
const initialFilters = managementUrlValues(urlNamespace, ['keyword', 'status']);
keyword.value = initialFilters.keyword ?? '';
statusFilter.value = (initialFilters.status as typeof statusFilter.value) ?? '';
watch([keyword, statusFilter], () =>
  replaceManagementUrlValues(urlNamespace, {
    keyword: keyword.value,
    status: statusFilter.value || undefined
  })
);
const editRules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.resourceSharingPage.enterAResourceName'),
      trigger: 'blur'
    },
    {
      validator: (_rule, input, callback) =>
        String(input ?? '').trim().length <= (props.resourceType === 'NODE' ? 128 : 255)
          ? callback()
          : callback(
              new Error(
                props.resourceType === 'NODE'
                  ? translate('generated.resourceSharingPage.theNodeNameCannotExceed128Characters')
                  : translate(
                      'generated.resourceSharingPage.theWorkspaceNameCannotExceed255Characters'
                    )
              )
            ),
      trigger: 'blur'
    }
  ]
}));
const registrationRules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.resourceSharingPage.enterANodeName'),
      trigger: 'blur'
    },
    {
      max: 128,
      message: translate('generated.resourceSharingPage.theNodeNameCannotExceed128Characters2'),
      trigger: 'blur'
    }
  ]
}));
const sortBy = ref<string>();
const sortOrder = ref<string>();
const pagination = createManagementPageService<Row>({
  read: readResources,
  key: (row) => row.key,
  context: () =>
    JSON.stringify([
      props.resourcePath,
      props.resourceType,
      keyword.value,
      statusFilter.value,
      props.queryExtension,
      sortBy.value,
      sortOrder.value
    ])
});
watchManagementPageFailure(pagination);
const tableLoading = computed(() => pagination.loading.value && !pagination.loadingMore.value);
const resources = pagination.items;
const loading = pagination.loading;
const refreshLoading = ref(false);
const displayedResources = resources;
const clock = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | undefined;
watch(
  () => paginationContext(),
  () => {
    void pagination.load(true);
  }
);
function paginationContext(): string {
  return JSON.stringify([
    props.resourcePath,
    props.resourceType,
    keyword.value,
    statusFilter.value,
    props.queryExtension,
    sortBy.value,
    sortOrder.value
  ]);
}
function sortResources(input: { prop?: string; order?: string | null }): void {
  sortBy.value = input.order ? input.prop : undefined;
  sortOrder.value = input.order === 'descending' ? 'desc' : input.order ? 'asc' : undefined;
}
function ownershipTypeLabel(row: Row): string {
  return props.ownershipTypeLabel?.(row) ?? translate('generated.resourceSharingPage.personal2');
}
function ownershipTypeTag(row: Row): 'info' | 'primary' {
  return props.ownershipTypeTag?.(row) ?? 'info';
}
function ownerLabel(row: Row): string {
  return (
    props.ownerLabel?.(row) ??
    row.ownerUsername ??
    translate('generated.resourceSharingPage.personal')
  );
}
const detailsExtensionProps = computed(() => {
  const row = details.value;
  const update = (transform: (value: Row) => Row) => {
    if (row === undefined) return;
    resources.value = resources.value.map((current) =>
      current.key === row.key ? transform(current) : current
    );
    if (details.value?.key === row.key)
      details.value = resources.value.find((current) => current.key === row.key);
    emit('changed');
  };
  if (props.detailsExtension !== undefined) return props.detailsExtension(row, update);
  return {
    hosting: hosting.describe(row),
    hostingCapability: row?.capabilities?.conversationHosting,
    onEnableHosting: () => hosting.enable(row, update),
    onDisableHosting: () => hosting.disable(row, update)
  };
});
function updateIdleUpgrade(change: { readonly nodeId: string; readonly enabled: boolean }): void {
  // Apply the Server's confirmed value without reloading the page or closing the dialog.
  const key = `NODE:${change.nodeId}`;
  resources.value = resources.value.map((row) =>
    row.key === key ? { ...row, idleUpgradeEnabled: change.enabled } : row
  );
  const row = details.value;
  if (row?.key === key) {
    // Supersede a detail refresh started before the write completed.
    detailsRefreshRequest++;
    detailsRefreshing.value = false;
    details.value = { ...row, idleUpgradeEnabled: change.enabled };
  }
  emit('changed');
}
function updateComputerUse(capability: ComputerUseCapability): void {
  const row = details.value;
  if (row?.resourceType !== 'NODE') return;
  resources.value = resources.value.map((current) =>
    current.key === row.key
      ? { ...current, capabilities: { ...current.capabilities, computerUse: capability } }
      : current
  );
  details.value = resources.value.find((current) => current.key === row.key);
}

async function readResources(page: number, full = false): Promise<ManagementPage<Row>> {
  const base = props.resourcePath ?? '/api/resources';
  const [path, search] = base.split('?');
  const query = new URLSearchParams(search);
  if (!full) {
    query.set('page', String(page));
    query.set('limit', '20');
    query.set('resourceType', props.resourceType);
    if (keyword.value) query.set('keyword', keyword.value);
    if (statusFilter.value) query.set('status', statusFilter.value);
    if (sortBy.value && sortOrder.value) {
      query.set('sortBy', sortBy.value);
      query.set('sortOrder', sortOrder.value);
    }
    for (const [key, value] of Object.entries(props.queryExtension ?? {}))
      if (value !== undefined && value !== '') query.set(key, String(value));
  }
  const raw = await props.request<Record<string, unknown>>(`${path}?${query}`);
  const nodeRows = raw['nodes'] as readonly (Partial<Row> & {
    id: string;
    displayName?: string | null;
    ownership: Ownership;
  })[];
  const workspaceRows = raw['workspaces'] as readonly {
    nodeId: string;
    nodeDisplayName?: string | null;
    workspaceId: string;
    displayName?: string;
    ownership: Ownership;
    ownerUsername?: string;
  }[];
  let nodeDetails = new Map<string, Partial<Row>>();
  // Bulk upgrade is an on-demand full management read, never the table's data source.
  if (full) {
    const result = await props.request<{ nodes: readonly (Partial<Row> & { id: string })[] }>(
      props.nodePath ?? '/api/nodes'
    );
    nodeDetails = new Map(result.nodes.map((node) => [node.id, node]));
  }
  const rows: Row[] = [
    ...nodeRows.map((node): Row => ({
      ...node,
      ...nodeDetails.get(node.id),
      key: `NODE:${node.id}`,
      resourceType: 'NODE',
      nodeId: node.id,
      workspaceId: null,
      label: node.displayName || node.id,
      ownership: node.ownership
    })),
    ...workspaceRows.map((workspace): Row => ({
      ...workspace,
      key: `WORKSPACE:${workspace.nodeId}:${workspace.workspaceId}`,
      resourceType: 'WORKSPACE',
      nodeLabel: workspace.nodeDisplayName || workspace.nodeId,
      workspaceId: workspace.workspaceId,
      label: workspace.displayName || workspace.workspaceId
    }))
  ];
  return full
    ? { items: rows, page: 1, pageSize: 20, total: rows.length, hasMore: false }
    : parseManagementPage({ ...raw, rows }, 'rows');
}
async function load(reset = true): Promise<void> {
  await Promise.all([pagination.load(reset), props.loadExtension?.()]);
}
async function refresh(): Promise<void> {
  refreshLoading.value = true;
  try {
    await load();
  } finally {
    refreshLoading.value = false;
  }
}
function statusLabel(row: Row): string {
  return row.disabled
    ? translate('generated.resourceSharingPage.disabled')
    : row.connected
      ? translate('generated.resourceSharingPage.online')
      : translate('generated.resourceSharingPage.offline');
}
function timeLabel(value: number | null | undefined): string {
  return value == null ? '-' : managementDateTime(value);
}
function liveProgress(row: Row) {
  const managementLive = props.nodeUpgradeProgress?.[row.nodeId];
  if (managementLive === null) return null;
  const live =
    managementLive ?? props.nodes?.find((node) => node.id === row.nodeId)?.upgradeProgress;
  if (live == null) return row.upgradeProgress ?? undefined;
  return row.upgradeProgress && row.upgradeProgress.updatedAt > live.updatedAt
    ? row.upgradeProgress
    : live;
}
function upgradeLabel(row: Row): string {
  const progress = liveProgress(row);
  const status = upgradeStatusLabel(row);
  return progress ? `${status} · ${progress.targetVersion}` : status;
}
function upgradeStatusLabel(row: Row): string {
  const progress = liveProgress(row);
  if (progress === null) return '-';
  if (progress) {
    if (progress.state === 'WAITING_FOR_RUNS')
      return !progress.requestAccepted
        ? translate('generated.resourceSharingPage.upgradePendingConfirmation')
        : progress.activeRunCount === undefined
          ? translate('generated.resourceSharingPage.upgradeWaiting')
          : translate('generated.resourceSharingPage.waitingForRuns', {
              value0: progress.activeRunCount
            });
    if (progress.state === 'SUCCEEDED')
      return translate('generated.resourceSharingPage.upgradeCompleted');
    if (progress.state === 'FAILED')
      return translate('generated.resourceSharingPage.upgradeDetailedFailure', {
        value0: progress.failure?.step ?? '-',
        value1: progress.failure?.code ?? '-',
        value2: [
          progress.failure?.message ?? translate('common.unknownError'),
          progress.failure?.details,
          progress.failure?.requestId
        ]
          .filter(Boolean)
          .join(' · ')
      });
    if (
      progress.lastReportReceivedAt === undefined ||
      clock.value - progress.lastReportReceivedAt >= 45_000
    )
      return translate('generated.resourceSharingPage.upgradeProgressInterrupted');
    if (progress.step === 'WAITING_FOR_ONLINE')
      return clock.value - progress.updatedAt >= 90_000
        ? `${translate('generated.resourceSharingPage.upgradeInProgressOnline')} ${translate('generated.resourceSharingPage.upgradeWaitingLong')}`
        : translate('generated.resourceSharingPage.upgradeInProgressOnline');
    return progress.step === 'INSTALLING'
      ? translate('generated.resourceSharingPage.upgradeInProgressInstalling')
      : translate('generated.resourceSharingPage.upgradeInProgressClosing');
  }
  if (row.connected === false) return '-';
  const upgrade = row.metadata?.upgrade;
  if (upgrade?.state === 'WAITING_FOR_RUNS')
    return translate('generated.resourceSharingPage.waitingForRuns', {
      value0: upgrade.activeRunCount ?? 0
    });
  if (upgrade?.state === 'READY_TO_RESTART')
    return translate('generated.resourceSharingPage.readyToRestart');
  if (upgrade?.state === 'FAILED')
    return translate('generated.resourceSharingPage.upgradeFailed', {
      value0: upgrade.errorCode ?? translate('common.unknownError')
    });
  if (row.upgradeAvailability === undefined)
    return translate('generated.resourceSharingPage.unavailable');
  return {
    AVAILABLE: translate('generated.resourceSharingPage.upgradeTo', {
      value0: row.upgradeAvailability.targetVersion
    }),
    CURRENT: translate('generated.resourceSharingPage.upToDate'),
    SERVER_OLDER: translate('generated.resourceSharingPage.nodeIsNewerThanServer'),
    VERSION_INVALID: translate('generated.resourceSharingPage.unknownOrUnsupportedVersion'),
    NODE_UNSUPPORTED: translate('generated.resourceSharingPage.enableSupervisorManually'),
    PACKAGE_UNAVAILABLE: translate('generated.resourceSharingPage.targetNpmPackageUnavailable')
  }[row.upgradeAvailability.state];
}
function upgradeBlockReason(row: Row) {
  if (!props.writable || row.registrationOnly || row.manageable === false)
    return 'generated.resourceSharingPage.upgradeNotPermitted';
  if (!row.connected || row.disabled || row.upgradeAvailability?.state !== 'AVAILABLE')
    return 'generated.resourceSharingPage.upgradeTargetChanged';
  const progress = liveProgress(row);
  if (
    progress?.state === 'WAITING_FOR_RUNS' ||
    progress?.state === 'UPGRADING' ||
    (progress?.state === 'FAILED' && progress.operationEnded !== true) ||
    row.metadata?.upgrade?.state === 'WAITING_FOR_RUNS' ||
    row.metadata?.upgrade?.state === 'READY_TO_RESTART'
  )
    return 'generated.resourceSharingPage.upgradeAlreadyPending';
  return undefined;
}
function requestUpgrade(row: Row): Promise<unknown> {
  return props.request(`/api/nodes/${encodeURIComponent(row.nodeId)}/upgrade`, {
    method: 'POST',
    body: JSON.stringify({ targetVersion: row.upgradeAvailability?.targetVersion })
  });
}
async function pushAllUpgrades(): Promise<void> {
  if (pushingAllUpgrades.value || pushingNodes.value.size || !props.writable) return;
  // The panel owns confirmation and table updates. The confirming identity owns the batch.
  const identity = http?.authenticationSignal;
  const scope = props.includeInBatch;
  const current = () =>
    !identity?.aborted &&
    !lifetime.signal.aborted &&
    props.writable &&
    scope === props.includeInBatch;
  pushingAllUpgrades.value = true;
  let candidates: readonly Row[];
  try {
    candidates = (await readResources(1, true)).items.filter(
      (row) => row.resourceType === 'NODE' && (scope?.(row) ?? true) && !upgradeBlockReason(row)
    );
  } catch (error) {
    if (current()) showMessage(errorMessage(error), 'error', error);
    pushingAllUpgrades.value = false;
    return;
  }
  if (!current() || !candidates.length) {
    pushingAllUpgrades.value = false;
    return;
  }
  try {
    await MarMessageBox.confirm(
      translate('generated.resourceSharingPage.pushAllUpgradesImpact', {
        value0: candidates.length
      }),
      translate('generated.resourceSharingPage.confirmPushAllUpgrades'),
      {
        signal: lifetime.signal,
        confirmButtonText: translate('generated.resourceSharingPage.pushAllUpgrades'),
        cancelButtonText: translate('generated.resourceSharingPage.cancel')
      }
    );
  } catch {
    pushingAllUpgrades.value = false;
    return;
  }
  let succeeded = 0;
  const failures: string[] = [];
  const unconfirmed: string[] = [];
  try {
    if (!current()) return;
    for (const row of candidates) {
      if (identity?.aborted) return;
      try {
        const result = (await requestUpgrade(row)) as { status?: string } | undefined;
        if (result?.status === 'PENDING_CONFIRMATION') unconfirmed.push(row.label);
        else succeeded++;
      } catch (error) {
        if (error instanceof AuthenticationContextChangedError) return;
        const summary =
          errorCode(error) === 'NODE_UPGRADE_TARGET_CHANGED'
            ? translate('generated.resourceSharingPage.upgradeTargetChanged')
            : undefined;
        failures.push(`${row.label}: ${errorMessage(error, summary)}`);
      }
    }
    if (identity?.aborted) return;
    if (!lifetime.signal.aborted) {
      await pagination.reloadAfterWrite();
      if (identity?.aborted) return;
      if (!lifetime.signal.aborted && details.value?.resourceType === 'NODE')
        details.value = resources.value.find((item) => item.key === details.value?.key);
    }
    if (failures.length === 0 && unconfirmed.length === 0)
      showMessage(
        translate('generated.resourceSharingPage.pushAllUpgradesSucceeded', {
          value0: succeeded
        }),
        'success'
      );
    else if (failures.length > 0)
      await MarMessageBox.alert(
        h(
          'div',
          { class: 'bulk-upgrade-result-list' },
          translate('generated.resourceSharingPage.pushAllUpgradesPartial', {
            value0: succeeded,
            value1: failures.length,
            value2: failures.join('\n')
          })
        ),
        translate('generated.resourceSharingPage.pushResultTitle'),
        {
          type: 'warning',
          ...(identity && { signal: identity }),
          customClass: 'bulk-upgrade-result',
          confirmButtonText: translate('generated.resourceSharingPage.close2')
        }
      ).catch(() => undefined);
    if (!identity?.aborted && unconfirmed.length > 0)
      showMessage(
        translate('generated.resourceSharingPage.pushAllUpgradesUnconfirmed', {
          value0: unconfirmed.join(', ')
        }),
        'warning'
      );
  } finally {
    pushingAllUpgrades.value = false;
  }
}
function singleUpgradeBlockReason(row: Row) {
  if (pushingAllUpgrades.value || pushingNodes.value.has(row.nodeId))
    return 'generated.resourceSharingPage.upgradeAlreadyPending';
  return upgradeBlockReason(row);
}
async function pushUpgrade(row: Row, source: 'list' | 'details'): Promise<void> {
  const blocked = singleUpgradeBlockReason(row);
  if (blocked) return showMessage(translate(blocked), 'warning');
  if (!row.upgradeAvailability) return;
  const generation = detailsGeneration;
  const identity = http?.authenticationSignal;
  const target = row.upgradeAvailability.targetVersion;
  try {
    await MarMessageBox.confirm(
      translate('generated.resourceSharingPage.upgradeToLimitedByTheLatestStable', {
        value0: target
      }),
      translate('generated.resourceSharingPage.pushNodeUpgrade', { node: row.label }),
      {
        signal: lifetime.signal,
        confirmButtonText: translate('generated.resourceSharingPage.pushUpgrade'),
        cancelButtonText: translate('generated.resourceSharingPage.cancel')
      }
    );
    // A refresh can replace the row while confirmation is open. Never switch targets silently.
    if (lifetime.signal.aborted || identity?.aborted) return;
    if (source === 'details' && !ownsDetails(generation, row)) return;
    const current =
      source === 'list' ? resources.value.find((item) => item.key === row.key) : details.value;
    if (!current || current.upgradeAvailability?.targetVersion !== target)
      return showMessage(
        translate('generated.resourceSharingPage.upgradeTargetChanged'),
        'warning'
      );
    const reason = singleUpgradeBlockReason(current);
    if (reason) return showMessage(translate(reason), 'warning');
    pushingNodes.value.add(row.nodeId);
    try {
      const result = (await requestUpgrade(current)) as { status?: string } | undefined;
      if (identity?.aborted || lifetime.signal.aborted) return;
      showMessage(
        result?.status === 'PENDING_CONFIRMATION'
          ? translate('generated.resourceSharingPage.upgradePendingConfirmation')
          : translate('generated.resourceSharingPage.upgradeRequestedTheNodeWillUpgradeWhen'),
        result?.status === 'PENDING_CONFIRMATION' ? 'warning' : 'success'
      );
      await pagination.reloadAfterWrite(false);
      // Details may have opened during the POST. Supersede any pre-push snapshot.
      if (details.value?.key === row.key && !identity?.aborted && !lifetime.signal.aborted) {
        detailsRefreshRequest++;
        detailsRefreshing.value = false;
        details.value = resources.value.find((item) => item.key === row.key);
      }
    } finally {
      pushingNodes.value.delete(row.nodeId);
    }
  } catch (error) {
    if (identity?.aborted || lifetime.signal.aborted || error === 'cancel') return;
    if (errorCode(error) === 'NODE_UPGRADE_TARGET_CHANGED')
      return showMessage(
        translate('generated.resourceSharingPage.upgradeTargetChanged'),
        'warning'
      );
    showMessage(errorMessage(error), 'error', error);
  }
}
async function cancelUpgrade(row: Row): Promise<void> {
  try {
    await props.request(`/api/nodes/${encodeURIComponent(row.nodeId)}/upgrade/cancel`, {
      method: 'POST'
    });
    showMessage(translate('generated.resourceSharingPage.pendingUpgradeCanceled'), 'success');
    await pagination.reloadAfterWrite();
    if (details.value?.nodeId === row.nodeId)
      details.value = resources.value.find((item) => item.key === row.key);
  } catch (error) {
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.resourceSharingPage.unableToCancelUpgrade'),
      'error',
      error
    );
  }
}
function openEdit(row: Row): void {
  if (savingEdit.value) return;
  editing.value = row;
  editName.value = row.label;
  props.prepareEdit?.(row);
}
function ownsDetails(generation: number, row: Row): boolean {
  return generation === detailsGeneration && details.value?.key === row.key;
}
function closeDetails(): void {
  detailsGeneration++;
  details.value = undefined;
  detailsRefreshing.value = false;
  usageStatuses.value = [];
  usageLoading.value = undefined;
}
async function openDetails(row: Row): Promise<void> {
  if (row.registrationOnly) return;
  closeDetails();
  const generation = detailsGeneration;
  details.value = row;
  if (row.resourceType === 'WORKSPACE') {
    try {
      const result = await props.request<{ workspaces: readonly { id: string; path: string }[] }>(
        `/api/workspaces?nodeId=${encodeURIComponent(row.nodeId)}`
      );
      if (!ownsDetails(generation, row)) return;
      const workspacePath = result.workspaces.find(
        (workspace) => workspace.id === row.workspaceId
      )?.path;
      details.value = workspacePath === undefined ? row : { ...row, path: workspacePath };
    } catch {
      if (ownsDetails(generation, row)) details.value = row;
    }
    return;
  }
  await refreshNodeDetails(row);
  if (!ownsDetails(generation, row)) return;
  try {
    const result = await props.request<{
      statuses: readonly { runner: 'codex' | 'claude-code'; available: boolean }[];
    }>(`/api/runner-usage/status?nodeId=${encodeURIComponent(row.nodeId)}`);
    if (ownsDetails(generation, row)) usageStatuses.value = result.statuses;
  } catch {
    if (ownsDetails(generation, row)) usageStatuses.value = [];
  }
}
async function refreshNodeDetails(row = details.value): Promise<void> {
  if (row?.resourceType !== 'NODE') return;
  const generation = detailsGeneration;
  const requestId = ++detailsRefreshRequest;
  const current = () => ownsDetails(generation, row) && requestId === detailsRefreshRequest;
  detailsRefreshing.value = true;
  try {
    const result = await props.request<{
      nodes: readonly (Partial<Row> & { id: string })[];
    }>(props.nodePath ?? '/api/nodes');
    if (!current()) return;
    const latest = result.nodes.find((node) => node.id === row.nodeId);
    if (latest === undefined) return;
    resources.value = resources.value.map((current) =>
      current.key === row.key ? { ...current, ...latest } : current
    );
    if (details.value?.key === row.key)
      details.value = resources.value.find((current) => current.key === row.key);
  } catch (error) {
    if (!current()) return;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.nodeDetailsDialogs.unableToRefreshCapabilities'),
      'error',
      error
    );
  } finally {
    if (current()) detailsRefreshing.value = false;
  }
}
async function saveEdit(): Promise<void> {
  const row = editing.value;
  if (!row || !props.writable || savingEdit.value) return;
  const current = () => !lifetime.signal.aborted && editing.value === row;
  savingEdit.value = true;
  try {
    if (!(await editFormRef.value?.validate().catch(() => false)) || !current() || !props.writable)
      return;
    const endpoint =
      row.resourceType === 'NODE'
        ? `/api/nodes/${encodeURIComponent(row.nodeId)}`
        : `/api/workspaces/${encodeURIComponent(row.workspaceId!)}?nodeId=${encodeURIComponent(row.nodeId)}`;
    const resourceBody = props.resourceEditBody?.(row, editName.value) ?? {
      displayName: editName.value.trim()
    };
    await props.request(endpoint, { method: 'PATCH', body: JSON.stringify(resourceBody) });
    if (lifetime.signal.aborted) return;
    if (current()) editing.value = undefined;
    showMessage(translate('generated.resourceSharingPage.resourceUpdated'), 'success');
    emit('changed');
    void pagination.reloadAfterWrite();
  } catch (error) {
    if (lifetime.signal.aborted) return;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.resourceSharingPage.unableToUpdateResource'),
      'error',
      error
    );
  } finally {
    savingEdit.value = false;
  }
}
async function registerNode(): Promise<void> {
  if (creatingRegistrationToken.value || !props.writable) return;
  creatingRegistrationToken.value = true;
  try {
    if (
      !(await registrationFormRef.value?.validate().catch(() => false)) ||
      lifetime.signal.aborted ||
      !props.writable
    )
      return;
    const { token } = await props.request<{ token: string }>('/api/node-registration-tokens', {
      method: 'POST',
      body: JSON.stringify(
        props.registrationBody?.(registrationName.value.trim()) ?? {
          displayName: registrationName.value.trim()
        }
      )
    });
    if (lifetime.signal.aborted) return;
    registrationToken.value = token;
    registrationOpen.value = false;
  } catch (error) {
    if (lifetime.signal.aborted) return;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.resourceSharingPage.unableToCreateRegistrationToken'),
      'error',
      error
    );
  } finally {
    creatingRegistrationToken.value = false;
  }
}
function openRegistration(): void {
  emit('registrationOpen');
  registrationName.value = '';
  registrationToken.value = '';
  registrationOpen.value = true;
}
async function removeResource(row: Row): Promise<void> {
  const removalError = (error: unknown) =>
    translate('generated.resourceSharingPage.removalFailed', {
      name: row.label,
      error: errorMessage(error)
    });
  const isNode = row.resourceType === 'NODE';
  const name = row.registrationOnly
    ? translate('common.managementScope.target', { name: row.label, owner: ownerLabel(row) })
    : row.label;
  try {
    await MarMessageBox.confirm(
      isNode
        ? translate('generated.resourceSharingPage.deletingTheNodeRegistrationRequiresANew', {
            name
          })
        : translate(
            'generated.resourceSharingPage.unregisteringTheWorkspaceRemovesOnlyItsRegistration',
            { name }
          ),
      isNode
        ? translate('generated.resourceSharingPage.deleteNode')
        : translate('generated.resourceSharingPage.unregisterWorkspace'),
      {
        signal: lifetime.signal,
        type: 'danger',
        submit: async () => {
          if (!props.writable) throw 'cancel';
          try {
            await props.request(
              isNode
                ? `/api/${row.registrationOnly ? 'management/' : ''}nodes/${encodeURIComponent(row.nodeId)}`
                : `/api/workspaces/${encodeURIComponent(row.workspaceId!)}?nodeId=${encodeURIComponent(row.nodeId)}`,
              { method: 'DELETE' }
            );
          } catch (error) {
            if (lifetime.signal.aborted) showMessage(removalError(error), 'error', error);
            throw error;
          }
        },
        submitError: removalError,
        confirmButtonText: isNode
          ? translate('generated.resourceSharingPage.deleteNode2')
          : translate('generated.resourceSharingPage.unregisterWorkspace2'),
        cancelButtonText: translate('generated.resourceSharingPage.cancel2')
      }
    );
  } catch (error) {
    if (!lifetime.signal.aborted && error !== 'cancel')
      showMessage(errorMessage(error), 'error', error);
    return;
  }
  if (lifetime.signal.aborted) return;
  if (details.value?.key === row.key) closeDetails();
  showMessage(translate('common.deleted'), 'success');
  emit('changed');
  void pagination.reloadAfterWrite();
}
async function showUsage(runner: RunnerUsageName): Promise<void> {
  const row = details.value;
  if (row === undefined || usageLoading.value !== undefined) return;
  const generation = detailsGeneration;
  usageLoading.value = runner;
  try {
    const result = await props.request<{ usage: RunnerUsage }>(
      `/api/runner-usage?nodeId=${encodeURIComponent(row.nodeId)}&runner=${encodeURIComponent(runner)}`
    );
    if (!ownsDetails(generation, row)) return;
    usage.value = result.usage;
    usageOpen.value = true;
  } catch (error) {
    if (!ownsDetails(generation, row)) return;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.resourceSharingPage.unableToLoadUsage'),
      'error',
      error
    );
  } finally {
    if (ownsDetails(generation, row)) usageLoading.value = undefined;
  }
}
function usageDisabledReason(runner: RunnerUsageName): string {
  const status = usageStatuses.value.find((candidate) => candidate.runner === runner);
  return status?.available === true
    ? ''
    : translate('generated.resourceSharingPage.usageUnavailable');
}
onMounted(() => {
  clockTimer = setInterval(() => {
    clock.value = Date.now();
  }, 15_000);
  pagination.start();
  void load();
});
onBeforeUnmount(() => {
  lifetime.abort();
  if (clockTimer !== undefined) clearInterval(clockTimer);
  closeDetails();
  pagination.dispose();
});
</script>
<template>
  <section class="mar-management-page mar-management-list resource-management-panel">
    <slot
      name="filters"
      :keyword="keyword"
      :status="statusFilter"
      :set-keyword="(value: string) => (keyword = value)"
      :set-status="(value: typeof statusFilter) => (statusFilter = value)"
    >
      <ResourceManagementFilters
        v-model:keyword="keyword"
        v-model:status="statusFilter"
        :resource-type="resourceType"
      />
    </slot>
    <div class="mar-table-actions">
      <MarButton
        :icon="marIcon('refresh')"
        :disabled="refreshLoading || tableLoading"
        @click="refresh"
        >{{ translate('generated.resourceSharingPage.refresh') }}</MarButton
      >
      <MarButton
        v-if="resourceType === 'NODE'"
        type="primary"
        :icon="marIcon('plus')"
        :disabled="!writable"
        @click="openRegistration"
        >{{ translate('generated.resourceSharingPage.registerNode') }}</MarButton
      >
      <MarButton
        v-if="resourceType === 'NODE'"
        :icon="marIcon('upload')"
        :loading="pushingAllUpgrades"
        :disabled="!writable || pushingNodes.size > 0"
        @click="pushAllUpgrades"
        >{{ translate('generated.resourceSharingPage.pushAllUpgrades') }}</MarButton
      >
    </div>
    <p v-if="pagination.failure.value?.background" class="mar-list-stale" role="status">
      {{ translate('common.listStale') }}
    </p>
    <MarTable
      :aria-busy="tableLoading"
      class="clickable-rows"
      :data="displayedResources"
      row-key="key"
      @row-click="openDetails"
      @sort-change="sortResources"
    >
      <template v-if="pagination.initialFailure.value" #empty
        ><ManagementReadFailure @retry="pagination.retry"
      /></template>
      <template v-if="tableLoading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="label"
        :label="
          resourceType === 'NODE'
            ? translate('generated.resourceSharingPage.nodeName')
            : translate('generated.resourceSharingPage.workspaceName')
        "
        sortable="custom"
        min-width="180"
      >
        <template #default="{ row }">
          <span v-if="row.registrationOnly">{{ row.label }}</span
          ><ManagementDetailButton v-else @open="openDetails(row)">{{
            row.label
          }}</ManagementDetailButton>
        </template>
      </MarTableColumn>
      <MarTableColumn
        v-if="resourceType === 'WORKSPACE'"
        :label="translate('generated.resourceSharingPage.node')"
        min-width="180"
        ><template #default="{ row }">{{ row.nodeLabel }}</template></MarTableColumn
      >
      <MarTableColumn
        v-if="resourceType === 'NODE'"
        :label="translate('generated.resourceSharingPage.status2')"
        width="110"
        ><template #default="{ row }"
          ><MarTag
            effect="light"
            :type="row.disabled ? 'danger' : row.connected ? 'success' : 'info'"
            >{{ statusLabel(row) }}</MarTag
          ></template
        ></MarTableColumn
      >
      <MarTableColumn
        v-if="showOwnerType"
        :label="translate('generated.resourceSharingPage.ownershipType')"
        min-width="120"
        ><template #default="{ row }"
          ><MarTag :type="ownershipTypeTag(row)" effect="light">{{
            ownershipTypeLabel(row)
          }}</MarTag></template
        ></MarTableColumn
      >
      <MarTableColumn
        v-if="showOwner"
        :label="translate('generated.resourceSharingPage.owner')"
        min-width="160"
        ><template #default="{ row }">{{ ownerLabel(row) }}</template></MarTableColumn
      >
      <MarTableColumn
        v-if="resourceType === 'NODE'"
        :label="translate('generated.resourceSharingPage.lastHeartbeat')"
        min-width="180"
        ><template #default="{ row }">{{
          timeLabel(row.lastHeartbeatAt)
        }}</template></MarTableColumn
      >
      <MarTableColumn
        v-if="resourceType === 'NODE'"
        prop="nodeAppVersion"
        :label="translate('generated.resourceSharingPage.currentVersion')"
        min-width="174"
      >
        <template #default="{ row }">
          <div class="node-version">
            <span>{{
              row.nodeAppVersion ?? translate('generated.nodeDetailsDialogs.unknown')
            }}</span>
            <MarButton
              v-if="
                !row.registrationOnly &&
                row.connected &&
                !row.disabled &&
                row.upgradeAvailability?.state === 'AVAILABLE'
              "
              link
              class="node-upgrade"
              :loading="pushingNodes.has(row.nodeId)"
              @click.stop="pushUpgrade(row, 'list')"
            >
              <MarTag type="warning">{{
                translate('generated.resourceSharingPage.upgradeVersionTag', {
                  version: row.upgradeAvailability.targetVersion
                })
              }}</MarTag>
            </MarButton>
          </div>
        </template>
      </MarTableColumn>
      <MarTableColumn
        v-if="resourceType === 'NODE'"
        :label="translate('generated.resourceSharingPage.upgradeStatus')"
        min-width="210"
        ><template #default="{ row }">{{
          row.registrationOnly ? '-' : upgradeLabel(row)
        }}</template></MarTableColumn
      >
      <MarTableColumn
        :label="translate('generated.resourceSharingPage.actions')"
        :width="pagination.mobileViewport.value ? undefined : 290"
        :min-width="pagination.mobileViewport.value ? 224 : undefined"
        ><template #default="{ row }"
          ><div class="mar-row-actions" @click.stop>
            <MarButton
              v-if="!row.registrationOnly"
              link
              :icon="marIcon('edit')"
              :disabled="!writable"
              @click="openEdit(row)"
              >{{ translate('generated.resourceSharingPage.edit') }}</MarButton
            >
            <slot v-if="!row.registrationOnly" name="resource-actions" :resource="row" />
            <MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="!writable"
              @click="removeResource(row)"
              >{{ translate('common.delete') }}</MarButton
            >
          </div></template
        ></MarTableColumn
      ></MarTable
    >
    <ManagementPagination
      :total="pagination.total.value"
      :has-more="pagination.hasMore.value"
      :loading="loading"
      :loading-more="pagination.loadingMore.value"
      :page="pagination.page.value"
      :mobile="pagination.mobileViewport.value"
      :mobile-visible-count="pagination.mobileVisibleCount.value"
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
      v-if="editing !== undefined"
      :doing="savingEdit"
      :model-value="editing !== undefined"
      :title="
        resourceType === 'NODE'
          ? translate('generated.resourceSharingPage.editNode')
          : translate('generated.resourceSharingPage.editWorkspace')
      "
      width="min(460px, calc(100vw - 32px))"
      @update:model-value="editing = undefined"
      ><MarForm
        v-if="editing"
        ref="editFormRef"
        :id="editFormId"
        @submit.prevent="saveEdit"
        scroll-to-error
        :disabled="savingEdit || !writable"
        :model="{ name: editName }"
        :rules="editRules"
        label-position="top"
        ><MarFormItem
          prop="name"
          :label="
            editing.resourceType === 'NODE'
              ? translate('generated.resourceSharingPage.nodeName2')
              : translate('generated.resourceSharingPage.workspaceName2')
          "
          ><MarInput
            v-model="editName"
            :placeholder="
              editing.resourceType === 'NODE'
                ? translate('generated.resourceSharingPage.enterANodeName2')
                : translate('generated.resourceSharingPage.enterAWorkspaceName')
            "
            :maxlength="editing.resourceType === 'NODE' ? 128 : 255" /></MarFormItem
        ><slot name="edit-owner" :resource="editing"
          ><MarFormItem :label="translate('generated.resourceSharingPage.owner2')"
            ><MarInput
              :model-value="translate('generated.resourceSharingPage.personal3')"
              disabled /></MarFormItem></slot></MarForm
      ><template #footer
        ><MarButton :disabled="savingEdit" @click="editing = undefined">{{
          translate('generated.resourceSharingPage.cancel4')
        }}</MarButton
        ><MarButton
          type="primary"
          :disabled="!writable"
          :loading="savingEdit"
          :form="editFormId"
          native-type="submit"
          >{{ translate('generated.resourceSharingPage.save') }}</MarButton
        ></template
      ></MarDialog
    ><component
      :is="detailsComponent ?? NodeDetailsDialogs"
      v-bind="detailsExtensionProps"
      :node-open="details?.resourceType === 'NODE'"
      :workspace-open="details?.resourceType === 'WORKSPACE'"
      v-model:usage-open="usageOpen"
      :node="detailsNode"
      :idle-upgrade-admin="idleUpgradeAdmin === true && details?.resourceType === 'NODE'"
      :idle-upgrade-frozen="licenseFrozen === true"
      :workspace="detailsWorkspace"
      :workspace-node-id="details?.resourceType === 'WORKSPACE' ? details.nodeId : undefined"
      :workspace-node-label="details?.nodeLabel"
      :workspace-node-connected="details?.connected"
      :workspace-git-manageable="details !== undefined && writable"
      :workspace-secret-manageable="details !== undefined"
      :usage="usage"
      :usage-loading="usageLoading"
      :usage-disabled-reason="usageDisabledReason"
      :ownership-type-label="details === undefined ? undefined : ownershipTypeLabel(details)"
      :ownership-type-tag="details === undefined ? undefined : ownershipTypeTag(details)"
      :owner-label="details !== undefined ? ownerLabel(details) : undefined"
      :secret-writable="writable"
      :node-refreshable="details?.resourceType === 'NODE'"
      :node-refreshing="detailsRefreshing"
      :upgrade="detailsUpgradeState"
      :request="request"
      @update:node-open="closeDetails"
      @update:workspace-open="closeDetails"
      @computer-use-changed="updateComputerUse"
      @idle-upgrade-changed="updateIdleUpgrade"
      @refresh-node="refreshNodeDetails()"
      @usage="showUsage"
      @upgrade="details && pushUpgrade(details, 'details')"
      @cancel-upgrade="details && cancelUpgrade(details)"
    /><MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="registrationOpen"
      v-model="registrationOpen"
      :title="translate('generated.resourceSharingPage.registerNode2')"
      width="min(460px, calc(100vw - 32px))"
      :doing="creatingRegistrationToken"
      ><MarForm
        ref="registrationFormRef"
        :id="registrationFormId"
        @submit.prevent="registerNode"
        scroll-to-error
        :model="{ name: registrationName }"
        :rules="registrationRules"
        :disabled="creatingRegistrationToken || !writable"
        label-position="top"
        ><MarFormItem :label="translate('generated.resourceSharingPage.nodeName4')" prop="name"
          ><MarInput
            v-model="registrationName"
            maxlength="128"
            :placeholder="
              translate('generated.resourceSharingPage.enterANodeName3')
            " /></MarFormItem
        ><slot name="registration-owner"
          ><MarFormItem :label="translate('generated.resourceSharingPage.owner4')"
            ><MarInput
              :model-value="translate('generated.resourceSharingPage.personal4')"
              disabled /></MarFormItem></slot
      ></MarForm>
      <template #footer>
        <MarButton :disabled="creatingRegistrationToken" @click="registrationOpen = false">{{
          translate('generated.resourceSharingPage.close2')
        }}</MarButton>
        <MarButton
          type="primary"
          :disabled="!writable"
          :loading="creatingRegistrationToken"
          :form="registrationFormId"
          native-type="submit"
          >{{
            translate('generated.resourceSharingPage.createOneTimeRegistrationToken')
          }}</MarButton
        >
      </template>
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="registrationToken"
      :model-value="true"
      :title="translate('generated.resourceSharingPage.registrationTokenCreated')"
      width="min(460px, calc(100vw - 32px))"
      :close-on-click-modal="false"
      @update:model-value="registrationToken = ''"
    >
      <MarAlert
        :title="translate('generated.resourceSharingPage.registrationTokenCreated')"
        type="success"
        show-icon
        :closable="false"
        ><template #icon><MarIcon name="success" /></template
      ></MarAlert>
      <p class="registration-instructions">
        {{ translate('generated.resourceSharingPage.registrationTokenInstructions') }}
      </p>
      <div class="registration-token-label">
        {{ translate('generated.resourceSharingPage.registrationTokenLabel') }}
      </div>
      <code class="registration-token">{{ registrationToken }}</code>
      <MarLink
        v-if="documentationAvailable"
        class="registration-help-link"
        type="primary"
        :icon="marIcon('link')"
        :underline="false"
        :href="translate('generated.resourceSharingPage.docsEnUSDeploymentNodeInstallation')"
        target="_blank"
        rel="noopener noreferrer"
        >{{
          translate('generated.resourceSharingPage.viewNodeDeploymentAndAutostartGuide')
        }}</MarLink
      >
      <template #footer
        ><MarButton @click="registrationToken = ''">{{
          translate('generated.resourceSharingPage.close2')
        }}</MarButton></template
      ></MarDialog
    >
    <slot name="extensions" />
  </section>
</template>
<style scoped>
.node-version {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}

.node-upgrade:enabled:is(:hover, :focus-visible:not(:where([data-mar-quiet-focus]))) {
  --mar-ui-tag-border-color: var(--mar-ui-color-warning-text);
}

.resource-management-panel code {
  display: block;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
code.registration-token {
  display: block;
  margin: 0.5rem 0 1rem;
  padding: 0.75rem;
  border: 1px solid var(--mar-border-default);
  border-radius: 4px;
  font-size: var(--mar-font-size-body);
  color: var(--mar-text-primary);
  overflow-wrap: anywhere;
  user-select: all;
}
.registration-instructions {
  margin: 1rem 0;
  line-height: 1.6;
}
.registration-token-label {
  font-weight: 600;
}
.registration-help-link {
  margin-top: 2px;
  font-size: var(--mar-font-size-body);
}
:global(.resource-management-panel .mar-ui-dialog .mar-ui-descriptions) {
  --mar-ui-descriptions-label-width: 140px;
}
:global(.bulk-upgrade-result.mar-message-box) {
  width: min(520px, calc(100vw - 32px));
}
:global(.bulk-upgrade-result-list) {
  max-height: min(50vh, 420px);
  overflow-y: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
</style>
