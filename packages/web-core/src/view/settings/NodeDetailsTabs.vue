<script setup lang="ts">
import { ref, watch } from 'vue';
import { MarTabPane, MarTabs } from '@myagentroam/mar-ui/tabs';
import { translate } from '../../service/locale-preference-service.js';

// Layout only: the dialog keys this instance by Node and owns the selected tab for its
// footer. Keep the overview mounted and load history only after its first activation.
const props = defineProps<{ showHistory: boolean }>();
const active = defineModel<'overview' | 'history'>({ required: true });
const historyOpened = ref(false);
watch(
  [active, () => props.showHistory],
  ([tab, showHistory]) => {
    if (!showHistory) historyOpened.value = false;
    else if (tab === 'history') historyOpened.value = true;
  },
  { immediate: true }
);
</script>

<template>
  <MarTabs v-if="showHistory" v-model="active" class="node-details-tabs">
    <MarTabPane
      :label="translate('generated.nodeDetailsDialogs.idleUpgradeTabOverview')"
      name="overview"
    >
      <slot />
    </MarTabPane>
    <MarTabPane
      :label="translate('generated.nodeDetailsDialogs.idleUpgradeTabHistory')"
      name="history"
    >
      <slot v-if="historyOpened" name="history" />
    </MarTabPane>
  </MarTabs>
  <slot v-else />
</template>
