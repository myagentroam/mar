<script setup lang="ts">
import { computed } from 'vue';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { translate as t } from '../../service/locale-preference-service.js';
import { useOperator } from '../../service/operator/workbench-operator.js';
const props = defineProps<{ sessionId?: string; conversationId?: string }>();
const operator = useOperator();
const choice = computed(() =>
  operator?.targets.value.find(({ target }) =>
    'sessionId' in target
      ? target.sessionId === props.sessionId
      : target.conversationId === props.conversationId
  )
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
      @click="operator.enable(choice)"
      >{{ t('miniApps.allowDebug') }}</MarDropdownItem
    >
  </template>
</template>
