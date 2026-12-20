<script setup lang="ts">
import { inject } from 'vue';
import { workspaceMenuKey } from './workspace-menu.js';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { marIcon } from '@myagentroam/mar-ui/icons';
import type { NodeSummary, Workspace } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
const menu = inject(workspaceMenuKey, undefined);
defineProps<{
  node: NodeSummary;
  workspace: Workspace;
  loading: boolean;
  order?: { index: number; count: number; filtered: boolean };
}>();
</script>
<template>
  <MarDropdownItem @click="menu?.details(node.id, workspace)" :icon="marIcon('view')">{{
    translate('generated.workspaceTree.workspaceDetails')
  }}</MarDropdownItem>
  <MarDropdownItem
    v-if="order"
    command="up"
    divided
    :icon="marIcon('chevron-up')"
    :disabled="order.filtered || order.index === 0"
    >{{ translate('generated.workspaceTree.moveUp') }}</MarDropdownItem
  >
  <MarDropdownItem
    v-if="order"
    command="down"
    :icon="marIcon('chevron-down')"
    :disabled="order.filtered || order.index === order.count - 1"
    >{{ translate('generated.workspaceTree.moveDown') }}</MarDropdownItem
  >
  <MarDropdownItem
    @click="menu?.rename(node.id, workspace)"
    :icon="marIcon('edit')"
    :disabled="workspace.manageable === false"
    >{{ translate('generated.workspaceTree.rename') }}</MarDropdownItem
  >
  <MarDropdownItem
    @click="menu?.moveGroup(node.id, workspace)"
    :icon="marIcon('folder-add')"
    :disabled="loading || node.workspaceCreatable !== true"
    >{{ translate('generated.workspaceTree.moveWorkspaceToGroup') }}</MarDropdownItem
  >
  <MarDropdownItem
    v-if="order"
    command="delete"
    danger
    :icon="marIcon('delete')"
    :disabled="loading || workspace.manageable !== true"
    divided
    >{{ translate('generated.workspaceTree.delete') }}</MarDropdownItem
  >
</template>
