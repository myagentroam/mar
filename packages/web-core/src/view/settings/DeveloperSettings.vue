<script setup lang="ts">
import { useOperator } from '../../service/operator/workbench-operator.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
import { ref } from 'vue';
import { MarTabs, MarTabPane } from '@myagentroam/mar-ui/tabs';
import { context, targetKey } from '../../service/operator/operator-permissions.js';
const active = ref('workbench');
const operator = useOperator();
</script>
<template>
  <section class="full settings-panel mar-settings-page">
    <header class="mar-settings-heading">
      <h2 class="mar-settings-page-title">{{ t('miniApps.developer') }}</h2>
    </header>
    <MarTabs v-model="active" class="developer-tabs">
      <MarTabPane name="workbench" :label="t('miniApps.debugTitle')">
        <p v-if="!operator?.saved.value.length">{{ t('miniApps.noTarget') }}</p>
        <template v-else>
          <p>{{ t('miniApps.debugSaved') }}</p>
          <div
            v-for="choice in operator.saved.value"
            :key="targetKey(choice.target)"
            class="mar-settings-option-row"
          >
            <div>
              <strong>{{ choice.title }}</strong
              ><span>{{ context(choice) }}</span>
              <div role="status">{{ t(operator.status(choice)) }}</div>
              <MarButton
                v-if="operator.canRetry(choice)"
                link
                icon="terminal"
                @click="operator.bind(choice)"
                >{{ t('miniApps.debugBind') }}</MarButton
              >
            </div>
            <MarButton link type="danger" icon="delete" @click="operator.forget(choice)">{{
              t('miniApps.revokeDebug')
            }}</MarButton>
          </div>
        </template>
      </MarTabPane>
    </MarTabs>
  </section>
</template>
<style scoped>
.developer-tabs {
  margin-block-start: 12px;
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
  margin-bottom: 4px;
  font-weight: 500;
  white-space: pre-wrap;
}
.developer-tabs .mar-settings-option-row {
  grid-template-columns: minmax(0, 1fr) max-content;
}
</style>
