<script setup lang="ts">
import { isConversationAutomationScope } from '@myagentroam/protocol';
import { computed } from 'vue';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import type {
  AutomationScope,
  AutomationWorkspaceOption
} from '../../service/automation-client.js';

const props = defineProps<{ workspaces: readonly AutomationWorkspaceOption[] }>();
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
</script>

<template>
  <label class="workspace-filter">
    <span>{{ $t('generated.automation.workspace') }}</span>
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
.workspace-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
  font-size: var(--mar-font-size-body);
  color: var(--mar-text-secondary);
  white-space: nowrap;
}
.workspace-filter > :last-child {
  inline-size: 210px;
  min-inline-size: 0;
}
</style>
