<script
  setup
  lang="ts"
  generic="Secret extends EnvironmentSecretSummary<string> = EnvironmentSecretSummary<string>"
>
import { isAccessDenied } from '../../util/api-error.js';
import {
  createListReadFeedback,
  watchManagementPageFailure
} from '../../service/management-page-feedback.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { MarMessageBox } from '../../service/message-box-service.js';
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import {
  createEnvironmentSecretService,
  environmentSecretNameError,
  environmentSecretValueError,
  type EnvironmentSecretSummary,
  type EnvironmentSecretInput
} from '../../service/environment-secret-service';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '../../service/management-url-service';
import { translate } from '../../service/locale-preference-service';
import { errorMessage } from '../../util/workbench-presentation';
import { createManagementPageService } from '../../service/management-page-service';
import ResourceSecretToolbar from './ResourceSecretToolbar.vue';
import ManagementPagination from './ManagementPagination.vue';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly scopes: readonly string[];
  readonly nodeId?: string;
  readonly workspaceId?: string;
  readonly active?: boolean;
  readonly writable?: boolean;
  readonly scopeLabel?: (scope: string) => string;
  readonly ownerLabel?: (secret: Secret) => string;
  readonly visibilityLabel?: (secret: Secret) => string;
  readonly showOwnership?: boolean;
  readonly formContext?: Readonly<Record<string, unknown>>;
  readonly formRules?: FormRules;
  readonly submitCreate?: (input: EnvironmentSecretInput<string>) => Promise<void>;
}>();

const emit = defineEmits<{ create: []; clearForm: [] }>();
const service = createEnvironmentSecretService<Secret, EnvironmentSecretInput<string>>(
  props.request
);
const secrets = shallowRef<readonly Secret[]>([]);
const operationLoading = ref(false);
let writeContext = new AbortController();
let confirmingDelete = false;
const targetLoading = ref(false);
const targetFeedback = createListReadFeedback();
let targetLoadSequence = 0;
const saving = ref(false);
const dialogOpen = ref(false);
const editorDialog = ref<InstanceType<typeof MarDialog>>();
const editing = shallowRef<Secret>();
const secretDetailsOpen = ref(false);
const secretDetails = shallowRef<Secret>();
const revealedValue = ref<string>();
const revealingValue = ref(false);
let revealRequest: AbortController | undefined;
const scope = ref<string>(props.scopes[0] ?? 'PERSONAL');
const name = ref('');
const value = ref('');
const keyword = ref('');
const formRef = ref<FormInstance>();
const urlNamespace =
  props.workspaceId !== undefined
    ? `workspace-secret-${props.workspaceId}`
    : props.nodeId === undefined
      ? 'secrets'
      : `node-secret-${props.nodeId}`;
keyword.value = managementUrlValues(urlNamespace, ['keyword']).keyword ?? '';
watch(keyword, () => replaceManagementUrlValues(urlNamespace, { keyword: keyword.value }));
const rules = computed<FormRules>(() => ({
  ...props.formRules,
  name: [
    {
      validator: (_rule, input, callback) => {
        const error = environmentSecretNameError(String(input ?? '').trim());
        error === undefined ? callback() : callback(new Error(error));
      },
      trigger: 'blur'
    }
  ],
  value: [
    {
      validator: (_rule, input, callback) => {
        const error = environmentSecretValueError(String(input ?? ''));
        error === undefined ? callback() : callback(new Error(error));
      },
      trigger: 'blur'
    }
  ]
}));
const visibleSecrets = computed(() =>
  secrets.value.filter(
    (secret) =>
      props.scopes.includes(secret.scope) &&
      (secret.scope !== 'NODE' || secret.nodeId === props.nodeId) &&
      (secret.scope !== 'WORKSPACE' ||
        (secret.nodeId === props.nodeId && secret.workspaceId === props.workspaceId)) &&
      (keyword.value.trim() === '' ||
        secret.name.toLowerCase().includes(keyword.value.trim().toLowerCase()))
  )
);
// Node/Workspace secret tabs must show the complete target configuration.
const targetScoped = computed(() => props.nodeId !== undefined || props.workspaceId !== undefined);
// Only the paginated management list offers server-side sorting.
const columnSortable = computed(() => (targetScoped.value ? false : 'custom'));
const sortBy = ref<string>();
const sortOrder = ref<string>();
const pagination = createManagementPageService<Secret>({
  read: (page) =>
    service.listPage(page, {
      keyword: keyword.value,
      scopes: props.scopes.join(','),
      sortBy: sortBy.value,
      sortOrder: sortOrder.value
    }),
  key: (secret) => secret.id,
  context: () =>
    JSON.stringify([
      props.nodeId,
      props.workspaceId,
      props.scopes,
      keyword.value,
      sortBy.value,
      sortOrder.value
    ])
});
watchManagementPageFailure(pagination);
const listUnavailable = computed(() =>
  targetScoped.value ? targetFeedback.failed.value : pagination.initialFailure.value
);
function resetWriteContext() {
  writeContext.abort();
  writeContext = new AbortController();
}
// The detail and editor own snapshots outside the list, including in-flight reveals.
function retireSecretAccess() {
  resetWriteContext();
  secretDetailsOpen.value = false;
  if (dialogOpen.value) {
    dialogOpen.value = false;
    clearForm();
  }
}
watch(
  pagination.failure,
  (failure) => {
    if (isAccessDenied(failure?.error)) retireSecretAccess();
  },
  { flush: 'sync' }
);
const writing = computed(() => saving.value || operationLoading.value);
const loading = computed(
  () => writing.value || (targetScoped.value ? targetLoading.value : pagination.loading.value)
);
const tableLoading = computed(() =>
  targetScoped.value
    ? targetLoading.value
    : pagination.loading.value && !pagination.loadingMore.value
);
const displayedSecrets = computed(() =>
  targetScoped.value ? visibleSecrets.value : pagination.items.value
);
watch([keyword, sortBy, sortOrder, () => props.scopes], () => {
  if (!targetScoped.value) void pagination.load(true);
});
function sortSecrets(input: { prop?: string; order?: string | null }): void {
  if (targetScoped.value) return;
  sortBy.value = input.order ? input.prop : undefined;
  sortOrder.value = input.order === 'descending' ? 'desc' : input.order ? 'asc' : undefined;
}

async function load(afterWrite = false): Promise<void> {
  const current = ++targetLoadSequence;
  if (!targetScoped.value) {
    targetLoading.value = false;
    if (afterWrite) await pagination.reloadAfterWrite();
    else await pagination.load(true);
    return;
  }
  targetLoading.value = !afterWrite;
  try {
    const result = await service.list(props.nodeId, props.workspaceId);
    if (current !== targetLoadSequence) return;
    secrets.value = result.secrets;
    targetFeedback.succeeded();
  } catch (caught) {
    if (current === targetLoadSequence) {
      if (isAccessDenied(caught)) retireSecretAccess();
      targetFeedback.rejected(caught, afterWrite);
      if (targetFeedback.failed.value) {
        secrets.value = [];
      }
    }
  } finally {
    if (current === targetLoadSequence) targetLoading.value = false;
  }
}

function openCreate(): void {
  editing.value = undefined;
  scope.value = props.scopes[0] ?? 'PERSONAL';
  name.value = '';
  value.value = '';
  emit('create');
  dialogOpen.value = true;
}

function openReplace(secret: Secret): void {
  editing.value = secret;
  scope.value = secret.scope;
  name.value = secret.name;
  value.value = '';
  dialogOpen.value = true;
}

function openSecretDetails(secret: Secret): void {
  clearRevealedValue();
  secretDetails.value = secret;
  secretDetailsOpen.value = true;
}

function clearRevealedValue(): void {
  revealRequest?.abort();
  revealRequest = undefined;
  revealingValue.value = false;
  revealedValue.value = undefined;
}

async function toggleRevealedValue(): Promise<void> {
  if (revealedValue.value !== undefined || revealRequest !== undefined) {
    clearRevealedValue();
    return;
  }
  const target = secretDetails.value;
  if (target === undefined || !secretDetailsOpen.value) return;
  const request = new AbortController();
  revealRequest = request;
  revealingValue.value = true;
  // The dialog owns the value; a response after hide or close must not restore it.
  try {
    const result = await service.reveal(target.id, request.signal);
    if (revealRequest === request) revealedValue.value = result.value;
  } catch (caught) {
    if (revealRequest === request) showMessage(message(caught), 'error', caught);
  } finally {
    if (revealRequest === request) {
      revealRequest = undefined;
      revealingValue.value = false;
    }
  }
}

function scopeLabel(scope: string): string {
  return (
    props.scopeLabel?.(scope) ??
    (scope === 'PERSONAL'
      ? translate('generated.environmentSecretManager.personal')
      : scope === 'NODE'
        ? translate('generated.environmentSecretManager.node')
        : scope === 'WORKSPACE'
          ? translate('generated.environmentSecretManager.workspace')
          : scope)
  );
}
function secretScopeLabel(secret: Secret): string {
  return scopeLabel(secret.scope);
}
function secretOwnerLabel(secret: Secret): string {
  return (
    props.ownerLabel?.(secret) ??
    (secret.scope === 'PERSONAL' ? translate('generated.environmentSecretManager.personal2') : '-')
  );
}
function secretVisibilityLabel(secret: Secret): string {
  return props.visibilityLabel?.(secret) ?? '-';
}

async function save(): Promise<void> {
  const form = formRef.value;
  const { signal } = writeContext;
  if (
    !form ||
    writing.value ||
    props.active === false ||
    props.writable === false ||
    !dialogOpen.value
  )
    return;
  saving.value = true;
  try {
    if (
      !(await form.validate().catch(() => false)) ||
      signal.aborted ||
      formRef.value !== form ||
      !dialogOpen.value
    )
      return;
    if (editing.value === undefined)
      await (props.submitCreate ?? service.create)({
        scope: scope.value,
        name: name.value.trim(),
        value: value.value,
        ...((scope.value === 'NODE' || scope.value === 'WORKSPACE') && props.nodeId !== undefined
          ? { nodeId: props.nodeId }
          : {}),
        ...(scope.value === 'WORKSPACE' && props.workspaceId !== undefined
          ? { workspaceId: props.workspaceId }
          : {})
      });
    else await service.replace(editing.value.id, value.value);
    if (formRef.value !== form) return;
    showMessage(
      translate(editing.value === undefined ? 'common.created' : 'common.saved'),
      'success'
    );
    dialogOpen.value = false;
    clearForm();
  } catch (caught) {
    if (formRef.value === form) showMessage(message(caught), 'error', caught);
    return;
  } finally {
    saving.value = false;
  }
  void load(true);
}

async function remove(secret: Secret): Promise<void> {
  if (confirmingDelete || writing.value || props.active === false || props.writable === false)
    return;
  const { signal } = writeContext;
  confirmingDelete = true;
  try {
    await MarMessageBox.confirm(
      translate(
        'generated.environmentSecretManager.deleteEnvironmentSecretNewConversationRunsAnd',
        { value0: secret.name }
      ),
      translate('generated.environmentSecretManager.deleteSecret'),
      {
        signal,
        submit: async () => {
          signal.throwIfAborted();
          operationLoading.value = true;
          try {
            await service.remove(secret.id);
          } finally {
            operationLoading.value = false;
          }
        },
        submitError: message,
        confirmButtonText: translate('generated.environmentSecretManager.deleteSecret2'),
        cancelButtonText: translate('generated.environmentSecretManager.cancel'),
        type: 'danger'
      }
    );
  } catch {
    return;
  } finally {
    confirmingDelete = false;
  }
  if (!signal.aborted) {
    showMessage(translate('common.deleted'), 'success');
    void load(true);
  }
}

function clearForm(): void {
  editing.value = undefined;
  name.value = '';
  value.value = '';
  emit('clearForm');
}

// Invalidate pending validation and confirmation, never a write already sent to the server.
watch(
  [
    () => props.nodeId,
    () => props.workspaceId,
    () => props.active,
    () => props.writable,
    () => props.scopes.join(',')
  ],
  resetWriteContext,
  { flush: 'sync' }
);
watch(
  secretDetailsOpen,
  (open) => {
    if (!open) {
      clearRevealedValue();
      secretDetails.value = undefined;
    }
  },
  { flush: 'sync' }
);
watch(
  () => [props.nodeId, props.workspaceId] as const,
  () => {
    secrets.value = [];
    targetFeedback.reset();
    dialogOpen.value = false;
    secretDetailsOpen.value = false;
    clearForm();
    void load();
  }
);
watch(
  () => props.active,
  (active) => {
    if (active === false) {
      dialogOpen.value = false;
      secretDetailsOpen.value = false;
      clearForm();
    }
  }
);
onMounted(() => {
  pagination.start();
  void load();
});
onUnmounted(() => {
  writeContext.abort();
  clearRevealedValue();
  targetLoadSequence += 1;
  pagination.dispose();
});

function message(error: unknown): string {
  return errorMessage(error);
}
</script>

<template>
  <MarLoadingPanel
    :loading="operationLoading && !tableLoading"
    variant="region"
    class="secret-manager"
    :aria-label="translate('generated.environmentSecretManager.environmentSecrets')"
  >
    <ResourceSecretToolbar
      v-if="targetScoped"
      v-model="keyword"
      :writable="writable !== false"
      :loading="loading"
      :writing="writing"
      @refresh="load"
      @create="openCreate"
    />
    <div v-else class="mar-management-list secret-controls">
      <div class="mar-filter-row">
        <label class="mar-filter-field"
          ><span>{{ translate('generated.environmentSecretManager.secretName') }}</span
          ><MarInput
            v-model="keyword"
            clearable
            :placeholder="translate('generated.environmentSecretManager.enterASecretName')"
            :clear-icon="marIcon('clear-input')"
        /></label>
      </div>
      <div class="mar-table-actions">
        <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="load()">{{
          translate('generated.environmentSecretManager.refresh')
        }}</MarButton>
        <MarButton
          v-if="writable !== false"
          type="primary"
          :icon="marIcon('plus')"
          :disabled="writing"
          @click="openCreate"
          >{{ translate('generated.environmentSecretManager.addSecret') }}</MarButton
        >
      </div>
    </div>
    <p
      v-if="targetScoped ? targetFeedback.stale.value : pagination.failure.value?.background"
      class="mar-list-stale"
      role="status"
    >
      {{ translate('common.listStale') }}
    </p>
    <MarTable
      :data="displayedSecrets"
      :aria-busy="tableLoading"
      class="clickable-rows secret-table"
      :aria-label="translate('generated.environmentSecretManager.environmentSecretList')"
      row-key="id"
      @row-click="openSecretDetails"
      @sort-change="sortSecrets"
    >
      <template v-if="listUnavailable" #empty><ManagementReadFailure @retry="load()" /></template>
      <template v-if="tableLoading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="name"
        :label="translate('generated.environmentSecretManager.name')"
        :sortable="columnSortable"
        min-width="150"
      >
        <template #default="{ row }">
          <MarButton
            link
            class="secret-name"
            v-tooltip="row.name"
            @click.stop="openSecretDetails(row)"
            >{{ row.name }}</MarButton
          >
        </template>
      </MarTableColumn>
      <MarTableColumn
        v-if="scopes.length > 1 || targetScoped"
        prop="scope"
        :label="translate('generated.environmentSecretManager.scope')"
        :sortable="columnSortable"
        width="100"
      >
        <template #default="{ row }">{{ secretScopeLabel(row) }}</template>
      </MarTableColumn>
      <MarTableColumn
        v-if="showOwnership === true"
        :label="translate('generated.environmentSecretManager.owner')"
        min-width="150"
      >
        <template #default="{ row }">
          {{ secretOwnerLabel(row) }}
        </template>
      </MarTableColumn>
      <MarTableColumn
        v-if="showOwnership === true"
        :label="translate('generated.environmentSecretManager.visibility')"
        width="110"
      >
        <template #default="{ row }">
          {{ secretVisibilityLabel(row) }}
        </template>
      </MarTableColumn>
      <MarTableColumn :label="translate('generated.environmentSecretManager.actions')" :width="180">
        <template #default="{ row }">
          <div class="mar-row-actions" @click.stop>
            <MarButton
              link
              :icon="marIcon('edit')"
              :disabled="writable === false || writing"
              @click="openReplace(row)"
              >{{ translate('generated.environmentSecretManager.updateValue') }}</MarButton
            >
            <MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="writable === false || writing"
              @click="remove(row)"
              >{{ translate('generated.environmentSecretManager.delete') }}</MarButton
            >
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
    <ManagementPagination
      v-if="!targetScoped"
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
      v-if="secretDetailsOpen && secretDetails"
      v-model="secretDetailsOpen"
      :title="secretDetails.name"
      width="min(720px, calc(100vw - 32px))"
      append-to-body
      @close="clearRevealedValue"
    >
      <MarDescriptions :column="1" border>
        <MarDescriptionsItem :label="translate('generated.environmentSecretManager.name')">
          <code>{{ secretDetails.name }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.environmentSecretManager.secretValue')">
          <div class="secret-value-field">
            <code v-if="revealedValue !== undefined" class="secret-value">{{ revealedValue }}</code>
            <span v-else aria-hidden="true">••••••••</span>
            <button
              class="mar-icon-button mar-icon-action mar-icon-action--inline"
              type="button"
              :aria-label="translate('generated.environmentSecretManager.showSecretValue')"
              :aria-pressed="revealedValue !== undefined"
              :aria-busy="revealingValue"
              v-tooltip="
                translate(
                  revealedValue !== undefined
                    ? 'generated.environmentSecretManager.hideSecretValue'
                    : 'generated.environmentSecretManager.showSecretValue'
                )
              "
              @click="toggleRevealedValue"
            >
              <MarBusyIndicator v-if="revealingValue" />
              <MarIcon v-else :name="revealedValue === undefined ? 'view' : 'view-off'" />
            </button>
          </div>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.environmentSecretManager.scope')">
          {{ secretScopeLabel(secretDetails) }}
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.environmentSecretManager.owner')">
          {{ secretOwnerLabel(secretDetails) }}
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.environmentSecretManager.visibility')">
          {{ secretVisibilityLabel(secretDetails) }}
        </MarDescriptionsItem>
      </MarDescriptions>
      <template #footer>
        <MarButton @click="secretDetailsOpen = false">{{ translate('common.close') }}</MarButton>
      </template>
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="dialogOpen"
      ref="editorDialog"
      v-model="dialogOpen"
      :doing="saving"
      :title="
        editing === undefined
          ? translate('generated.environmentSecretManager.addSecret2')
          : translate('generated.environmentSecretManager.updateSecretValue')
      "
      width="min(440px, calc(100vw - 32px))"
      append-to-body
      @closed="clearForm"
    >
      <MarForm
        ref="formRef"
        scroll-to-error
        :model="{ ...formContext, name, value }"
        :rules="rules"
        :disabled="saving || writable === false"
        label-position="top"
        @submit.prevent="save"
      >
        <MarFormItem
          v-if="editing === undefined && scopes.length > 1"
          :label="translate('generated.environmentSecretManager.scope2')"
        >
          <MarSelect
            v-model="scope"
            :placeholder="translate('generated.environmentSecretManager.selectAScope')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            ><MarOption v-for="item in scopes" :key="item" :value="item" :label="scopeLabel(item)"
          /></MarSelect>
        </MarFormItem>
        <slot
          v-if="editing === undefined"
          name="create-fields"
          :scope="scope"
          :disabled="saving || writable === false"
        />
        <MarFormItem
          :label="translate('generated.environmentSecretManager.environmentVariableName')"
          prop="name"
          ><MarInput
            v-model="name"
            :placeholder="
              translate('generated.environmentSecretManager.enterAnEnvironmentVariableName')
            "
            :disabled="editing !== undefined ? true : undefined"
            autocomplete="off"
        /></MarFormItem>
        <MarFormItem
          :label="translate('generated.environmentSecretManager.secretValue')"
          prop="value"
          ><MarInput
            v-model="value"
            :placeholder="translate('generated.environmentSecretManager.enterASecretValue')"
            type="text"
            name="environment-variable-value"
            autocomplete="off"
            :spellcheck="false"
        /></MarFormItem>
      </MarForm>
      <template #footer
        ><MarButton :disabled="saving" @click="editorDialog?.handleClose()">{{
          translate('generated.environmentSecretManager.cancel2')
        }}</MarButton
        ><MarButton type="primary" :loading="saving" :disabled="writable === false" @click="save">{{
          translate('generated.environmentSecretManager.save')
        }}</MarButton></template
      >
    </MarDialog>
  </MarLoadingPanel>
</template>

<style scoped>
.secret-controls {
  display: grid;
  gap: 12px;
  margin-bottom: 12px;
}
.secret-name {
  text-align: start;
}
.secret-value-field {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
  min-width: 0;
}
.secret-value-field > :first-child {
  align-self: center;
}
.secret-value {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.mar-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  white-space: nowrap;
}
</style>
