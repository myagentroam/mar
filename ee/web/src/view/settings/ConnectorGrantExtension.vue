<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue';
import type { FormInstance, FormRules } from '@myagentroam/mar-ui/form';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { marIcon } from '@myagentroam/mar-ui/icons';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import type { ConnectorInstance } from '@myagentroam/protocol';
import { MarMessageBox } from '@myagentroam/web-core/MessageBoxService';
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
interface User {
  id: number;
  username: string;
  organizationId: number;
}
interface Opening {
  generation: number;
  instance: ConnectorInstance;
  scriptCapability: boolean;
  grants: readonly Grant[];
  organizations: readonly OrganizationSummary[];
  users: readonly User[];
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
let generation = 0;
const rules: FormRules = {
  targetOrganizationId: [
    {
      validator: (_rule, value, callback) =>
        opening.value?.draft.targetType !== 'ORGANIZATION' || value !== undefined
          ? callback()
          : callback(
              new Error(translate('generated.resourceSharingPage.selectATargetOrganization2'))
            ),
      trigger: 'change'
    }
  ],
  targetUserId: [
    {
      validator: (_rule, value, callback) =>
        opening.value?.draft.targetType !== 'USER' || value !== undefined
          ? callback()
          : callback(new Error(translate('generated.resourceSharingPage.selectATargetUser2'))),
      trigger: 'change'
    }
  ]
};
function query(instance: ConnectorInstance): string {
  return new URLSearchParams({ resourceType: 'CONNECTOR', connectorId: instance.id }).toString();
}
async function open(instance: ConnectorInstance, scriptCapability = false): Promise<void> {
  const current = ++generation;
  const state = reactive<Opening>({
    generation: current,
    instance,
    scriptCapability,
    grants: [],
    organizations: [],
    users: [],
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
      props
        .request<{ users: readonly User[] }>('/api/enterprise/users')
        .catch(() => ({ users: [] as readonly User[] }))
    ]);
    if (opening.value !== state) return;
    state.grants = grantResult.grants;
    state.organizations = organizations.organizations;
    state.users = users.users;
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
  const result = await props.request<{ grants: readonly Grant[] }>(
    `/api/resource-grants?${query(state.instance)}`
  );
  if (opening.value === state) state.grants = result.grants;
}
async function create(): Promise<void> {
  const state = opening.value;
  if (
    !state ||
    !props.writable ||
    state.saving ||
    !(await form.value?.validate().catch(() => false))
  )
    return;
  state.saving = true;
  try {
    if (opening.value !== state || !props.writable) return;
    await props.request('/api/resource-grants', {
      method: 'POST',
      body: JSON.stringify({
        resourceType: 'CONNECTOR',
        connectorId: state.instance.id,
        targetType: state.draft.targetType,
        targetUserId: state.draft.targetType === 'USER' ? state.draft.targetUserId : undefined,
        targetOrganizationId:
          state.draft.targetType === 'ORGANIZATION' ? state.draft.targetOrganizationId : undefined
      })
    });
    await refresh(state);
    showMessage(translate('marAgentModels.connectorGrantCreated'), 'success');
  } catch (error) {
    showMessage(errorMessage(error), 'error', error);
  } finally {
    state.saving = false;
  }
}
async function revoke(grant: Grant): Promise<void> {
  const state = opening.value;
  if (!state || !props.writable) return;
  try {
    await MarMessageBox.confirm(
      translate('generated.resourceSharingPage.afterRevocationTheTargetImmediatelyLosesDirect'),
      translate('generated.resourceSharingPage.revokeGrant'),
      {
        icon: marIcon('warning'),
        type: 'warning',
        confirmButtonText: translate('generated.resourceSharingPage.revoke2'),
        cancelButtonText: translate('generated.resourceSharingPage.cancel3')
      }
    );
    await props.request(`/api/resource-grants/${encodeURIComponent(grant.id)}`, {
      method: 'DELETE'
    });
    await refresh(state);
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') showMessage(errorMessage(error), 'error', error);
  }
}
function organizationLabel(id: number | undefined): string {
  return id === undefined ? '—' : organizationDisplayLabel(opening.value?.organizations ?? [], id);
}
function userLabel(id: number | undefined): string {
  return opening.value?.users.find((user) => user.id === id)?.username ?? '—';
}
defineExpose({ open });
</script>

<template>
  <MarDialog
    v-if="opening !== undefined"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-model="dialogOpen"
    :title="translate('marAgentModels.connectorGrants')"
    width="min(620px, calc(100vw - 32px))"
  >
    <p>{{ opening.instance.packageId }}</p>
    <MarAlert
      v-if="opening.scriptCapability"
      type="warning"
      :title="translate('marAgentModels.connectorScriptCredentialRisk')"
      :closable="false"
    />
    <MarForm ref="form" :model="opening.draft" :rules="rules" label-position="top">
      <MarFormItem :label="translate('generated.resourceSharingPage.targetType2')">
        <MarSelect
          v-model="opening.draft.targetType"
          :disabled="opening.saving"
          :suffix-icon="marIcon('chevron-down')"
        >
          <MarOption
            value="ORGANIZATION"
            :label="translate('generated.resourceSharingPage.organization4')"
          />
          <MarOption value="USER" :label="translate('generated.resourceSharingPage.user2')" />
        </MarSelect>
      </MarFormItem>
      <MarFormItem
        v-if="opening.draft.targetType === 'ORGANIZATION'"
        prop="targetOrganizationId"
        :label="translate('generated.resourceSharingPage.targetOrganization')"
      >
        <MarCascader
          v-model="opening.draft.targetOrganizationId"
          :options="organizationOptions"
          :props="{ checkStrictly: true, emitPath: false }"
          filterable
        />
      </MarFormItem>
      <MarFormItem
        v-else
        prop="targetUserId"
        :label="translate('generated.resourceSharingPage.targetUser')"
      >
        <MarSelect v-model="opening.draft.targetUserId" :suffix-icon="marIcon('chevron-down')">
          <MarOption
            v-for="user in opening.users"
            :key="user.id"
            :value="user.id"
            :label="`${user.username} · ${organizationLabel(user.organizationId)}`"
          />
        </MarSelect>
      </MarFormItem>
      <MarButton type="primary" :loading="opening.saving" :disabled="!writable" @click="create">{{
        translate('generated.resourceSharingPage.grantAccess')
      }}</MarButton>
    </MarForm>
    <MarTable :data="opening.grants" row-key="id">
      <MarTableColumn :label="translate('generated.resourceSharingPage.targetType2')">
        <template #default="{ row }">{{
          row.targetType === 'USER'
            ? translate('generated.resourceSharingPage.user2')
            : translate('generated.resourceSharingPage.organization4')
        }}</template>
      </MarTableColumn>
      <MarTableColumn :label="translate('generated.resourceSharingPage.target')">
        <template #default="{ row }">{{
          row.targetType === 'USER'
            ? userLabel(row.targetUserId)
            : organizationLabel(row.targetOrganizationId)
        }}</template>
      </MarTableColumn>
      <MarTableColumn v-if="writable" :label="translate('generated.resourceSharingPage.actions2')">
        <template #default="{ row }"
          ><MarButton link type="danger" @click="revoke(row)">{{
            translate('generated.resourceSharingPage.revoke2')
          }}</MarButton></template
        >
      </MarTableColumn>
    </MarTable>
    <template #footer
      ><MarButton @click="opening = undefined">{{
        translate('generated.resourceSharingPage.close4')
      }}</MarButton></template
    >
  </MarDialog>
</template>
