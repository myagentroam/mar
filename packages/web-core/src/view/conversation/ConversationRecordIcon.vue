<script setup lang="ts">
import { computed } from 'vue';
import type { ToolPresentation } from '@myagentroam/protocol';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { MarIconName } from '@myagentroam/mar-ui/icon-shapes';

const props = defineProps<{
  kind:
    | 'reasoning'
    | 'command_execution'
    | 'tool_call'
    | 'file_change'
    | 'todo_list'
    | 'image_generation'
    | 'context_compaction'
    | 'plan'
    | ToolPresentation['kind'];
}>();
const names: Readonly<Record<string, MarIconName>> = {
  reasoning: 'reasoning',
  command_execution: 'terminal',
  READ: 'document',
  file_change: 'file-change',
  todo_list: 'task-list',
  image_generation: 'image',
  context_compaction: 'collection',
  plan: 'sticky-note',
  SKILL: 'skill',
  WEB_SEARCH: 'search',
  WEB_FETCH: 'web',
  SLEEP: 'clock'
};
const name = computed(() => names[props.kind] ?? 'tool');
</script>

<template><MarIcon :name="name" /></template>
