<script setup lang="ts">
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, ref, onBeforeUnmount, watch } from 'vue';
import { MarMessageBox } from '@myagentroam/web-core/MessageBoxService';
import CorePage from '@myagentroam/web-core/ConversationTemplateManagementPage.vue';
import type { NodeSummary } from '@/model/workbench';
import {
  createConversationTemplateService,
  sameConversationTemplateRequestContext,
  conversationTemplateErrorMessageKey,
  type AdminConversationTemplateSummary,
  type ConversationTemplateGrant,
  type ConversationTemplateRequestContext
} from '@/service/conversation-template-service';
import { translate } from '@/service/locale-preference-service';
import { errorCode } from '@myagentroam/web-core/api-error';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';
import {
  organizationCascaderOptions,
  organizationDisplayLabel,
  type OrganizationSummary
} from '@/service/enterprise-management-service';
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly nodes: readonly NodeSummary[];
  readonly edition?: 'COMMUNITY' | 'ENTERPRISE';
}>();

const service = createConversationTemplateService(props.request);
const grantDialogOpen = ref(false);
const selectedTemplate = ref<AdminConversationTemplateSummary>();
const grants = ref<readonly ConversationTemplateGrant[]>([]);
const organizations = ref<readonly OrganizationSummary[]>([]);
const grantOrganizations = computed(() => {
  const ownership = props.nodes.find(
    (node) => node.id === selectedTemplate.value?.nodeId
  )?.ownership;
  return ownership?.ownerType === 'ORGANIZATION'
    ? organizations.value.filter((organization) =>
        organizationWithinSubtree(
          organizations.value,
          organization.id,
          ownership.ownerOrganizationId
        )
      )
    : [];
});
const organizationOptions = computed(() => organizationCascaderOptions(grantOrganizations.value));
const grantLoading = ref(false);
const grantAction = ref<{ kind: 'create' } | { kind: 'revoke'; id: string }>();
const grantBusy = computed(() => grantLoading.value || grantAction.value !== undefined);
let confirmation: AbortController | undefined;
watch(
  () => props.writable,
  () => confirmation?.abort(),
  { flush: 'sync' }
);
const targetOrganizationId = ref<number>();
let disposed = false;
let grantRequestContext: ConversationTemplateRequestContext = { sequence: 0 };
async function openGrants(row: AdminConversationTemplateSummary): Promise<void> {
  const context = (grantRequestContext = nextRequestContext(grantRequestContext, row.id));
  selectedTemplate.value = row;
  grantDialogOpen.value = true;
  grantLoading.value = true;
  grantAction.value = undefined;
  grants.value = [];
  organizations.value = [];
  targetOrganizationId.value = undefined;
  try {
    const [grantResult, organizationResult] = await Promise.all([
      service.listGrants(row.id),
      props
        .request<{ organizations: readonly OrganizationSummary[] }>('/api/organizations')
        .catch(() => ({ organizations: [] as readonly OrganizationSummary[] }))
    ]);
    if (
      disposed ||
      !grantDialogOpen.value ||
      !sameConversationTemplateRequestContext(grantRequestContext, context)
    )
      return;
    grants.value = grantResult;
    organizations.value = organizationResult.organizations;
    targetOrganizationId.value = grantOrganizations.value[0]?.id;
  } catch (error) {
    if (disposed || !sameConversationTemplateRequestContext(grantRequestContext, context)) return;
    grantDialogOpen.value = false;
    showMessage(templateError(error, 'conversationTemplates.grantsLoadFailed'), 'error', error);
  } finally {
    if (sameConversationTemplateRequestContext(grantRequestContext, context))
      grantLoading.value = false;
  }
}

async function changeGrant(grant?: ConversationTemplateGrant): Promise<void> {
  const row = selectedTemplate.value;
  const context = grantRequestContext;
  const target = targetOrganizationId.value;
  const current = () =>
    !disposed &&
    grantDialogOpen.value &&
    sameConversationTemplateRequestContext(grantRequestContext, context);
  if (!row || !current() || !props.writable || grantBusy.value || confirmation) return;
  let failureKey = grant
    ? 'conversationTemplates.grantRemoveFailed'
    : 'conversationTemplates.grantCreateFailed';
  try {
    if (grant) {
      const pending = new AbortController();
      confirmation = pending;
      try {
        await MarMessageBox.confirm(
          translate('conversationTemplates.revokeConfirmation', {
            resource: row.name,
            target: grantTargetLabel(grant)
          }),
          translate('conversationTemplates.revokeTitle'),
          {
            signal: pending.signal,
            submit: async () => {
              pending.signal.throwIfAborted();
              grantAction.value = { kind: 'revoke', id: grant.id };
              try {
                await service.removeGrant(grant.id);
              } catch (error) {
                if (current()) grantAction.value = undefined;
                throw error;
              }
            },
            submitError: (error) => templateError(error, 'conversationTemplates.grantRemoveFailed'),
            type: 'danger',
            confirmButtonText: translate('conversationTemplates.revoke'),
            cancelButtonText: translate('conversationTemplates.cancel')
          }
        );
      } finally {
        confirmation = undefined;
      }
      if (pending.signal.aborted || !current() || !props.writable) return;
    } else {
      if (target === undefined || !grantOrganizations.value.some((org) => org.id === target))
        return;
      grantAction.value = { kind: 'create' };
      await service.createGrant(row.id, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: target
      });
    }
    if (!current()) return;
    failureKey = 'conversationTemplates.grantsLoadFailed';
    const nextGrants = await service.listGrants(row.id);
    if (!current()) return;
    grants.value = nextGrants;
    showMessage(
      translate(
        grant ? 'conversationTemplates.grantRemoved' : 'conversationTemplates.grantCreated'
      ),
      'success'
    );
  } catch (error) {
    if (!current() || error === 'cancel' || error === 'close') return;
    // A committed grant must not be retried against a stale list.
    if (failureKey === 'conversationTemplates.grantsLoadFailed') grantDialogOpen.value = false;
    showMessage(templateError(error, failureKey), 'error', error);
  } finally {
    if (sameConversationTemplateRequestContext(grantRequestContext, context))
      grantAction.value = undefined;
  }
}

watch(
  grantDialogOpen,
  (open) => {
    if (open) return;
    confirmation?.abort();
    targetOrganizationId.value = undefined;
    grantRequestContext = nextRequestContext(grantRequestContext);
    selectedTemplate.value = undefined;
    grants.value = [];
    organizations.value = [];
    grantLoading.value = false;
    grantAction.value = undefined;
  },
  { flush: 'sync' }
);

function templateError(error: unknown, fallbackKey: string): string {
  const key = conversationTemplateErrorMessageKey(errorCode(error) ?? '');
  if (key !== undefined) return translate(key);
  return error instanceof Error ? errorMessage(error) : translate(fallbackKey);
}

function grantTargetLabel(grant: ConversationTemplateGrant): string {
  if (grant.targetType !== 'ORGANIZATION') return '-';
  return grant.targetOrganizationId === undefined
    ? '-'
    : organizationDisplayLabel(organizations.value, grant.targetOrganizationId);
}

function organizationWithinSubtree(
  values: readonly OrganizationSummary[],
  organizationId: number,
  ancestorOrganizationId: number
): boolean {
  const byId = new Map(values.map((organization) => [organization.id, organization]));
  const visited = new Set<number>();
  let current = byId.get(organizationId);
  while (current !== undefined && !visited.has(current.id)) {
    if (current.id === ancestorOrganizationId) return true;
    visited.add(current.id);
    current =
      current.parentOrganizationId === null ? undefined : byId.get(current.parentOrganizationId);
  }
  return false;
}

function nextRequestContext(
  current: ConversationTemplateRequestContext,
  resourceId?: string
): ConversationTemplateRequestContext {
  return {
    sequence: current.sequence + 1,
    ...(resourceId === undefined ? {} : { resourceId })
  };
}

onBeforeUnmount(() => {
  disposed = true;
  confirmation?.abort();
});
</script>
<template>
  <CorePage
    v-bind="props"
    :eligible-node="
      (node: NodeSummary) =>
        edition === 'COMMUNITY'
          ? node.ownership?.ownerType === 'PERSONAL'
          : node.ownership?.ownerType === 'ORGANIZATION'
    "
  >
    <template #row-actions="{ row, disabled }">
      <MarButton
        v-if="edition !== 'COMMUNITY'"
        link
        :icon="marIcon('share')"
        :disabled="disabled"
        @click="openGrants(row)"
        >{{ translate('common.grant') }}</MarButton
      >
    </template>
  </CorePage>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="grantDialogOpen && selectedTemplate"
    v-model="grantDialogOpen"
    :doing="!!grantAction"
    :title="translate('conversationTemplates.accessDialogTitle', { name: selectedTemplate.name })"
    width="min(720px, calc(100vw - 32px))"
  >
    <div v-mar-loading:region="grantLoading" class="grant-dialog">
      <MarAlert
        type="info"
        :closable="false"
        :title="translate('conversationTemplates.accessHint')"
      />
      <div v-if="writable" class="grant-form">
        <MarCascader
          v-model="targetOrganizationId"
          :disabled="grantBusy"
          filterable
          :placeholder="translate('conversationTemplates.selectOrganization')"
          :aria-label="translate('conversationTemplates.organization')"
          :options="organizationOptions"
          :props="{ checkStrictly: true, emitPath: false }"
          :clear-icon="marIcon('clear-input')"
        />
        <MarButton
          type="primary"
          :loading="grantAction?.kind === 'create'"
          :disabled="grantBusy || targetOrganizationId === undefined"
          @click="changeGrant()"
          >{{ translate('common.grant') }}</MarButton
        >
      </div>
      <MarTable :data="grants" empty-text="">
        <MarTableColumn :label="translate('conversationTemplates.target')" min-width="220">
          <template #default="{ row }">{{ grantTargetLabel(row) }}</template>
        </MarTableColumn>
        <MarTableColumn
          v-if="writable"
          :label="translate('conversationTemplates.actions')"
          width="100"
        >
          <template #default="{ row }">
            <MarButton
              link
              type="danger"
              :loading="grantAction?.kind === 'revoke' && grantAction.id === row.id"
              :disabled="grantBusy"
              @click="changeGrant(row)"
              >{{ translate('conversationTemplates.revoke') }}</MarButton
            >
          </template>
        </MarTableColumn>
      </MarTable>
    </div>
  </MarDialog>
</template>
<style scoped>
.grant-dialog,
.grant-form {
  display: grid;
  gap: 12px;
}
.grant-form {
  grid-template-columns: minmax(220px, 1fr) auto;
  align-items: end;
}
@media (max-width: 767px) {
  .grant-form {
    grid-template-columns: 1fr;
  }
}
</style>
