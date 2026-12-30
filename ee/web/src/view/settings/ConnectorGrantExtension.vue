<script setup lang="ts">
import { isAccessDenied } from '@myagentroam/web-core/api-error';
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import { grantUserOptions, readGrantUsers } from '@/service/resource-ownership-service';
import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue';
import type { FormInstance, FormRules } from '@myagentroam/mar-ui/form';
import { MarButton } from '@myagentroam/mar-ui/button';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import OrganizationPicker from '@myagentroam/web-core/OrganizationPicker.vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { marIcon } from '@myagentroam/mar-ui/icons';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import type { ConnectorInstance, NetworkProxySummary } from '@myagentroam/protocol';
import { confirmGrantRevocation } from '../../service/grant-revocation-service.js';
import { showMessage } from '@myagentroam/web-core/message-feedback';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';
import {
  organizationCascaderOptions,
  organizationDisplayLabel,
  type OrganizationSummary
} from '@/service/enterprise-management-service';
import { translate } from '@/service/locale-preference-service';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
}>();
interface Grant {
  id: string;
  targetType: 'USER' | 'ORGANIZATION';
  targetUserId?: number;
  targetOrganizationId?: number;
}
type User = import('@/service/resource-ownership-service').ResourceOwnerUser;
type SharedResource = ConnectorInstance | NetworkProxySummary | { miniAppId: string; name: string };
interface Opening {
  refreshSequence: number;
  stale?: boolean;
  revokingGrantIds: Set<string>;
  instance: SharedResource;
  scriptCapability: boolean;
  grants: readonly Grant[];
  organizations: readonly OrganizationSummary[];
  users: readonly User[];
  userLoadFailed: boolean;
  loading: boolean;
  saving: boolean;
  draft: {
    targetType: 'USER' | 'ORGANIZATION';
    targetUserId?: number;
    targetOrganizationId?: number;
  };
  close: () => void;
}
const opening = shallowRef<Opening>();
const dialogOpen = computed({
  get: () => opening.value !== undefined,
  set: (value) => {
    if (!value) opening.value?.close();
  }
});
const form = ref<FormInstance>();
const organizationOptions = computed(() =>
  organizationCascaderOptions(opening.value?.organizations ?? [])
);
const lifetime = new AbortController();
onBeforeUnmount(() => {
  lifetime.abort();
  opening.value = undefined;
});
const rules: FormRules = {
  targetOrganizationId: [
    {
      validator: (_rule, value, callback) =>
        opening.value?.draft.targetType !== 'ORGANIZATION' || value !== undefined
          ? callback()
          : callback(new Error(translate('marAgentModels.selectOrganization'))),
      trigger: 'change'
    }
  ],
  targetUserId: [
    {
      validator: (_rule, value, callback) =>
        opening.value?.draft.targetType !== 'USER' || value !== undefined
          ? callback()
          : callback(new Error(translate('marAgentModels.selectUser'))),
      trigger: 'change'
    }
  ]
};
function grantSubject(instance: SharedResource): Record<string, string> {
  if ('miniAppId' in instance) return { resourceType: 'MINI_APP', miniAppId: instance.miniAppId };
  return 'packageId' in instance
    ? { resourceType: 'CONNECTOR', connectorId: instance.id }
    : { resourceType: 'NETWORK_PROXY', networkProxyId: instance.id };
}
function query(instance: SharedResource): string {
  return new URLSearchParams(grantSubject(instance)).toString();
}
async function open(instance: SharedResource, scriptCapability = false): Promise<void> {
  const state = reactive<Opening>({
    refreshSequence: 0,
    revokingGrantIds: new Set<string>(),
    instance,
    scriptCapability,
    grants: [],
    organizations: [],
    users: [],
    userLoadFailed: false,
    loading: true,
    saving: false,
    draft: { targetType: 'ORGANIZATION' },
    close: () => {
      if (opening.value === state) opening.value = undefined;
    }
  });
  opening.value = state;
  try {
    const [grantResult, organizations, users] = await Promise.all([
      props.request<{ grants: readonly Grant[] }>(`/api/resource-grants?${query(instance)}`),
      props
        .request<{ organizations: readonly OrganizationSummary[] }>('/api/organizations')
        .catch(() => ({ organizations: [] as readonly OrganizationSummary[] })),
      readGrantUsers(props.request)
    ]);
    if (opening.value !== state) return;
    state.grants = grantResult.grants;
    state.organizations = organizations.organizations;
    state.users = users ?? [];
    state.userLoadFailed = users === null;
  } catch (error) {
    if (opening.value === state) {
      state.close();
      showMessage(errorMessage(error), 'error', error);
    }
  } finally {
    state.loading = false;
  }
}
async function refresh(state: Opening): Promise<void> {
  // Grants and per-row revocations can complete concurrently in the same dialog.
  const sequence = ++state.refreshSequence;
  try {
    const result = await props.request<{ grants: readonly Grant[] }>(
      `/api/resource-grants?${query(state.instance)}`
    );
    if (opening.value !== state || state.refreshSequence !== sequence) return;
    state.grants = result.grants;
    state.stale = false;
  } catch (error) {
    if (opening.value !== state || state.refreshSequence !== sequence) return;
    if (isAccessDenied(error)) state.close();
    else state.stale = true;
  }
}
async function create(): Promise<void> {
  const state = opening.value;
  if (!state || !props.writable || state.loading || state.saving) return;
  state.saving = true;
  try {
    if (
      !(await form.value?.validate().catch(() => false)) ||
      opening.value !== state ||
      !props.writable
    )
      return;
    await props.request('/api/resource-grants', {
      method: 'POST',
      body: JSON.stringify({
        ...grantSubject(state.instance),
        targetType: state.draft.targetType,
        targetUserId: state.draft.targetType === 'USER' ? state.draft.targetUserId : undefined,
        targetOrganizationId:
          state.draft.targetType === 'ORGANIZATION' ? state.draft.targetOrganizationId : undefined
      })
    });
    if (opening.value !== state) return;
    void refresh(state);
    showMessage(
      translate(
        'miniAppId' in state.instance ? 'miniApps.granted' : 'marAgentModels.connectorGrantCreated'
      ),
      'success'
    );
  } catch (error) {
    if (opening.value === state) showMessage(errorMessage(error), 'error', error);
  } finally {
    state.saving = false;
  }
}
async function revoke(grant: Grant): Promise<void> {
  const state = opening.value;
  if (!state || !props.writable || state.revokingGrantIds.has(grant.id)) return;
  state.revokingGrantIds.add(grant.id);
  try {
    await confirmGrantRevocation(
      translate(
        'miniAppId' in state.instance
          ? 'miniApps.revokeGrantPrompt'
          : 'generated.resourceSharingPage.afterRevocationTheTargetImmediatelyLosesDirect',
        {
          resource: 'packageId' in state.instance ? state.instance.packageId : state.instance.name,
          target:
            grant.targetType === 'USER'
              ? userLabel(grant.targetUserId)
              : organizationLabel(grant.targetOrganizationId)
        }
      ),
      translate('generated.resourceSharingPage.revokeGrant'),
      {
        signal: lifetime.signal,
        submit: async () => {
          if (
            opening.value !== state ||
            !props.writable ||
            !state.grants.some((item) => item.id === grant.id)
          )
            throw 'cancel';
          await props.request(`/api/resource-grants/${encodeURIComponent(grant.id)}`, {
            method: 'DELETE'
          });
        },
        confirmButtonText: translate('marAgentModels.revoke'),
        cancelButtonText: translate('marAgentModels.cancel')
      }
    );
    if (opening.value === state) {
      state.grants = state.grants.filter((row) => row.id !== grant.id);
      showMessage(translate('common.revoked'), 'success');
      void refresh(state);
    }
  } catch (error) {
    if (opening.value === state && error !== 'cancel' && error !== 'close')
      showMessage(errorMessage(error), 'error', error);
  } finally {
    state.revokingGrantIds.delete(grant.id);
  }
}
function organizationLabel(id: number | undefined): string {
  return id === undefined ? '—' : organizationDisplayLabel(opening.value?.organizations ?? [], id);
}
function userLabel(id: number | undefined): string {
  return opening.value?.users.find((user) => user.id === id)?.username ?? '—';
}
async function retryUsers(current: Opening) {
  current.loading = true;
  const users = await readGrantUsers(props.request);
  if (users) {
    current.users = users;
    current.userLoadFailed = false;
  }
  current.loading = false;
}
defineExpose({ open });
</script>

<template>
  <MarDialog
    :doing="opening.saving || opening.revokingGrantIds.size > 0"
    v-if="opening !== undefined"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-model="dialogOpen"
    :title="
      translate(
        'packageId' in opening.instance
          ? 'marAgentModels.connectorGrants'
          : 'miniAppId' in opening.instance
            ? 'miniApps.grants'
            : 'networkProxyManagement.grants'
      )
    "
    width="min(640px, calc(100vw - 32px))"
  >
    <p>
      {{ 'packageId' in opening.instance ? opening.instance.packageId : opening.instance.name }}
    </p>
    <p v-if="'miniAppId' in opening.instance" class="mar-form-hint">
      {{ translate('miniApps.grantScope') }}
    </p>
    <p v-if="opening.scriptCapability" class="mar-form-hint">
      {{ translate('marAgentModels.connectorScriptCredentialRisk') }}
    </p>
    <ManagementReadFailure
      v-if="opening.userLoadFailed"
      :message="translate('marAgentModels.userDirectoryFailed')"
      @retry="retryUsers(opening)"
    />
    <div v-mar-loading:region="opening.loading">
      <MarForm
        ref="form"
        scroll-to-error
        class="grant-create mar-ui-form-grid"
        :disabled="!writable || opening.loading || opening.saving"
        :model="opening.draft"
        :rules="rules"
        label-position="top"
      >
        <MarFormItem :label="translate('marAgentModels.targetType')">
          <MarSelect v-model="opening.draft.targetType" :suffix-icon="marIcon('chevron-down')">
            <MarOption value="ORGANIZATION" :label="translate('marAgentModels.organization')" />
            <MarOption value="USER" :label="translate('marAgentModels.user')" />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="opening.draft.targetType === 'ORGANIZATION'"
          prop="targetOrganizationId"
          :label="translate('marAgentModels.targetOrganization')"
        >
          <OrganizationPicker
            v-model="opening.draft.targetOrganizationId"
            :placeholder="translate('marAgentModels.selectOrganization')"
            :options="organizationOptions"
          />
        </MarFormItem>
        <MarFormItem v-else prop="targetUserId" :label="translate('marAgentModels.targetUser')">
          <MarSelect
            v-model="opening.draft.targetUserId"
            :disabled="opening.userLoadFailed"
            filterable
            :placeholder="translate('marAgentModels.selectUser')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="user in grantUserOptions(opening.users, opening.organizations)"
              :key="user.id"
              :value="user.id"
              :label="user.label"
            />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <ManagementReadFailure
        v-if="opening.stale"
        :message="translate('common.listStale')"
        @retry="refresh(opening)"
      />
      <MarTable :data="opening.grants" row-key="id">
        <MarTableColumn width="140" :label="translate('marAgentModels.targetType')">
          <template #default="{ row }">{{
            row.targetType === 'USER'
              ? translate('marAgentModels.user')
              : translate('marAgentModels.organization')
          }}</template>
        </MarTableColumn>
        <MarTableColumn min-width="200" :label="translate('marAgentModels.target')">
          <template #default="{ row }">{{
            row.targetType === 'USER'
              ? userLabel(row.targetUserId)
              : organizationLabel(row.targetOrganizationId)
          }}</template>
        </MarTableColumn>
        <MarTableColumn width="100" :label="translate('marAgentModels.actions')">
          <template #default="{ row }"
            ><MarButton
              link
              type="danger"
              :disabled="!writable"
              :icon="marIcon('delete')"
              :loading="opening.revokingGrantIds.has(row.id)"
              @click="revoke(row)"
              >{{ translate('marAgentModels.revoke') }}</MarButton
            ></template
          >
        </MarTableColumn>
      </MarTable>
    </div>
    <template #footer>
      <MarButton
        :disabled="opening.saving || opening.revokingGrantIds.size > 0"
        @click="opening.close"
        >{{ translate('marAgentModels.close') }}</MarButton
      >
      <MarButton
        type="primary"
        :loading="opening.saving"
        :disabled="!writable || opening.loading"
        @click="create"
      >
        {{ translate('common.grant') }}
      </MarButton>
    </template>
  </MarDialog>
</template>
<style scoped>
.grant-create {
  grid-template-columns: minmax(160px, 0.8fr) minmax(220px, 1.2fr);
  column-gap: 12px;
  margin-top: 16px;
}
@media (max-width: 700px) {
  .grant-create {
    grid-template-columns: 1fr;
  }
}
</style>
