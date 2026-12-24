<script setup lang="ts">
import { miniAppSurface } from '@myagentroam/protocol';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { translate as t } from '../../service/locale-preference-service.js';
import type { MiniAppSummary } from '../../service/mini-apps/mini-app-catalog-service.js';

defineProps<{
  app: MiniAppSummary;
  name: string;
  pending: boolean;
  changing: boolean;
  expanded?: boolean;
}>();
const emit = defineEmits<{ account: [enabled: boolean]; extension: [enabled: boolean] }>();
</script>
<template>
  <div class="controls" :class="{ expanded }" @click.stop>
    <label v-if="app.published && miniAppSurface(app.published)"
      >{{ t('miniApps.appEntry') }}
      <MarSwitch
        :aria-label="t('miniApps.personalLabel', { name })"
        :model-value="app.enabled"
        :loading="pending"
        @update:model-value="emit('account', $event)"
      />
    </label>
    <label v-if="app.published?.extension"
      >{{ t('miniApps.extensionEntry') }}
      <MarSwitch
        :aria-label="t('miniApps.extensionLabel', { name })"
        :model-value="!!app.extensionEnabled"
        :loading="changing"
        @update:model-value="emit('extension', $event)"
      />
    </label>
  </div>
</template>
<style scoped>
.controls {
  display: grid;
  gap: 8px;
  width: fit-content;
  max-width: 100%;
}
label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.expanded {
  width: 100%;
}
.expanded label {
  min-height: 32px;
}
</style>
