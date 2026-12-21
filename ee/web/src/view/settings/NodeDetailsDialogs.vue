<script setup lang="ts">
import { computed } from 'vue';
import type { ComputerUseCapability, ConversationHostingCapability } from '@myagentroam/protocol';
import CoreDialogs from '@myagentroam/web-core/HostingNodeDetailsDialogs.vue';
import type { NodeDetailsProps } from '@myagentroam/web-core/node-details';
import type { RunnerUsageName } from '@myagentroam/web-core/runner-usage-model';
import { translate } from '@/service/locale-preference-service';
export type {
  NodeDetailsData,
  NodeDetailsRunnerCapability,
  NodeDetailsUpgradeState,
  WorkspaceDetailsData
} from '@myagentroam/web-core/NodeDetailsDialogs.vue';
export type NodeDetailsOwnership =
  | { readonly ownerType: 'PERSONAL'; readonly ownerUserId: number }
  | { readonly ownerType: 'ORGANIZATION'; readonly ownerOrganizationId: number };

export interface NodeDetailsHostingState {
  readonly enabled: boolean;
  readonly canEnable: boolean;
  readonly canDisable: boolean;
  readonly hint: string;
  readonly changing: boolean;
}

const props = defineProps<
  NodeDetailsProps & {
    ownership?: NodeDetailsOwnership | undefined;
    hosting?: NodeDetailsHostingState | undefined;
    hostingCapability?: ConversationHostingCapability | undefined;
  }
>();
const emit = defineEmits<{
  'update:nodeOpen': [value: boolean];
  'update:workspaceOpen': [value: boolean];
  'update:usageOpen': [value: boolean];
  usage: [runner: RunnerUsageName];
  upgrade: [];
  cancelUpgrade: [];
  enableHosting: [];
  disableHosting: [];
  computerUseChanged: [capability: ComputerUseCapability];
  idleUpgradeChanged: [change: { readonly nodeId: string; readonly enabled: boolean }];
}>();

const coreProps = computed(() => {
  const { ownership, ...details } = props;
  if (!ownership) return details;
  const personal = ownership.ownerType === 'PERSONAL';
  return {
    ...details,
    ownershipTypeLabel: personal
      ? translate('generated.resourceSharingPage.personal2')
      : translate('generated.resourceSharingPage.organization'),
    ownershipTypeTag: personal ? ('info' as const) : ('primary' as const)
  };
});
</script>
<template>
  <CoreDialogs
    v-bind="coreProps"
    @update:node-open="emit('update:nodeOpen', $event)"
    @update:workspace-open="emit('update:workspaceOpen', $event)"
    @update:usage-open="emit('update:usageOpen', $event)"
    @usage="emit('usage', $event)"
    @upgrade="emit('upgrade')"
    @cancel-upgrade="emit('cancelUpgrade')"
    @enable-hosting="emit('enableHosting')"
    @disable-hosting="emit('disableHosting')"
    @computer-use-changed="emit('computerUseChanged', $event)"
    @idle-upgrade-changed="emit('idleUpgradeChanged', $event)"
  />
</template>
