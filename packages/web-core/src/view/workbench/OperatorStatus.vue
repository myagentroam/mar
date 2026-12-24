<script setup lang="ts">
import { useOperator, targetName } from '../../service/operator/workbench-operator.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
const operator = useOperator();
</script>
<template>
  <Teleport to="body"
    ><div v-if="operator?.grant.value" class="operator-status" role="status">
      <span v-tooltip="{ content: targetName(operator.grant.value), overflowOnly: true }">{{
        targetName(operator.grant.value)
      }}</span
      ><MarButton link type="danger" icon="delete" @click="operator.forget(operator.grant.value)">{{
        t('miniApps.stopDebug')
      }}</MarButton>
      <template v-if="operator.capture.value"
        ><MarButton @click="operator.capture.value.start()">{{ t('miniApps.capture') }}</MarButton
        ><MarButton @click="operator.capture.value.reject()">{{
          t('common.cancel')
        }}</MarButton></template
      >
    </div></Teleport
  >
</template>
<style scoped>
.operator-status {
  position: fixed;
  z-index: 1002;
  bottom: calc(6px + env(safe-area-inset-bottom));
  left: 6px;
  background: var(--mar-bg-panel);
  color: var(--mar-text-primary);
  border: 2px solid var(--mar-control-focus);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  max-width: calc(100vw - 12px);
  padding: 4px;
  border-radius: 8px;
}
.operator-status span {
  max-width: min(32vw, 22rem);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
</style>
