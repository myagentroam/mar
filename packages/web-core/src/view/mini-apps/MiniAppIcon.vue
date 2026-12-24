<script setup lang="ts">
import { computed, ref } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { MiniAppSummary } from '../../service/mini-apps/mini-app-catalog-service.js';
import { miniAppsRoot } from '../../service/mini-apps/mini-app-runtime-client.js';
const props = defineProps<{ app: MiniAppSummary; snapshot?: string; size?: number }>();
const failed = ref<string>();
const source = computed(() => {
  const id = props.snapshot ?? props.app.publishedSnapshotId;
  if (
    !id ||
    (id === props.app.publishedSnapshotId && !props.app.published?.icon) ||
    (id === props.app.draftSnapshotId && !props.app.draft?.icon)
  )
    return;
  return miniAppsRoot + '/' + props.app.appId + '/icon?v=' + id;
});
const candidates = computed(() =>
  [32, 48, 64, 96, 180].map((width) => `${source.value}&size=${width} ${width}w`).join(', ')
);
</script>
<template>
  <span class="symbol" aria-hidden="true">
    <img
      v-if="source && source !== failed"
      :key="source"
      :sizes="`${size ?? 32}px`"
      :srcset="candidates"
      :src="source"
      draggable="false"
      alt=""
      @error="failed = source"
    />
    <MarIcon v-else name="mini-apps" class="fallback" />
    <b v-if="!snapshot && app.indicator" :data-status="app.indicator.status">{{
      app.indicator.text
    }}</b>
  </span>
</template>
<style scoped>
.symbol {
  display: grid;
  place-items: center;
  position: relative;
  width: 100%;
  height: 100%;
}
.fallback {
  width: 66%;
  height: 66%;
}
img {
  position: absolute;
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: inherit;
}
b {
  position: absolute;
  inset: var(--indicator-inset, -3px -5px auto auto);
  max-width: 95%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 16px;
  min-height: 9px;
  min-width: 9px;
  border-radius: 10px;
  padding-inline: 3px;
  background: var(--mar-color-accent);
  color: var(--mar-bg-panel);
}
b[data-status='danger'],
b[data-status='error'] {
  background: var(--mar-color-danger-text);
}
</style>
