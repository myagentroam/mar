<script setup lang="ts">
import { useOperator } from '../../service/operator/workbench-operator.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
const operator = useOperator();
</script>
<template>
  <section class="full settings-panel mar-settings-page">
    <header class="mar-settings-heading">
      <h2 class="mar-settings-page-title">{{ t('miniApps.developer') }}</h2>
    </header>
    <h3>{{ t('miniApps.debugTitle') }}</h3>
    <p>{{ t('miniApps.operatorRisk') }}</p>
    <p>{{ t('miniApps.nextRun') }}</p>
    <template v-if="operator?.grant.value">
      <div class="mar-settings-option-row">
        <div>
          <span>{{ t('miniApps.debugActive') }} · {{ operator.grant.value.context }}</span
          ><strong>{{ operator.grant.value.title }}</strong>
        </div>
        <MarButton @click="operator.stop()">{{ t('miniApps.stopDebug') }}</MarButton>
      </div>
    </template>
    <template v-else-if="operator?.page.value && operator.targets.value.length">
      <h3>{{ t('miniApps.debugChoose') }}</h3>
      <div
        v-for="choice in operator.targets.value"
        :key="'sessionId' in choice.target ? choice.target.sessionId : choice.target.conversationId"
        class="mar-settings-option-row"
      >
        <div>
          <span>{{ choice.context }}</span
          ><strong>{{ choice.title }}</strong>
        </div>
        <MarButton :disabled="operator.busy.value" @click="operator.enable(choice)">{{
          t('miniApps.allowDebug')
        }}</MarButton>
      </div>
    </template>
    <p v-else>{{ t('miniApps.noTarget') }}</p>
  </section>
</template>
<style scoped>
h3 {
  font-size: var(--mar-font-size-body);
  margin: 12px 0 4px;
}
p,
.mar-settings-option-row {
  overflow-wrap: anywhere;
}
span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
strong {
  display: block;
  margin-top: 4px;
  font-weight: 500;
  white-space: pre-wrap;
}
.mar-settings-option-row > button {
  justify-self: end;
}
</style>
