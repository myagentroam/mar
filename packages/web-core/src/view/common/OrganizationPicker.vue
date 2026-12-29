<script setup lang="ts">
import { computed } from 'vue';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import type { OrganizationCascaderOption } from '../../service/organization-label.js';

// The caller owns directory access and submission. Only mixed ownership fields opt in to Personal.
const props = defineProps<{
  options: readonly OrganizationCascaderOption[];
  personalLabel?: string | undefined;
}>();
const selection = defineModel<number | 'PERSONAL' | undefined>({ required: true });
const choices = computed(() =>
  props.personalLabel === undefined
    ? props.options
    : [{ value: 'PERSONAL' as const, label: props.personalLabel }, ...props.options]
);
</script>

<template>
  <MarCascader
    v-model="selection"
    filterable
    :options="choices"
    :props="{ checkStrictly: true, emitPath: false }"
  />
</template>
