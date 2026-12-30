<script setup lang="ts">
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { isAccessDenied } from '../../util/api-error.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import ManagementScope from '../settings/ManagementScope.vue';
import { createOwnershipFilter } from '../settings/ownership-filter.js';
import type { OrganizationCascaderOption } from '../../service/organization-label.js';
import OrganizationPicker from '../common/OrganizationPicker.vue';
import '../../styles/management-detail.css';
import ManagementDetailButton from './ManagementDetailButton.vue';
import ManagementPagination from './ManagementPagination.vue';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '../../service/management-url-service.js';
import {
  MANAGEMENT_PAGE_SIZE,
  createManagementPaginationService,
  managementPageItems
} from '../../service/management-pagination-service.js';
import { socks5InputProps } from '../../util/socks5-input.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { marIcon } from '@myagentroam/mar-ui/icons';
import {
  modelSocks5UrlSchema,
  type NetworkProxySummary,
  type NetworkProxyImpact,
  type ResourceOwnership
} from '@myagentroam/protocol';
import { networkProxyOwnerLabel } from './network-proxy-owner-label.js';
import NetworkProxyDeleteImpact from './NetworkProxyDeleteImpact.vue';
import { h, computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { managementDateTime } from '../../util/time-presentation.js';
import { errorMessage } from '../../util/workbench-presentation.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { submissionUnknown } from '../../service/dialog-submission.js';
import { errorSummary } from '../../util/error-presentation.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  createNetworkProxy,
  deleteNetworkProxy,
  getNetworkProxyImpact,
  listNetworkProxies,
  testNetworkProxy,
  updateNetworkProxy
} from '../../service/network-proxy-service.js';

const props = defineProps<{
  organizationScope?: boolean;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly userId?: number | undefined;
  readonly organizationOptions?: readonly OrganizationCascaderOption[];
  readonly ownershipLabel?: (ownership: ResourceOwnership) => string;
}>();
const {
  scopes: managementScopes,
  scope: managementScope,
  matches
} = createOwnershipFilter(() => props.organizationScope === true);

const proxies = ref<readonly NetworkProxySummary[]>([]);
const pagination = createManagementPaginationService();
const initial = managementUrlValues('network-proxies', ['keyword', 'status']);
const search = ref(initial.keyword ?? '');
const status = ref(
  initial.status === 'enabled' || initial.status === 'disabled' ? initial.status : ''
);
const filtered = computed(() =>
  proxies.value.filter(
    (item) =>
      matches(item) &&
      (!status.value || item.enabled === (status.value === 'enabled')) &&
      item.name.toLowerCase().includes(search.value.trim().toLowerCase())
  )
);
const visible = computed(() => managementPageItems(filtered.value, pagination));
watch([search, status, managementScope], () => {
  pagination.reset();
  replaceManagementUrlValues('network-proxies', { keyword: search.value, status: status.value });
});
const details = ref<NetworkProxySummary>();
const impact = ref<NetworkProxyImpact>();
const impactError = ref<unknown>();
let detailRequest = 0;
async function inspect(proxy: NetworkProxySummary) {
  const request = ++detailRequest;
  details.value = proxy;
  impact.value = undefined;
  impactError.value = undefined;
  try {
    const result = await getNetworkProxyImpact(props.request, proxy.id);
    if (request === detailRequest) impact.value = result;
  } catch (error) {
    if (request === detailRequest) impactError.value = error;
  }
}
function closeDetails() {
  detailRequest++;
  details.value = undefined;
  impact.value = undefined;
  impactError.value = undefined;
}

const loading = ref(false);
const listState = ref<'initial' | 'ready' | 'failed'>('initial');
let readSequence = 0;

const saving = ref(false);
const testingIds = reactive(new Set<string>());
const checkingImpactId = ref<string>();
const testingDraft = ref(false);
const dialogOpen = ref(false);
const editing = ref<NetworkProxySummary>();
const formRef = ref<FormInstance>();
const form = reactive({
  name: '',
  socks5Url: '',
  enabled: true,
  ownerType: 'PERSONAL' as 'PERSONAL' | 'ORGANIZATION',
  ownerOrganizationId: undefined as number | undefined
});
const lifetime = new AbortController();
const removing = ref(false);
const busy = computed(() => saving.value || testingDraft.value || removing.value);
const rules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      whitespace: true,
      max: 128,
      message: translate('networkProxyManagement.nameRequired'),
      trigger: 'blur'
    }
  ],
  socks5Url: [
    {
      validator: (_rule, value: unknown, callback) => {
        const url = typeof value === 'string' ? value.trim() : '';
        if (url.length === 0 && editing.value !== undefined) return callback();
        if (url.length > 0 && modelSocks5UrlSchema.safeParse(url).success) return callback();
        return callback(
          new Error(
            url.length === 0
              ? translate('networkProxyManagement.socks5UrlRequired')
              : translate('networkProxyManagement.socks5UrlInvalid')
          )
        );
      },
      trigger: 'blur'
    }
  ],
  ownerOrganizationId: [
    {
      validator: (_rule, value: unknown, callback) =>
        form.ownerType !== 'ORGANIZATION' || (typeof value === 'number' && value > 0)
          ? callback()
          : callback(new Error(translate('networkProxyManagement.organizationRequired'))),
      trigger: 'change'
    }
  ]
}));

// Only the latest read can replace the list or end a foreground wait.
async function load(background = false): Promise<void> {
  const sequence = ++readSequence;
  loading.value = !background;
  try {
    const rows = await listNetworkProxies(props.request);
    if (sequence !== readSequence || lifetime.signal.aborted) return;
    proxies.value = rows;
    listState.value = 'ready';
    pagination.reconcile(filtered.value.length);
  } catch (error) {
    if (sequence !== readSequence || lifetime.signal.aborted) return;
    if (isAccessDenied(error)) {
      proxies.value = [];
      closeDetails();
      closeDialog();
      listState.value = 'failed';
    } else if (listState.value !== 'ready') listState.value = 'failed';
    else if (!background) showMessage(translate('common.refreshFailed'), 'error', error);
  } finally {
    if (sequence === readSequence) loading.value = false;
  }
}

function applyWrite(id: string, result: string, updated?: NetworkProxySummary) {
  const rows = [...proxies.value];
  const index = rows.findIndex((row) => row.id === id);
  if (updated && index < 0) rows.unshift(updated);
  else if (updated) rows[index] = updated;
  else if (index >= 0) rows.splice(index, 1);
  proxies.value = rows;
  pagination.reconcile(filtered.value.length);
  showMessage(result, 'success');
  void load(true);
}

function clearDraft(): void {
  form.name = '';
  form.socks5Url = '';
  form.enabled = true;
  form.ownerType = managementScope.value;
  form.ownerOrganizationId = undefined;
  editing.value = undefined;
}

function openCreate(): void {
  clearDraft();
  dialogOpen.value = true;
}

function openEdit(proxy: NetworkProxySummary): void {
  clearDraft();
  editing.value = proxy;
  form.name = proxy.name;
  form.enabled = proxy.enabled;
  form.ownerType = proxy.ownership.ownerType;
  form.ownerOrganizationId =
    proxy.ownership.ownerType === 'ORGANIZATION' ? proxy.ownership.ownerOrganizationId : undefined;
  dialogOpen.value = true;
}

function closeDialog(): void {
  if (busy.value) return;
  dialogOpen.value = false;
  clearDraft();
}

function ownership(): ResourceOwnership | undefined {
  if (form.ownerType === 'ORGANIZATION') {
    return form.ownerOrganizationId === undefined
      ? undefined
      : { ownerType: 'ORGANIZATION', ownerOrganizationId: form.ownerOrganizationId };
  }
  return props.userId === undefined
    ? undefined
    : { ownerType: 'PERSONAL', ownerUserId: props.userId };
}

function ownerLabel(proxy: NetworkProxySummary): string {
  return networkProxyOwnerLabel(proxy.ownership, props.ownershipLabel);
}

async function save(): Promise<void> {
  if (!props.writable || busy.value) return;
  const current = editing.value;
  const valid = await formRef.value?.validate().catch(() => false);
  if (!valid || !props.writable || !dialogOpen.value || busy.value || lifetime.signal.aborted)
    return;
  const name = form.name.trim();
  saving.value = true;
  let updated: NetworkProxySummary;
  try {
    if (current === undefined) {
      const selectedOwnership = ownership();
      if (selectedOwnership === undefined) return;
      updated = await createNetworkProxy(props.request, {
        name,
        ownership: selectedOwnership,
        socks5Url: form.socks5Url.trim(),
        enabled: form.enabled
      });
      managementScope.value = selectedOwnership.ownerType;
    } else {
      const socks5Url = form.socks5Url.trim();
      updated = await updateNetworkProxy(props.request, current.id, {
        revision: current.revision,
        name,
        enabled: form.enabled,
        ...(socks5Url.length === 0 ? {} : { socks5Url })
      });
    }
  } catch (error) {
    if (submissionUnknown(error))
      showMessage(translate('common.submissionUnknown'), 'warning', error);
    else
      showMessage(
        translate('networkProxyManagement.saveFailed', { reason: errorSummary(error) }),
        'error',
        error
      );
    return;
  } finally {
    saving.value = false;
  }
  const result = translate(
    current === undefined ? 'networkProxyManagement.created' : 'networkProxyManagement.updated'
  );
  if (lifetime.signal.aborted) return showMessage(result, 'success');
  closeDialog();
  applyWrite(updated.id, result, updated);
}

async function testDraft(): Promise<void> {
  if (busy.value) return;
  const valid = await formRef.value?.validate().catch(() => false);
  if (!valid || busy.value || !props.writable || !dialogOpen.value || lifetime.signal.aborted)
    return;
  testingDraft.value = true;
  try {
    const url = form.socks5Url.trim();
    const result =
      url.length > 0
        ? await testNetworkProxy(props.request, { socks5Url: url })
        : editing.value === undefined
          ? undefined
          : await testNetworkProxy(props.request, { id: editing.value.id });
    if (result !== undefined)
      showMessage(
        translate('networkProxyManagement.testSucceeded', { durationMs: result.durationMs }),
        'success'
      );
  } catch (error) {
    showMessage(
      translate('networkProxyManagement.testFailed', { reason: errorSummary(error) }),
      'error',
      error
    );
  } finally {
    testingDraft.value = false;
  }
}

async function testExisting(proxy: NetworkProxySummary): Promise<void> {
  if (testingIds.has(proxy.id) || busy.value) return;
  testingIds.add(proxy.id);
  try {
    const result = await testNetworkProxy(props.request, { id: proxy.id });
    showMessage(
      translate('networkProxyManagement.rowTestResult', {
        name: proxy.name,
        result: translate('networkProxyManagement.testSucceeded', { durationMs: result.durationMs })
      }),
      'success'
    );
  } catch (error) {
    showMessage(
      translate('networkProxyManagement.rowTestResult', {
        name: proxy.name,
        result: translate('networkProxyManagement.testFailed', { reason: errorSummary(error) })
      }),
      'error',
      error
    );
  } finally {
    testingIds.delete(proxy.id);
  }
}

async function remove(proxy: NetworkProxySummary): Promise<void> {
  if (!props.writable || testingIds.has(proxy.id) || busy.value) return;
  removing.value = true;
  checkingImpactId.value = proxy.id;
  try {
    const impact = await getNetworkProxyImpact(props.request, proxy.id);
    if (lifetime.signal.aborted || !props.writable) return;
    checkingImpactId.value = undefined;
    const message = impact.referenceCount
      ? h(NetworkProxyDeleteImpact, { name: proxy.name, impact })
      : translate('networkProxyManagement.removeEmpty', { name: proxy.name });
    await MarMessageBox.confirm(message, translate('networkProxyManagement.removeTitle'), {
      type: 'danger',
      confirmButtonText: translate('networkProxyManagement.remove'),
      cancelButtonText: translate('common.cancel'),
      signal: lifetime.signal,
      submit: async () => {
        if (!props.writable) throw 'cancel';
        await deleteNetworkProxy(props.request, proxy.id, proxy.revision, impact.referenceCount);
      }
    });
    if (lifetime.signal.aborted) return;
    applyWrite(proxy.id, translate('networkProxyManagement.removed'));
  } catch (error) {
    if (lifetime.signal.aborted || error === 'cancel' || error === 'close') return;
    showMessage(errorMessage(error), 'error', error);
  } finally {
    checkingImpactId.value = undefined;
    removing.value = false;
  }
}

watch(
  () => form.ownerType,
  (ownerType) => {
    if (ownerType !== 'ORGANIZATION') form.ownerOrganizationId = undefined;
  }
);
watch(dialogOpen, (open) => {
  if (!open) clearDraft();
});
watch(
  () => props.writable,
  (writable) => {
    if (!writable && dialogOpen.value && !busy.value) closeDialog();
  }
);
onMounted(() => {
  pagination.start();
  void load();
});
onBeforeUnmount(() => {
  closeDetails();
  lifetime.abort();
  pagination.dispose();
  clearDraft();
});
</script>

<template>
  <section class="mar-management-page mar-management-list">
    <ManagementScope v-model="managementScope" resource="proxy" :scopes="managementScopes" />
    <div class="mar-filter-row">
      <label class="mar-filter-field">
        <span>{{
          translate('common.filterLabel', { label: translate('networkProxyManagement.name') })
        }}</span>
        <MarInput
          v-model="search"
          clearable
          :clear-icon="marIcon('clear-input')"
          :placeholder="translate('networkProxyManagement.search')"
          :aria-label="translate('networkProxyManagement.search')"
        />
      </label>
      <label class="mar-filter-field">
        <span>{{
          translate('common.filterLabel', { label: translate('networkProxyManagement.status') })
        }}</span>
        <MarSelect
          v-model="status"
          clearable
          :placeholder="translate('generated.resourceSharingPage.selectAStatus')"
          :aria-label="translate('networkProxyManagement.status')"
        >
          <MarOption
            v-for="key in ['enabled', 'disabled']"
            :key="key"
            :value="key"
            :label="translate('networkProxyManagement.' + key)"
          />
        </MarSelect>
      </label>
    </div>
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="loading || removing" @click="load()">{{
        translate('networkProxyManagement.refresh')
      }}</MarButton>
      <MarButton
        type="primary"
        :icon="marIcon('plus')"
        :disabled="!writable || removing || userId === undefined"
        @click="openCreate"
        >{{ translate('networkProxyManagement.add') }}</MarButton
      >
    </div>

    <p
      v-if="listState === 'failed' && visible.length"
      class="network-proxy-management__empty"
      role="status"
    >
      {{ translate('networkProxyManagement.partial') }}
    </p>
    <MarTable
      class="clickable-rows"
      @row-click="inspect"
      :data="visible"
      row-key="id"
      :aria-busy="loading"
    >
      <template v-if="loading" #loading>
        <span role="progressbar" :aria-label="translate('common.loading')">
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </span>
      </template>
      <template v-if="listState === 'failed'" #empty>
        <ManagementReadFailure @retry="load()" />
      </template>
      <template v-else-if="proxies.length && (search.trim() || status)" #empty>
        <p class="network-proxy-management__empty">
          {{ translate('networkProxyManagement.empty') }}
        </p>
      </template>
      <MarTableColumn :label="translate('networkProxyManagement.name')" min-width="180">
        <template #default="{ row }">
          <ManagementDetailButton @open="inspect(row)">{{ row.name }}</ManagementDetailButton>
        </template>
      </MarTableColumn>
      <MarTableColumn :label="translate('networkProxyManagement.owner')" min-width="150">
        <template #default="{ row }">{{ ownerLabel(row) }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('networkProxyManagement.status')" min-width="110">
        <template #default="{ row }">
          <MarTag :type="row.enabled ? 'success' : 'info'">
            {{
              translate(
                row.enabled ? 'networkProxyManagement.enabled' : 'networkProxyManagement.disabled'
              )
            }}
          </MarTag>
        </template>
      </MarTableColumn>
      <MarTableColumn :label="translate('networkProxyManagement.updatedAt')" min-width="170">
        <template #default="{ row }">{{ managementDateTime(row.updatedAt) }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('networkProxyManagement.actions')" min-width="380">
        <template #default="{ row }">
          <div class="mar-row-actions mar-row-actions--wrap" @click.stop>
            <MarButton
              link
              :icon="marIcon('edit')"
              :disabled="!writable || testingIds.has(row.id) || busy"
              @click="openEdit(row)"
              >{{ translate('networkProxyManagement.edit') }}</MarButton
            >
            <slot name="resource-actions" :proxy="row" />
            <MarButton
              link
              :loading="testingIds.has(row.id)"
              :disabled="testingIds.has(row.id) || busy"
              @click="testExisting(row)"
              >{{ translate('networkProxyManagement.test') }}</MarButton
            >
            <MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :loading="checkingImpactId === row.id"
              :disabled="!writable || testingIds.has(row.id) || busy"
              @click="remove(row)"
              >{{ translate('networkProxyManagement.remove') }}</MarButton
            >
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
    <ManagementPagination
      v-if="filtered.length > MANAGEMENT_PAGE_SIZE"
      :total="filtered.length"
      :mobile="pagination.mobileViewport.value"
      :mobile-visible-count="pagination.mobileVisibleCount.value"
      :page="pagination.page.value"
      :loading="loading"
      :has-more="visible.length < filtered.length"
      @page="pagination.setPage"
      @load-more="pagination.loadMore"
    />
    <slot name="extensions" />
    <MarDialog
      v-if="details"
      :model-value="true"
      @update:model-value="closeDetails"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      :title="translate('networkProxyManagement.details')"
      width="min(720px, calc(100vw - 32px))"
    >
      <MarDescriptions class="mar-detail-descriptions" :column="1" border>
        <MarDescriptionsItem :label="translate('networkProxyManagement.name')">{{
          details.name
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('networkProxyManagement.objectId')">{{
          details.id
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('networkProxyManagement.owner')">{{
          ownerLabel(details)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('networkProxyManagement.status')">{{
          translate(
            details.enabled ? 'networkProxyManagement.enabled' : 'networkProxyManagement.disabled'
          )
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('networkProxyManagement.createdAt')">{{
          managementDateTime(details.createdAt)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('networkProxyManagement.updatedAt')">{{
          managementDateTime(details.updatedAt)
        }}</MarDescriptionsItem>
      </MarDescriptions>
      <h3 class="network-proxy-management__references">
        {{ translate('networkProxyManagement.references') }}
      </h3>
      <MarAlert v-if="impactError" type="error" :closable="false">
        <div class="network-proxy-management__failure">
          <span>{{ errorMessage(impactError) }}</span
          ><MarButton @click="inspect(details)">{{
            translate('networkProxyManagement.retry')
          }}</MarButton>
        </div>
      </MarAlert>
      <MarTable v-else :data="impact?.items ?? []" :aria-busy="!impact"
        ><template v-if="!impact" #loading
          ><span role="progressbar" :aria-label="translate('common.loading')"
            ><MarBusyIndicator class="mar-read-loading-indicator" /></span></template
        ><MarTableColumn :label="translate('networkProxyManagement.kind')"
          ><template #default="{ row }">{{
            translate('networkProxyManagement.' + row.type)
          }}</template></MarTableColumn
        ><MarTableColumn :label="translate('networkProxyManagement.name')"
          ><template #default="{ row }">{{
            row.name ?? translate('networkProxyManagement.hidden')
          }}</template></MarTableColumn
        ></MarTable
      >
    </MarDialog>
    <MarDialog
      v-if="dialogOpen"
      v-model="dialogOpen"
      :doing="saving || testingDraft"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      :title="
        translate(editing ? 'networkProxyManagement.editTitle' : 'networkProxyManagement.addTitle')
      "
      width="min(640px, calc(100vw - 32px))"
    >
      <MarForm
        ref="formRef"
        :model="form"
        :rules="rules"
        :disabled="!writable || busy"
        scroll-to-error
        class="mar-ui-form-grid network-proxy-management__form"
        label-position="top"
      >
        <MarFormItem :label="translate('networkProxyManagement.name')" prop="name">
          <MarInput v-model="form.name" maxlength="128" />
        </MarFormItem>
        <MarFormItem
          :label="translate('networkProxyManagement.socks5Url')"
          prop="socks5Url"
          :hint="
            translate(
              editing ? 'networkProxyManagement.keepUrlHint' : 'networkProxyManagement.urlHint'
            )
          "
        >
          <MarInput
            v-model="form.socks5Url"
            v-bind="socks5InputProps()"
            :placeholder="
              translate(
                editing
                  ? 'networkProxyManagement.keepUrlPlaceholder'
                  : 'networkProxyManagement.urlPlaceholder'
              )
            "
          />
        </MarFormItem>
        <MarFormItem
          v-if="!editing && organizationOptions?.length"
          :label="translate('networkProxyManagement.ownerType')"
        >
          <MarSelect
            v-model="form.ownerType"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              :label="translate('networkProxyManagement.personalOwner')"
              value="PERSONAL"
            />
            <MarOption
              :label="translate('networkProxyManagement.organizationOwner')"
              value="ORGANIZATION"
            />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="!editing && form.ownerType === 'ORGANIZATION'"
          :label="translate('networkProxyManagement.organizationOwner')"
          prop="ownerOrganizationId"
        >
          <OrganizationPicker
            v-model="form.ownerOrganizationId"
            :options="organizationOptions ?? []"
          />
        </MarFormItem>
        <MarFormItem v-if="editing" :label="translate('networkProxyManagement.owner')">
          <MarInput :model-value="ownerLabel(editing)" disabled />
        </MarFormItem>
        <MarFormItem :label="translate('networkProxyManagement.status')">
          <MarSwitch v-model="form.enabled" />
        </MarFormItem>
      </MarForm>
      <template #footer>
        <MarButton :disabled="busy" @click="closeDialog">{{
          translate('common.cancel')
        }}</MarButton>
        <MarButton :loading="testingDraft" :disabled="busy || !writable" @click="testDraft">{{
          translate('networkProxyManagement.test')
        }}</MarButton>
        <MarButton type="primary" :loading="saving" :disabled="!writable || busy" @click="save">{{
          translate('common.save')
        }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.network-proxy-management__references {
  margin: 16px 0 8px;
  font-size: inherit;
}
.network-proxy-management__failure {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: space-between;
  flex-wrap: wrap;
}

.network-proxy-management__empty {
  margin: 0;
  padding: 12px;
  color: var(--mar-text-secondary);
}

.network-proxy-management__form {
  grid-template-columns: minmax(0, 1fr);
}
</style>
