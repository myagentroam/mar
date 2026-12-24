<script setup lang="ts">
import './workbench-live-bar.css';
import { computed } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { useOperator, targetName } from '../../service/operator/workbench-operator.js';
import { translate as t } from '../../service/locale-preference-service.js';
const operator = useOperator();
const active = computed(() => operator?.active.value);
</script>
<template>
  <Teleport to="body">
    <template v-if="operator && active">
      <div class="workbench-live-edge operator-edge" aria-hidden="true"></div>
      <div class="workbench-live-bar operator-status">
        <div class="workbench-live-controls">
          <div role="status" class="operator-label" :title="targetName(active)">
            <MarIcon name="terminal" aria-hidden="true" /><span>{{
              t('miniApps.debugActive', { name: active.title })
            }}</span>
          </div>
          <MarButton text icon="close" @click="operator.forget(active)">{{
            t('miniApps.revokeDebug')
          }}</MarButton>
        </div>
      </div>
    </template>
  </Teleport>
</template>
<style scoped>
.operator-status {
  max-width: min(28rem, calc(100vw - 120px));
}
@media (max-width: 540px) {
  .operator-status .operator-label {
    padding-inline: 4px;
  }
  .operator-status .operator-label :deep(svg) {
    display: none;
  }
}
.operator-label {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-inline: 8px;
  min-width: 0;
  font-size: var(--mar-font-size-detail);
  color: var(--mar-text-primary);
}
.operator-label :deep(svg) {
  flex: none;
  color: var(--mar-color-warning-accent);
}
.operator-label span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.workbench-live-controls {
  min-width: 0;
}
.workbench-live-controls :deep(button) {
  flex: none;
}
</style>
