<script setup lang="ts">
import { isConversationAutomationScope } from '@myagentroam/protocol';
import { computed } from 'vue';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import type {
  AutomationScope,
  AutomationSource,
  AutomationWorkspaceOption
} from '../../service/automation-client.js';

const props = defineProps<{ workspaces: readonly AutomationWorkspaceOption[] }>();
const source = defineModel<AutomationSource>('source', { required: true });
const workspace = defineModel<AutomationScope | undefined>();
const key = ({ nodeId, workspaceId }: AutomationScope) => JSON.stringify([nodeId, workspaceId]);
const options = computed(() =>
  props.workspaces
    .filter((item) => !isConversationAutomationScope(item.workspaceId))
    .map((item) => ({
      key: key(item),
      label: `${item.workspaceName} · ${item.nodeName}`,
      scope: { nodeId: item.nodeId, workspaceId: item.workspaceId }
    }))
    .sort((left, right) => left.label.localeCompare(right.label))
);
function selectSource(next: AutomationSource) {
  if (source.value === next) return;
  workspace.value = undefined;
  source.value = next;
}
</script>

<template>
  <div class="source-filter">
    <span>{{ $t('common.filterLabel', { label: $t('generated.automation.source') }) }}</span>
    <MarSegmented
      :model-value="source"
      :label="$t('generated.automation.source')"
      :options="[
        { value: 'all', label: $t('generated.automation.allSources') },
        { value: 'work', label: $t('generated.automation.workSource') },
        { value: 'chat', label: $t('generated.automation.chatSource') }
      ]"
      @update:model-value="selectSource"
    />
  </div>
  <label v-if="source === 'work'" class="workspace-filter">
    <span>{{ $t('common.filterLabel', { label: $t('generated.automation.workspace') }) }}</span>
    <MarSelect
      :model-value="workspace ? key(workspace) : undefined"
      :aria-label="$t('generated.automation.workspace')"
      :placeholder="$t('generated.automation.allWorkspaces')"
      clearable
      filterable
      @update:model-value="workspace = options.find((option) => option.key === $event)?.scope"
    >
      <MarOption
        v-for="option in options"
        :key="option.key"
        :label="option.label"
        :value="option.key"
      />
    </MarSelect>
  </label>
</template>

<style scoped>
.source-filter,
.workspace-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
  font-size: var(--mar-font-size-detail);
  font-weight: inherit;
  color: var(--mar-text-secondary);
  white-space: nowrap;
}
.workspace-filter > :last-child {
  inline-size: 210px;
  min-inline-size: 0;
}
</style>
