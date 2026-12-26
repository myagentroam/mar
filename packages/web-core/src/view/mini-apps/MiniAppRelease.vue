<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { translate as t } from '../../service/locale-preference-service.js';
defineProps<{ current: string; update?: string | undefined; disabled?: boolean }>();
const emit = defineEmits<{ update: [] }>();
</script>
<template>
  <div class="release">
    <span>{{ current }}</span>
    <MarButton v-if="update" link class="upgrade" :disabled="disabled" @click.stop="emit('update')">
      <MarTag type="warning">{{ t('miniApps.applyUpdate', { version: update }) }}</MarTag>
    </MarButton>
  </div>
</template>
<style scoped>
.release {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
  max-width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  overflow-wrap: anywhere;
}
.upgrade:enabled:is(:hover, :focus-visible:not(:where([data-mar-quiet-focus]))) {
  --mar-ui-tag-border-color: var(--mar-ui-color-warning-text);
}
</style>
