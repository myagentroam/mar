<script setup lang="ts">
import { useOperator, targetName } from '../../service/operator/workbench-operator.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
const operator = useOperator();
</script>
<template>
  <section class="full settings-panel mar-settings-page">
    <header class="mar-settings-heading">
      <h2 class="mar-settings-page-title">{{ t('miniApps.developer') }}</h2>
    </header>
    <p>{{ t('miniApps.operatorRisk') }}</p>
    <p>{{ t('miniApps.nextRun') }}</p>
    <template v-if="operator?.grant.value"
      ><p>{{ targetName(operator.grant.value.target) }}</p>
      <MarButton @click="operator.stop()">{{ t('miniApps.stopDebug') }}</MarButton></template
    >
    <template v-else-if="operator?.page.value && operator.targets.value.length"
      ><div
        v-for="target in operator.targets.value"
        :key="targetName(target)"
        class="mar-settings-option-row"
      >
        <span>{{ targetName(target) }}</span
        ><MarButton :disabled="operator.busy.value" @click="operator.enable(target)">{{
          t('miniApps.allowDebug')
        }}</MarButton>
      </div></template
    >
    <p v-else>{{ t('miniApps.noTarget') }}</p>
  </section>
</template>
<style scoped>
span,
p {
  overflow-wrap: anywhere;
}
</style>
