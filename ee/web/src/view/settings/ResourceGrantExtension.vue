<script setup lang="ts">
import { isAccessDenied } from '@myagentroam/web-core/api-error';
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import { grantUserOptions, readGrantUsers } from '@/service/resource-ownership-service';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import OrganizationPicker from '@myagentroam/web-core/OrganizationPicker.vue';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormRules, type FormInstance } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, ref } from 'vue';
import { confirmGrantRevocation } from '../../service/grant-revocation-service.js';
import {
  organizationCascaderOptions,
  organizationDisplayLabel,
  type OrganizationSummary
} from '@/service/enterprise-management-service';
import type {
  EnterpriseResourceRow,
  ResourceOwnerUser
} from '@/service/resource-ownership-service';
import { translate } from '@/service/locale-preference-service';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';
const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  organizations: readonly OrganizationSummary[];
  users: readonly ResourceOwnerUser[];
}>();
interface Grant {
  id: string;
  targetType: 'USER' | 'ORGANIZATION';
  targetUserId?: number;
  targetOrganizationId?: number;
}
const directory = ref<readonly ResourceOwnerUser[] | null>(null);
async function loadUsers(signal: AbortSignal) {
  const users = await readGrantUsers(props.request);
  if (!signal.aborted) directory.value = users;
}
const selected = ref<EnterpriseResourceRow>();
// Reopening even the same row starts a new draft. Only its own requests may update it.
let opening: AbortController | undefined;
let readSequence = 0;
const loading = ref(false);
const creating = ref(false);
const revoking = ref<string>();
const busy = computed(() => loading.value || creating.value || revoking.value !== undefined);
function closeShare() {
  opening?.abort();
  opening = undefined;
  loading.value = false;
  creating.value = false;
  revoking.value = undefined;
  selected.value = undefined;
  grants.value = [];
  targetType.value = 'ORGANIZATION';
  targetUserId.value = undefined;
  targetOrganizationId.value = undefined;
}
onBeforeUnmount(closeShare);
const grants = ref<readonly Grant[]>([]);
const targetType = ref<'USER' | 'ORGANIZATION'>('ORGANIZATION');
const targetUserId = ref<number>();
const targetOrganizationId = ref<number>();
const grantFormRef = ref<FormInstance>();
const organizationOptions = computed(() => organizationCascaderOptions(props.organizations));
const path = (id: number) => organizationDisplayLabel(props.organizations, id);
const shareOpen = computed({
  get: () => selected.value !== undefined,
  set: (value) => {
    if (!value) closeShare();
  }
});
const grantRules = computed<FormRules>(() => ({
  targetOrganizationId: [
    {
      validator: (_rule, _value, callback) =>
        targetType.value !== 'ORGANIZATION' || targetOrganizationId.value !== undefined
          ? callback()
          : callback(
              new Error(translate('generated.resourceSharingPage.selectATargetOrganization'))
            ),
      trigger: 'change'
    }
  ],
  targetUserId: [
    {
      validator: (_rule, _value, callback) =>
        targetType.value !== 'USER' || targetUserId.value !== undefined
          ? callback()
          : callback(new Error(translate('generated.resourceSharingPage.selectATargetUser'))),
      trigger: 'change'
    }
  ]
}));
async function openShare(row: EnterpriseResourceRow): Promise<void> {
  closeShare();
  opening = new AbortController();
  selected.value = row;
  directory.value = null;
  await Promise.all([refreshGrants(row, opening.signal), loadUsers(opening.signal)]);
}
const grantsStale = ref(false);
async function refreshGrants(row: EnterpriseResourceRow, signal: AbortSignal, afterWrite = false) {
  // A completed write can supersede the initial read of a reopened dialog.
  const sequence = ++readSequence;
  const current = () => !signal.aborted && sequence === readSequence;
  loading.value = !afterWrite;
  grantsStale.value = false;
  const query = new URLSearchParams({ resourceType: row.resourceType, nodeId: row.nodeId });
  if (row.workspaceId) query.set('workspaceId', row.workspaceId);
  try {
    const result = await props.request<{ grants: readonly Grant[] }>(
      `/api/resource-grants?${query}`,
      { signal }
    );
    if (current()) grants.value = result.grants;
  } catch (error) {
    if (!current()) return;
    if (afterWrite) {
      if (isAccessDenied(error)) closeShare();
      else grantsStale.value = true;
      return;
    }
    closeShare();
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.resourceSharingPage.unableToLoadGrants'),
      'error',
      error
    );
  } finally {
    if (current()) loading.value = false;
  }
}
// The submitted target outlives the form. Only the current opening owns its draft.
async function writeGrant(row: EnterpriseResourceRow, target: Omit<Grant, 'id'>, grantId?: string) {
  const label =
    target.targetType === 'USER'
      ? ((directory.value ?? props.users).find((user) => user.id === target.targetUserId)
          ?.username ?? String(target.targetUserId))
      : path(target.targetOrganizationId!);
  const context = { resource: row.label, target: label };
  try {
    if (grantId !== undefined) {
      const signal = opening?.signal;
      if (!signal) return;
      await confirmGrantRevocation(
        translate(
          'generated.resourceSharingPage.afterRevocationTheTargetImmediatelyLosesDirect',
          context
        ),
        translate('generated.resourceSharingPage.revokeGrant'),
        {
          signal,
          confirmButtonText: translate('generated.resourceSharingPage.revoke'),
          cancelButtonText: translate('generated.resourceSharingPage.cancel3'),
          submit: async () => {
            if (!props.writable || !grants.value.some((item) => item.id === grantId))
              throw 'cancel';
            await props.request(`/api/resource-grants/${encodeURIComponent(grantId)}`, {
              method: 'DELETE'
            });
          },
          submitError: (error) =>
            translate('resourceGrants.revokeFailed', { ...context, error: errorMessage(error) })
        }
      );
    } else
      await props.request('/api/resource-grants', {
        method: 'POST',
        body: JSON.stringify({
          resourceType: row.resourceType,
          nodeId: row.nodeId,
          workspaceId: row.workspaceId ?? undefined,
          ...target
        })
      });
  } catch (error) {
    if (error === 'cancel') return;
    showMessage(
      translate(
        grantId === undefined ? 'resourceGrants.createFailed' : 'resourceGrants.revokeFailed',
        { ...context, error: errorMessage(error) }
      ),
      'error',
      error
    );
    return;
  }
  showMessage(
    translate(grantId === undefined ? 'resourceGrants.created' : 'resourceGrants.revoked', context),
    'success'
  );
  const current = selected.value;
  if (
    opening &&
    current &&
    current.resourceType === row.resourceType &&
    current.nodeId === row.nodeId &&
    current.workspaceId === row.workspaceId
  ) {
    if (grantId !== undefined) grants.value = grants.value.filter((row) => row.id !== grantId);
    void refreshGrants(current, opening.signal, true);
  }
}
async function createGrant(): Promise<void> {
  const row = selected.value;
  const signal = opening?.signal;
  if (!row || !signal || busy.value || !props.writable) return;
  creating.value = true;
  try {
    if (
      !(await grantFormRef.value?.validate().catch(() => false)) ||
      signal.aborted ||
      !props.writable
    )
      return;
    await writeGrant(
      row,
      targetType.value === 'USER'
        ? { targetType: 'USER', targetUserId: targetUserId.value! }
        : { targetType: 'ORGANIZATION', targetOrganizationId: targetOrganizationId.value! }
    );
  } finally {
    if (!signal.aborted) creating.value = false;
  }
}
async function removeGrant(grant: Grant): Promise<void> {
  const row = selected.value;
  const signal = opening?.signal;
  if (!row || !signal || busy.value || !props.writable) return;
  revoking.value = grant.id;
  try {
    await writeGrant(row, grant, grant.id);
  } finally {
    if (!signal.aborted) revoking.value = undefined;
  }
}
defineExpose({ open: openShare });
</script>
<template>
  <MarDialog
    :doing="creating || revoking !== undefined"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="shareOpen"
    v-model="shareOpen"
    :title="translate('generated.resourceSharingPage.resourceGrants')"
    width="min(620px, calc(100vw - 32px))"
    ><div v-if="selected" class="resource-context">
      <strong>{{ selected.label }}</strong
      ><code
        >{{ selected.nodeId }}{{ selected.workspaceId ? ` / ${selected.workspaceId}` : '' }}</code
      >
    </div>
    <ManagementReadFailure
      v-if="!loading && directory === null"
      :message="translate('marAgentModels.userDirectoryFailed')"
      @retry="opening && loadUsers(opening.signal)"
    />
    <ManagementReadFailure
      v-if="grantsStale && selected"
      :message="translate('common.listStale')"
      @retry="opening && refreshGrants(selected, opening.signal)"
    />
    <MarForm
      ref="grantFormRef"
      :disabled="busy || !writable"
      :model="{ targetType, targetOrganizationId, targetUserId }"
      :rules="grantRules"
      scroll-to-error
      class="grant-create mar-ui-form-grid"
      label-position="top"
    >
      <MarFormItem :label="translate('generated.resourceSharingPage.targetType')">
        <MarSelect
          v-model="targetType"
          :placeholder="translate('generated.resourceSharingPage.selectATargetType')"
          :clear-icon="marIcon('clear-input')"
          :suffix-icon="marIcon('chevron-down')"
          ><MarOption
            :label="translate('generated.resourceSharingPage.organization3')"
            value="ORGANIZATION" /><MarOption
            :label="translate('generated.resourceSharingPage.user')"
            value="USER"
        /></MarSelect>
      </MarFormItem>
      <MarFormItem
        v-if="targetType === 'ORGANIZATION'"
        :label="translate('generated.resourceSharingPage.targetOrganization')"
        prop="targetOrganizationId"
      >
        <OrganizationPicker
          v-model="targetOrganizationId"
          :placeholder="translate('generated.resourceSharingPage.selectATargetOrganization2')"
          :options="organizationOptions"
        />
      </MarFormItem>
      <MarFormItem
        v-else-if="targetType === 'USER'"
        :label="translate('generated.resourceSharingPage.targetUser')"
        prop="targetUserId"
      >
        <MarSelect
          v-model="targetUserId"
          :disabled="directory === null"
          filterable
          :placeholder="translate('generated.resourceSharingPage.selectATargetUser2')"
          :clear-icon="marIcon('clear-input')"
          :suffix-icon="marIcon('chevron-down')"
          ><MarOption
            v-for="user in grantUserOptions(directory ?? [], organizations)"
            :key="user.id"
            :value="user.id"
            :label="user.label"
        /></MarSelect>
      </MarFormItem>
    </MarForm>
    <MarTable :data="grants" row-key="id" :aria-busy="loading">
      <template v-if="loading" #loading>
        <span role="progressbar" :aria-label="translate('common.loading')">
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </span>
      </template>
      <MarTableColumn
        :label="translate('generated.resourceSharingPage.targetType2')"
        min-width="104"
        ><template #default="{ row }">{{
          row.targetType === 'USER'
            ? translate('generated.resourceSharingPage.user2')
            : translate('generated.resourceSharingPage.organization4')
        }}</template></MarTableColumn
      ><MarTableColumn :label="translate('generated.resourceSharingPage.target')" min-width="100"
        ><template #default="{ row }">{{
          row.targetType === 'USER'
            ? (directory ?? users).find((user) => user.id === row.targetUserId)?.username
            : path(row.targetOrganizationId)
        }}</template></MarTableColumn
      ><MarTableColumn :label="translate('generated.resourceSharingPage.actions2')" min-width="106"
        ><template #default="{ row }"
          ><MarButton
            link
            type="danger"
            :icon="marIcon('delete')"
            :loading="revoking === row.id"
            :disabled="!writable || busy"
            @click="removeGrant(row)"
            >{{ translate('generated.resourceSharingPage.revoke2') }}</MarButton
          ></template
        ></MarTableColumn
      ></MarTable
    >
    <template #footer>
      <MarButton :disabled="creating || revoking !== undefined" @click="shareOpen = false">{{
        translate('generated.resourceSharingPage.close4')
      }}</MarButton>
      <MarButton
        type="primary"
        :loading="creating"
        :disabled="!writable || busy"
        @click="createGrant"
      >
        {{ translate('common.grant') }}
      </MarButton>
    </template>
  </MarDialog>
</template>
<style scoped>
.resource-context {
  display: grid;
  overflow-wrap: anywhere;
  gap: 3px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--mar-border-subtle);
}
.grant-create {
  grid-template-columns: 160px minmax(0, 1fr);
  column-gap: 8px;
  padding: 12px 0;
}
.resource-context code {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
@media (max-width: 767px) {
  .grant-create {
    grid-template-columns: 1fr;
  }
}
</style>
