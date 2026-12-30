<script setup lang="ts">
import { isAccessDenied } from '@myagentroam/web-core/api-error';
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import { grantUserOptions, readGrantUsers } from '@/service/resource-ownership-service';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import OrganizationPicker from '@myagentroam/web-core/OrganizationPicker.vue';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue';
import { confirmGrantRevocation } from '../../service/grant-revocation-service.js';
import type { MarAgentModelSummary as ModelSummary } from '@myagentroam/protocol';
import {
  organizationCascaderOptions,
  organizationDisplayLabel,
  type OrganizationSummary
} from '@/service/enterprise-management-service';
import { translate } from '@/service/locale-preference-service';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';
const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  refresh: () => Promise<readonly ModelSummary[]>;
}>();
interface Grant {
  id: string;
  targetType: 'USER' | 'ORGANIZATION';
  targetUserId?: number;
  targetOrganizationId?: number;
}

type User = import('@/service/resource-ownership-service').ResourceOwnerUser;

interface GrantDraft {
  targetType: Grant['targetType'];
  targetOrganizationId?: number;
  targetUserId?: number;
}

interface GrantOpening {
  signal: AbortSignal;
  generation: number;
  model: ModelSummary;
  grants: readonly Grant[];
  organizations: readonly OrganizationSummary[];
  users: readonly User[];
  userLoadFailed: boolean;
  draft: GrantDraft;
  loading: boolean;
  saving: boolean;
  revokingGrantIds: Set<string>;
  refreshSequence: number;
  stale?: boolean;
  close: () => void;
}

// Each opening owns its selection, draft, rows and activity. The parent owns the
// shared model catalog refresh; closing an opening does not undo a submitted write.
const opening = shallowRef<GrantOpening>();
const organizationOptions = computed(() =>
  organizationCascaderOptions(opening.value?.organizations ?? [])
);
let generation = 0;
const grantFormRef = ref<FormInstance>();
const grantRules: FormRules<GrantDraft> = {
  targetOrganizationId: [
    {
      validator: (_rule, value, callback) =>
        value !== undefined
          ? callback()
          : callback(new Error(translate('marAgentModels.selectOrganization'))),
      trigger: 'change'
    }
  ],
  targetUserId: [
    {
      validator: (_rule, value, callback) =>
        value !== undefined
          ? callback()
          : callback(new Error(translate('marAgentModels.selectUser'))),
      trigger: 'change'
    }
  ]
};

function readGrants(modelId: string) {
  const query = new URLSearchParams({ resourceType: 'MODEL', modelId });
  return props.request<{ grants: readonly Grant[] }>(`/api/resource-grants?${query}`);
}

async function openGrants(row: ModelSummary): Promise<void> {
  opening.value?.close();
  const controller = new AbortController();
  const dialog: GrantOpening = reactive({
    signal: controller.signal,
    generation: ++generation,
    model: row,
    grants: [],
    organizations: [],
    users: [],
    userLoadFailed: false,
    draft: { targetType: 'ORGANIZATION' },
    loading: true,
    saving: false,
    revokingGrantIds: new Set<string>(),
    refreshSequence: 0,
    close: () => {
      controller.abort();
      if (opening.value === dialog) opening.value = undefined;
    }
  });
  opening.value = dialog;
  try {
    const [grantResult, organizationResult, userResult] = await Promise.all([
      readGrants(row.id),
      props
        .request<{ organizations: readonly OrganizationSummary[] }>('/api/organizations')
        .catch(() => ({ organizations: [] as readonly OrganizationSummary[] })),
      readGrantUsers(props.request)
    ]);
    if (opening.value !== dialog) return;
    dialog.grants = grantResult.grants;
    dialog.organizations = organizationResult.organizations;
    dialog.users = userResult ?? [];
    dialog.userLoadFailed = userResult === null;
  } catch (error) {
    if (opening.value !== dialog) return;
    dialog.close();
    showMessage(
      error instanceof Error ? errorMessage(error) : translate('marAgentModels.grantsLoadFailed'),
      'error',
      error
    );
  } finally {
    dialog.loading = false;
  }
}

async function refreshGrantState(dialog: GrantOpening): Promise<void> {
  const modelId = dialog.model.id;
  const sequence = ++dialog.refreshSequence;
  const isCurrent = () => opening.value === dialog && dialog.refreshSequence === sequence;
  try {
    const [models, result] = await Promise.all([
      props.refresh(),
      isCurrent() ? readGrants(modelId) : undefined
    ]);
    if (!isCurrent() || result === undefined) return;
    const model = models.find((candidate) => candidate.id === modelId);
    if (model === undefined) {
      dialog.close();
      return;
    }
    dialog.model = model;
    dialog.grants = result.grants;
    dialog.stale = false;
  } catch (error) {
    if (!isCurrent()) return;
    if (isAccessDenied(error)) dialog.close();
    else dialog.stale = true;
  }
}

function canWrite(dialog: GrantOpening): boolean {
  return opening.value === dialog && props.writable && !dialog.loading;
}

function writeResultMessage(dialog: GrantOpening, message: string): string {
  return opening.value === dialog
    ? message
    : translate('marAgentModels.grantResultForModel', { name: dialog.model.name, message });
}

async function createGrant(dialog: GrantOpening): Promise<void> {
  const form = grantFormRef.value;
  if (form === undefined || !canWrite(dialog) || dialog.saving) return;
  dialog.saving = true;
  try {
    if (!(await form.validate().catch(() => false)) || !canWrite(dialog)) return;
    const { targetType, targetUserId, targetOrganizationId } = dialog.draft;
    await props.request('/api/resource-grants', {
      method: 'POST',
      body: JSON.stringify({
        resourceType: 'MODEL',
        modelId: dialog.model.id,
        targetType,
        targetUserId: targetType === 'USER' ? targetUserId : undefined,
        targetOrganizationId: targetType === 'ORGANIZATION' ? targetOrganizationId : undefined
      })
    });
    showMessage(writeResultMessage(dialog, translate('marAgentModels.grantCreated')), 'success');
    void refreshGrantState(dialog);
  } catch (error) {
    showMessage(
      writeResultMessage(
        dialog,
        error instanceof Error ? errorMessage(error) : translate('marAgentModels.grantCreateFailed')
      ),
      'error',
      error
    );
  } finally {
    dialog.saving = false;
  }
}

async function removeGrant(dialog: GrantOpening, grant: Grant): Promise<void> {
  const grantId = grant.id;
  if (dialog.revokingGrantIds.has(grantId)) return;
  const canRevoke = () => canWrite(dialog) && dialog.grants.some((item) => item.id === grantId);
  if (!canRevoke()) return;
  dialog.revokingGrantIds.add(grantId);
  try {
    await confirmGrantRevocation(
      translate('marAgentModels.confirmRevoke', {
        resource: dialog.model.name,
        target: grantTargetLabel(dialog, grant)
      }),
      translate('marAgentModels.revokeTitle'),
      {
        confirmButtonText: translate('marAgentModels.revoke'),
        signal: dialog.signal,
        submit: async () => {
          if (!canRevoke()) throw 'cancel';
          await props.request(`/api/resource-grants/${encodeURIComponent(grantId)}`, {
            method: 'DELETE'
          });
        },
        cancelButtonText: translate('marAgentModels.cancel')
      }
    );
    showMessage(writeResultMessage(dialog, translate('marAgentModels.grantRemoved')), 'success');
    dialog.grants = dialog.grants.filter((row) => row.id !== grantId);
    void refreshGrantState(dialog);
  } catch (error) {
    if (error !== 'cancel' && error !== 'close')
      showMessage(
        writeResultMessage(
          dialog,
          error instanceof Error
            ? errorMessage(error)
            : translate('marAgentModels.grantRemoveFailed')
        ),
        'error',
        error
      );
  } finally {
    dialog.revokingGrantIds.delete(grantId);
  }
}

function organizationLabel(dialog: GrantOpening, organizationId: number | undefined): string {
  if (organizationId === undefined) return '—';
  return organizationDisplayLabel(dialog.organizations, organizationId);
}

function grantTargetLabel(dialog: GrantOpening, grant: Grant): string {
  if (grant.targetType === 'USER')
    return dialog.users.find((user) => user.id === grant.targetUserId)?.username ?? '—';
  return organizationLabel(dialog, grant.targetOrganizationId);
}

onBeforeUnmount(() => opening.value?.close());
async function retryUsers(current: GrantOpening) {
  current.loading = true;
  const users = await readGrantUsers(props.request);
  if (users) {
    current.users = users;
    current.userLoadFailed = false;
  }
  current.loading = false;
}
defineExpose({ open: openGrants });
</script>
<template>
  <MarDialog
    :doing="opening.saving || opening.revokingGrantIds.size > 0"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="opening"
    :key="opening.generation"
    :model-value="true"
    :before-close="opening.close"
    :title="translate('marAgentModels.accessDialogTitle')"
    width="min(640px, calc(100vw - 32px))"
  >
    <div class="model-access-context">
      <strong>{{ opening.model.name }}</strong>
      <code>{{ opening.model.modelId }}</code>
    </div>
    <MarAlert
      :title="translate('marAgentModels.publicHint')"
      type="info"
      :closable="false"
      show-icon
      ><template #icon><MarIcon name="info" /></template
    ></MarAlert>
    <ManagementReadFailure
      v-if="opening.userLoadFailed"
      :message="translate('marAgentModels.userDirectoryFailed')"
      @retry="retryUsers(opening)"
    />
    <div v-mar-loading:region="opening.loading">
      <MarForm
        ref="grantFormRef"
        :model="opening.draft"
        :rules="grantRules"
        :disabled="!writable || opening.loading || opening.saving"
        scroll-to-error
        class="grant-create mar-ui-form-grid"
        label-position="top"
      >
        <MarFormItem :label="translate('marAgentModels.targetType')">
          <MarSelect
            v-model="opening.draft.targetType"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption :label="translate('marAgentModels.organization')" value="ORGANIZATION" />
            <MarOption :label="translate('marAgentModels.user')" value="USER" />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="opening.draft.targetType === 'ORGANIZATION'"
          :label="translate('marAgentModels.targetOrganization')"
          prop="targetOrganizationId"
        >
          <OrganizationPicker
            v-model="opening.draft.targetOrganizationId"
            :disabled="!writable || opening.loading || opening.saving"
            :placeholder="translate('marAgentModels.selectOrganization')"
            :options="organizationOptions"
          />
        </MarFormItem>
        <MarFormItem
          v-else-if="opening.draft.targetType === 'USER'"
          :label="translate('marAgentModels.targetUser')"
          prop="targetUserId"
        >
          <MarSelect
            v-model="opening.draft.targetUserId"
            :disabled="opening.userLoadFailed"
            :placeholder="translate('marAgentModels.selectUser')"
            filterable
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              v-for="user in grantUserOptions(opening.users, opening.organizations)"
              :key="user.id"
              :label="user.label"
              :value="user.id"
            />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <ManagementReadFailure
        v-if="opening.stale"
        :message="translate('common.listStale')"
        @retry="refreshGrantState(opening)"
      />
      <MarTable
        :data="opening.grants"
        row-key="id"
        :empty-text="translate('marAgentModels.noGrants')"
      >
        <MarTableColumn :label="translate('marAgentModels.targetType')" width="140">
          <template #default="{ row }">
            {{
              row.targetType === 'USER'
                ? translate('marAgentModels.user')
                : translate('marAgentModels.organization')
            }}
          </template>
        </MarTableColumn>
        <MarTableColumn :label="translate('marAgentModels.target')" min-width="200">
          <template #default="{ row }">{{ grantTargetLabel(opening, row) }}</template>
        </MarTableColumn>
        <MarTableColumn :label="translate('marAgentModels.actions')" width="100">
          <template #default="{ row }">
            <MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="!writable"
              :loading="opening.revokingGrantIds.has(row.id)"
              :onClick="removeGrant.bind(null, opening, row)"
            >
              {{ translate('marAgentModels.revoke') }}
            </MarButton>
          </template>
        </MarTableColumn>
      </MarTable>
    </div>
    <template #footer>
      <MarButton
        :disabled="opening.saving || opening.revokingGrantIds.size > 0"
        :onClick="opening.close"
        >{{ translate('marAgentModels.close') }}</MarButton
      >
      <MarButton
        type="primary"
        :disabled="!writable || opening.loading"
        :loading="opening.saving"
        :onClick="createGrant.bind(null, opening)"
      >
        {{ translate('common.grant') }}
      </MarButton>
    </template>
  </MarDialog>
</template>
<style scoped>
.model-access-context {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.model-access-context code {
  color: var(--mar-text-secondary);
}
.grant-create {
  grid-template-columns: minmax(160px, 0.8fr) minmax(220px, 1.2fr);
  column-gap: 12px;
  margin-top: 16px;
}
@media (max-width: 700px) {
  .grant-create {
    grid-template-columns: 1fr;
  }
  .model-access-context {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>
