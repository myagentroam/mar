<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
defineProps<{
  path: string;
  history: { back: boolean; forward: boolean };
  loading: boolean;
}>();
const emit = defineEmits<{ traverse: [direction: 'back' | 'forward']; reload: [] }>();
</script>
<template>
  <header>
    <span class="html-browser-file-name" v-tooltip="path">{{ path.split('/').at(-1) }}</span>
    <div class="html-browser-actions">
      <MarButton
        class="mar-icon-action"
        text
        circle
        icon="chevron-left"
        v-tooltip="translate('htmlPreview.back')"
        :aria-label="translate('htmlPreview.back')"
        :disabled="!history.back"
        @click="emit('traverse', 'back')"
      />
      <MarButton
        class="mar-icon-action"
        text
        circle
        icon="chevron-right"
        v-tooltip="translate('htmlPreview.forward')"
        :aria-label="translate('htmlPreview.forward')"
        :disabled="!history.forward"
        @click="emit('traverse', 'forward')"
      />
      <MarButton
        class="mar-icon-action"
        text
        circle
        v-tooltip="translate('htmlPreview.reload')"
        :aria-label="translate('htmlPreview.reload')"
        :disabled="loading"
        :aria-busy="loading || undefined"
        @click="emit('reload')"
        ><MarIcon :name="loading ? 'loading-action' : 'refresh'"
      /></MarButton>
      <slot />
    </div>
  </header>
</template>
<style scoped>
header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem;
}
.html-browser-file-name {
  flex: 1 1 8rem;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mar-text-primary);
}
.html-browser-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 0.25rem;
}
.html-browser-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-left: 0;
}
</style>
