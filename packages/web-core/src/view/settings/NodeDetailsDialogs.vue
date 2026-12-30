<script setup lang="ts">
import '../../styles/management-detail.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';

import { computed, ref, watch } from 'vue';
import type { ComputerUseCapability } from '@myagentroam/protocol';
import { runnerUsageWindowLabel } from '../../service/runner-usage-service';
import type { RunnerUsageName } from '../../model/runner-usage';
import EnvironmentSecretManager from './EnvironmentSecretManager.vue';
import WorkspaceGitSettings from './WorkspaceGitSettings.vue';
import { translate } from '../../service/locale-preference-service';
import { workspaceKindLabel } from '../../util/workbench-presentation';
import { createComputerUseEnablementService } from '../../service/computer-use-enablement-service.js';
import { errorMessage } from '../../util/workbench-presentation';

import type { NodeDetailsProps } from '../../model/node-details.js';
import { NodeIdleUpgradeService } from '../../service/node-idle-upgrade-service.js';
import NodeUpgradeHistory from './NodeUpgradeHistory.vue';
import NodeDetailsOverview from './NodeDetailsOverview.vue';
import NodeDetailsTabs from './NodeDetailsTabs.vue';
import ConnectorOverrides from './ConnectorOverrides.vue';
export type {
  NodeDetailsData,
  NodeDetailsProps,
  NodeDetailsRunnerCapability,
  NodeDetailsUpgradeState,
  WorkspaceDetailsData
} from '../../model/node-details.js';
const props = defineProps<NodeDetailsProps>();

const emit = defineEmits<{
  'update:nodeOpen': [value: boolean];
  'update:workspaceOpen': [value: boolean];
  'update:usageOpen': [value: boolean];
  usage: [runner: RunnerUsageName];
  upgrade: [];
  cancelUpgrade: [];
  refreshNode: [];
  computerUseChanged: [capability: ComputerUseCapability];
  idleUpgradeChanged: [change: { readonly nodeId: string; readonly enabled: boolean }];
}>();

// The Server owns the preference and the history. The dialog submits the explicit
// preference write and only includes the history tab in an administrative context.
const activeDetailsTab = ref<'overview' | 'history'>('overview');
const idleUpgradeChanging = ref(false);
const idleUpgradeService = new NodeIdleUpgradeService(props.request);
const idleUpgradeAdmin = computed(() => props.idleUpgradeAdmin === true);

async function setIdleUpgrade(enabled: boolean): Promise<void> {
  const node = props.node;
  if (node === undefined || idleUpgradeChanging.value) return;
  idleUpgradeChanging.value = true;
  try {
    const result = await idleUpgradeService.setEnabled(node.id, enabled);
    // The parent may already show another Node; the write still belongs to this one.
    emit('idleUpgradeChanged', { nodeId: node.id, enabled: result.enabled });
  } catch (error) {
    showMessage(errorMessage(error), 'error', error);
  } finally {
    idleUpgradeChanging.value = false;
  }
}

watch(
  () => [props.nodeOpen, props.node?.id, props.idleUpgradeAdmin] as const,
  () => {
    activeDetailsTab.value = 'overview';
  }
);
const computerUseChanging = ref(false);
const computerUseCapability = ref<ComputerUseCapability>();
const computerUse = createComputerUseEnablementService(props.request);
watch(
  () => [props.node?.id, props.node?.capabilities?.computerUse] as const,
  ([, capability]) => {
    computerUseCapability.value = capability;
  },
  { immediate: true }
);

async function setComputerUse(enabled: boolean): Promise<void> {
  const node = props.node;
  if (node === undefined || computerUseChanging.value) return;
  computerUseChanging.value = true;
  try {
    const capability = enabled
      ? await computerUse.enable(node.id)
      : await computerUse.disable(node.id);
    computerUseCapability.value = capability;
    emit('computerUseChanged', capability);
  } catch (error) {
    showMessage(errorMessage(error), 'error', error);
  } finally {
    computerUseChanging.value = false;
  }
}

function usageTimestampLabel(value: number | null): string {
  return value === null
    ? translate('generated.runnerUsageService.notProvided')
    : managementDateTime(value);
}

function usagePercentageLabel(value: number): string {
  return `${Math.max(0, Math.round(value * 10) / 10)}%`;
}
</script>

<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="nodeOpen"
    :model-value="nodeOpen"
    class="node-details-dialog"
    :title="translate('generated.nodeDetailsDialogs.nodeDetails')"
    width="min(720px, calc(100vw - 32px))"
    @update:model-value="emit('update:nodeOpen', $event)"
  >
    <NodeDetailsTabs
      v-if="node !== undefined"
      :key="node.id"
      v-model="activeDetailsTab"
      :show-history="idleUpgradeAdmin"
    >
      <div class="mar-detail-sections">
        <NodeDetailsOverview
          :node="node"
          :ownership-type-label="ownershipTypeLabel"
          :ownership-type-tag="ownershipTypeTag"
          :owner-label="ownerLabel"
          :upgrade="upgrade"
          :computer-use-enabled="computerUseCapability?.enabled"
          :computer-use-changing="computerUseChanging"
          :idle-upgrade-admin="idleUpgradeAdmin"
          :idle-upgrade-changing="idleUpgradeChanging"
          :idle-upgrade-frozen="idleUpgradeFrozen"
          :node-refreshable="nodeRefreshable"
          :node-refreshing="nodeRefreshing"
          :usage-loading="usageLoading"
          :usage-disabled-reason="usageDisabledReason"
          @usage="emit('usage', $event)"
          @refresh-node="emit('refreshNode')"
          @computer-use-change="setComputerUse"
          @idle-upgrade-change="setIdleUpgrade"
        >
          <template #node-properties="scope">
            <slot name="node-properties" v-bind="scope" />
          </template>
        </NodeDetailsOverview>
        <slot name="node-sections" :node="node" />
        <ConnectorOverrides
          class="mar-detail-divided"
          :key="`node:${node.id}`"
          :request="request"
          :target="{ nodeId: node.id }"
          :active="nodeOpen"
          :writable="node.manageable === true && secretWritable === true"
        />
        <div v-if="(node.secretManageable ?? node.manageable) === true" class="mar-detail-divided">
          <div class="node-secret-manager">
            <EnvironmentSecretManager
              :request="request"
              :scopes="['NODE']"
              :node-id="node.id"
              :active="nodeOpen"
              :writable="secretWritable === true"
            />
          </div>
        </div>
      </div>
      <template #history>
        <NodeUpgradeHistory :node-id="node.id" :service="idleUpgradeService" />
      </template>
    </NodeDetailsTabs>
    <template #footer>
      <div
        v-if="activeDetailsTab === 'overview' && (upgrade?.canUpgrade || upgrade?.waitingForRuns)"
        class="node-detail-actions"
      >
        <MarButton v-if="upgrade?.canUpgrade" :icon="marIcon('upload')" @click="emit('upgrade')">{{
          translate('generated.resourceSharingPage.pushUpgrade2')
        }}</MarButton>
        <MarButton
          v-if="upgrade?.waitingForRuns"
          :icon="marIcon('close')"
          :disabled="!upgrade.canCancelUpgrade"
          @click="emit('cancelUpgrade')"
          >{{ translate('generated.resourceSharingPage.cancelUpgrade') }}</MarButton
        >
      </div>
      <MarButton @click="emit('update:nodeOpen', false)">{{
        translate('generated.nodeDetailsDialogs.close')
      }}</MarButton>
    </template>
  </MarDialog>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="workspaceOpen"
    :model-value="workspaceOpen"
    class="node-details-dialog"
    :title="translate('generated.resourceSharingPage.workspaceDetails')"
    width="min(720px, calc(100vw - 32px))"
    @update:model-value="emit('update:workspaceOpen', $event)"
  >
    <div class="mar-detail-sections">
      <MarDescriptions
        v-if="workspace !== undefined"
        class="mar-detail-descriptions"
        :column="1"
        border
      >
        <MarDescriptionsItem :label="translate('common.workspaceId')"
          ><code>{{ workspace.id }}</code></MarDescriptionsItem
        >
        <MarDescriptionsItem :label="translate('generated.resourceSharingPage.workspaceName3')">{{
          workspace.label
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="ownershipTypeLabel !== undefined"
          :label="translate('generated.resourceSharingPage.ownershipType')"
          ><MarTag :type="ownershipTypeTag ?? 'info'" effect="light">{{
            ownershipTypeLabel
          }}</MarTag></MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="ownerLabel !== undefined"
          :label="translate('generated.resourceSharingPage.owner3')"
          >{{ ownerLabel }}</MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="workspaceNodeLabel !== undefined"
          :label="translate('generated.resourceSharingPage.node')"
          >{{ workspaceNodeLabel }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="translate('generated.resourceSharingPage.fullPath')">{{
          workspace.path ?? translate('generated.resourceSharingPage.theNodeIsOfflineThePathIs')
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="workspace.kind !== undefined"
          :label="translate('generated.resourceSharingPage.type')"
          >{{
            workspaceKindLabel({
              id: workspace.id,
              path: workspace.path ?? '',
              kind: workspace.kind
            })
          }}</MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="workspace.kind === 'GIT_WORKSPACE'"
          :label="translate('generated.resourceSharingPage.branch')"
          >{{ workspace.gitSummary?.branch ?? '-' }}</MarDescriptionsItem
        >
      </MarDescriptions>
      <WorkspaceGitSettings
        v-if="workspace !== undefined && workspaceNodeId !== undefined"
        :key="`${workspaceNodeId}:${workspace.id}`"
        :request="request"
        :node-id="workspaceNodeId"
        :workspace-id="workspace.id"
        :connected="workspaceNodeConnected === true"
        :writable="workspaceGitManageable === true && secretWritable === true"
        :initial-value="workspace.preserveGitConfig"
      />
      <ConnectorOverrides
        class="mar-detail-divided"
        v-if="workspace !== undefined && workspaceNodeId !== undefined"
        :key="`workspace:${workspaceNodeId}:${workspace.id}`"
        :request="request"
        :target="{ nodeId: workspaceNodeId, workspaceId: workspace.id }"
        :active="workspaceOpen"
        :writable="workspaceSecretManageable === true && secretWritable === true"
      />
      <div
        v-if="
          workspace !== undefined &&
          workspaceNodeId !== undefined &&
          workspaceSecretManageable === true
        "
        class="mar-detail-divided"
      >
        <div class="node-secret-manager">
          <EnvironmentSecretManager
            :request="request"
            :scopes="['WORKSPACE']"
            :key="`${workspaceNodeId}:${workspace.id}`"
            :node-id="workspaceNodeId"
            :workspace-id="workspace.id"
            :active="workspaceOpen"
            :writable="secretWritable === true"
          />
        </div>
      </div>
    </div>
    <template #footer>
      <MarButton @click="emit('update:workspaceOpen', false)">{{
        translate('generated.nodeDetailsDialogs.close')
      }}</MarButton>
    </template>
  </MarDialog>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="usageOpen"
    :model-value="usageOpen"
    class="runner-usage-dialog"
    :title="
      usage !== undefined
        ? usage.runner === 'claude-code'
          ? translate('nodeMessages.claudeUsage')
          : translate('nodeMessages.codexUsage')
        : ''
    "
    width="min(460px, calc(100vw - 32px))"
    @update:model-value="emit('update:usageOpen', $event)"
  >
    <MarDescriptions v-if="usage !== undefined" class="mar-detail-descriptions" :column="1" border>
      <MarDescriptionsItem
        v-for="window in usage.windows"
        :key="window.id"
        :label="runnerUsageWindowLabel(window)"
      >
        <div class="runner-usage-window">
          <MarProgress
            :percentage="Math.round(window.usedPercentage * 10) / 10"
            :show-text="false"
            :stroke-width="8"
            :aria-label="runnerUsageWindowLabel(window)"
          />
          <strong>{{ usagePercentageLabel(window.usedPercentage) }}</strong>
          <span
            >{{ translate('generated.nodeDetailsDialogs.resets')
            }}{{ usageTimestampLabel(window.resetsAt) }}</span
          >
        </div>
      </MarDescriptionsItem>
      <MarDescriptionsItem :label="translate('generated.nodeDetailsDialogs.updated')">
        {{ usageTimestampLabel(usage.fetchedAt) }}
      </MarDescriptionsItem>
    </MarDescriptions>
    <template #footer>
      <MarButton @click="emit('update:usageOpen', false)">{{
        translate('generated.nodeDetailsDialogs.close2')
      }}</MarButton>
    </template>
  </MarDialog>
</template>

<style scoped>
.runner-usage-window {
  display: grid;
  grid-template-columns: minmax(92px, 1fr) auto;
  align-items: center;
  column-gap: 0.7rem;
  row-gap: 0.28rem;
  min-width: 0;
}

.runner-usage-window strong {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  font-variant-numeric: tabular-nums;
}

.runner-usage-window span {
  grid-column: 1 / -1;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}
.node-detail-actions {
  display: flex;
  flex-basis: 100%;
  min-inline-size: 0;
  flex-wrap: wrap;
  gap: 8px;
}

.node-detail-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}

:global(.node-details-dialog .mar-ui-dialog__title) {
  font-size: var(--mar-font-size-title);
  font-weight: 600;
}

:global(.node-details-dialog .mar-ui-dialog__body) {
  padding-top: 10px;
  font-size: var(--mar-font-size-body);
}

:global(.runner-usage-dialog .mar-ui-descriptions) {
  --mar-ui-descriptions-label-width: 108px;
}

:global(.runner-usage-window .mar-ui-progress) {
  min-width: 0;
}

@media (max-width: 480px) {
  :global(.node-details-dialog .mar-ui-dialog__body) {
    overflow-x: hidden;
  }
}
</style>
