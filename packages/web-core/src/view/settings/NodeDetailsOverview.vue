<script setup lang="ts">
import { computed, useId } from 'vue';
import type { ComputerUseCapability } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
import { runnerLabel } from '../../util/workbench-presentation.js';
import type { NodeDetailsData, NodeDetailsUpgradeState } from '../../model/node-details.js';
import type { RunnerUsageName } from '../../model/runner-usage.js';
import NodeRuntimeEnvironment from './NodeRuntimeEnvironment.vue';

/**
 * Node facts shared by the management tabs and the ordinary workbench. The Node
 * idle-upgrade preference renders only in an administrative context; deployment
 * policy remains independent and is not inferred from the preference.
 */
const props = defineProps<{
  node: NodeDetailsData;
  ownershipTypeLabel?: string | undefined;
  ownershipTypeTag?: 'info' | 'primary' | undefined;
  ownerLabel?: string | undefined;
  upgrade?: NodeDetailsUpgradeState | undefined;
  computerUseCapability?: ComputerUseCapability | undefined;
  computerUseChanging: boolean;
  idleUpgradeAdmin: boolean;
  idleUpgradeChanging: boolean;
  idleUpgradeFrozen?: boolean | undefined;
  nodeRefreshable?: boolean | undefined;
  nodeRefreshing?: boolean | undefined;
  usageLoading?: RunnerUsageName | undefined;
  usageDisabledReason: (runner: RunnerUsageName) => string;
}>();
const emit = defineEmits<{
  usage: [runner: RunnerUsageName];
  refreshNode: [];
  computerUseChange: [enabled: boolean];
  idleUpgradeChange: [enabled: boolean];
}>();

const idleUpgradeControlId = useId();
const computerUseStatusId = useId();
const computerUseStatus = computed(() => {
  const capability = props.computerUseCapability;
  if (capability === undefined || !capability.enabled)
    return translate('generated.nodeDetailsDialogs.computerUseDisabled');
  if (capability.state === 'AVAILABLE')
    return translate('generated.nodeDetailsDialogs.computerUseAvailable');
  if (capability.state === 'INITIALIZING')
    return translate('generated.nodeDetailsDialogs.computerUseInitializing');
  return translate('generated.nodeDetailsDialogs.computerUseUnavailable');
});

function osVersionLabel(): string | undefined {
  const metadata = props.node.metadata as
    { readonly osVersion?: string; readonly osRelease?: string } | undefined;
  return metadata?.osVersion ?? metadata?.osRelease;
}

type SupportedAgent = {
  readonly runner: 'codex' | 'claude-code' | 'opencode';
  readonly label: string;
  readonly version?: string;
};

function supportedAgents(): readonly SupportedAgent[] {
  const capabilities = props.node.capabilities;
  if (capabilities === undefined) return [];
  return [
    { runner: 'codex' as const, label: runnerLabel('codex'), ...capabilities.codex },
    {
      runner: 'claude-code' as const,
      label: runnerLabel('claude-code'),
      ...capabilities.claudeCode
    },
    { runner: 'opencode' as const, label: runnerLabel('opencode'), ...capabilities.openCode }
  ].filter((entry) => entry.available === true);
}

function supportedAgentTitle(entry: SupportedAgent): string {
  return `${entry.label} · ${entry.version ?? translate('generated.nodeDetailsDialogs.available')}`;
}

function nodeStatus(): { label: string; type: 'success' | 'danger' | 'info' } {
  if (props.node.disabled === true)
    return { label: translate('generated.nodeDetailsDialogs.disabled'), type: 'danger' };
  if (props.node.connected === true)
    return { label: translate('generated.nodeDetailsDialogs.online'), type: 'success' };
  return { label: translate('generated.nodeDetailsDialogs.offline'), type: 'info' };
}
</script>

<template>
  <MarDescriptions class="mar-detail-descriptions" :column="1" border>
    <MarDescriptionsItem :label="translate('common.nodeId')"
      ><code>{{ node.id }}</code></MarDescriptionsItem
    >
    <MarDescriptionsItem :label="translate('generated.nodeDetailsDialogs.name')">{{
      node.label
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
      v-if="node.registeredAddress !== undefined"
      :label="translate('generated.nodeDetailsDialogs.registeredAddress')"
      >{{ node.registeredAddress }}</MarDescriptionsItem
    >
    <MarDescriptionsItem
      v-if="node.platform !== undefined"
      :label="translate('generated.nodeDetailsDialogs.system')"
    >
      {{ node.platform }} /
      {{ node.architecture ?? translate('generated.nodeDetailsDialogs.unknown')
      }}<template v-if="osVersionLabel() !== undefined"> · {{ osVersionLabel() }}</template>
    </MarDescriptionsItem>
    <MarDescriptionsItem
      v-if="node.nodeAppVersion !== undefined"
      :label="translate('generated.nodeDetailsDialogs.nodeVersion')"
      >{{ node.nodeAppVersion }}</MarDescriptionsItem
    >
    <slot name="node-properties" :node="node" />
    <MarDescriptionsItem
      v-if="computerUseCapability !== undefined"
      :label="translate('generated.nodeDetailsDialogs.computerUse')"
    >
      <div class="node-feature-setting">
        <div class="node-feature-control">
          <MarSwitch
            :model-value="computerUseCapability.enabled"
            :loading="computerUseChanging"
            :aria-label="translate('generated.nodeDetailsDialogs.computerUse')"
            :aria-describedby="computerUseCapability.enabled ? computerUseStatusId : undefined"
            :disabled="
              node.manageable !== true || node.connected !== true || node.disabled === true
            "
            @change="emit('computerUseChange', $event)"
          />
          <span :id="computerUseStatusId">{{ computerUseStatus }}</span>
        </div>
        <p
          v-if="computerUseCapability.state === 'UNAVAILABLE' && computerUseCapability.reasonCode"
          class="node-feature-hint"
        >
          {{
            computerUseCapability.reasonCode === 'COMPUTER_RUNTIME_MISSING'
              ? translate('generated.nodeDetailsDialogs.computerUseRuntimeMissing')
              : computerUseCapability.reasonCode
          }}
        </p>
      </div>
    </MarDescriptionsItem>
    <MarDescriptionsItem
      v-if="upgrade !== undefined"
      :label="translate('generated.resourceSharingPage.upgradeStatus2')"
      >{{ upgrade.label }}</MarDescriptionsItem
    >
    <MarDescriptionsItem v-if="idleUpgradeAdmin && node.idleUpgradeEnabled !== undefined">
      <template #label>
        <label :for="idleUpgradeControlId">{{
          translate('generated.nodeDetailsDialogs.idleUpgradePreference')
        }}</label>
      </template>
      <MarSwitch
        :id="idleUpgradeControlId"
        :model-value="node.idleUpgradeEnabled"
        :loading="idleUpgradeChanging"
        :disabled="node.manageable !== true || idleUpgradeFrozen === true"
        @change="emit('idleUpgradeChange', $event)"
      />
    </MarDescriptionsItem>
    <MarDescriptionsItem :label="translate('common.nodeJs')">{{
      node.nodeVersion ?? translate('generated.nodeDetailsDialogs.unknown')
    }}</MarDescriptionsItem>
    <MarDescriptionsItem :label="translate('generated.nodeDetailsDialogs.toolEnvironment')">
      <NodeRuntimeEnvironment
        :metadata="node.metadata"
        :connected="node.connected === true"
        :refreshable="nodeRefreshable"
        :refreshing="nodeRefreshing"
        @refresh="emit('refreshNode')"
      />
    </MarDescriptionsItem>
    <MarDescriptionsItem
      v-if="node.connected !== undefined"
      :label="translate('generated.nodeDetailsDialogs.status')"
      ><MarTag :type="nodeStatus().type" effect="light">{{
        nodeStatus().label
      }}</MarTag></MarDescriptionsItem
    >
    <MarDescriptionsItem :label="translate('generated.nodeDetailsDialogs.supportedAgents')">
      <div v-if="supportedAgents().length > 0" class="supported-agent-list">
        <div v-for="entry in supportedAgents()" :key="entry.runner">
          <span v-tooltip="supportedAgentTitle(entry)" class="supported-agent-label">
            {{ supportedAgentTitle(entry) }}
          </span>
          <MarButton
            v-tooltip="{
              content: usageDisabledReason(entry.runner),
              disabled: usageDisabledReason(entry.runner) === ''
            }"
            v-if="entry.runner !== 'opencode'"
            class="runner-usage-link mar-text-action"
            link
            :icon="marIcon('refresh')"
            :loading="usageLoading === entry.runner"
            :disabled="usageDisabledReason(entry.runner) !== ''"
            @click="emit('usage', entry.runner)"
          >
            {{ translate('common.usage') }}
          </MarButton>
        </div>
      </div>
      <span v-else>{{ translate('generated.nodeDetailsDialogs.none') }}</span>
    </MarDescriptionsItem>
  </MarDescriptions>
</template>

<style scoped>
.node-feature-setting {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
}

.node-feature-control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.node-feature-control > span {
  min-width: 0;
}

.node-feature-hint {
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}

.supported-agent-list > div {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 0.35rem;
}
.supported-agent-label {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.runner-usage-link {
  margin-left: 0.45rem;
  vertical-align: baseline;
}

.supported-agent-list {
  display: grid;
  gap: 4px;
}

@media (max-width: 480px) {
  .supported-agent-list > div {
    align-items: flex-start;
  }

  .runner-usage-link {
    flex: none;
    margin-top: -0.2rem;
  }
}
</style>
