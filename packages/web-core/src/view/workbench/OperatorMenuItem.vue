<script setup lang="ts">
import { computed } from 'vue';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { translate as t } from '../../service/locale-preference-service.js';
import { useOperator } from '../../service/operator/workbench-operator.js';
import type { OperatorTarget } from '@myagentroam/protocol';
import { targetKey } from '../../service/operator/operator-permissions.js';
const props = defineProps<{ list?: boolean; target: OperatorTarget }>();
const operator = useOperator();
// The menu may unmount before confirmation. Capture its target, not the active pane.
const row = computed(() => {
  const target = props.target;
  return props.list ? () => operator?.directoryChoice?.(target) : undefined;
});
const choice = computed(() =>
  row.value
    ? row.value()
    : operator?.targets.value.find(({ target }) => targetKey(target) === targetKey(props.target))
);
</script>
<template>
  <template v-if="operator && choice">
    <MarDropdownItem v-if="operator.has(choice)" icon="terminal" @click="operator.forget(choice)">{{
      t('miniApps.stopDebug')
    }}</MarDropdownItem>
    <MarDropdownItem
      v-else-if="operator.page.value"
      icon="terminal"
      :disabled="operator.busy.value"
      @click="operator.enable(choice, row)"
      >{{ t('miniApps.allowDebug') }}</MarDropdownItem
    >
  </template>
</template>
