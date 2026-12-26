<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { MiniAppSummary } from '../../service/mini-apps/mini-app-catalog-service.js';
import { miniAppsRoot } from '../../service/mini-apps/mini-app-runtime-client.js';
const props = defineProps<{
  app: MiniAppSummary;
  snapshot?: string;
  size?: number;
  hideIndicator?: boolean;
}>();
const image = ref<HTMLImageElement>();
const failed = ref(false);
const template = computed(() => {
  const id = props.snapshot ?? props.app.publishedSnapshotId;
  const app = props.app;
  const manifest =
    id === app.publishedSnapshotId
      ? app.published
      : id === app.draftSnapshotId
        ? app.draft
        : undefined;
  return manifest?.iconMode === 'template';
});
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
// Reuse the browser-selected PNG, including when the device pixel ratio changes.
const mask = ref<string>();
watch(source, () => {
  failed.value = false;
  mask.value = undefined;
});
function settled(event: Event) {
  // A detached image can finish after a newer snapshot has already loaded.
  if (!image.value || event.currentTarget !== image.value) return;
  failed.value = event.type === 'error';
  mask.value = failed.value ? undefined : image.value.currentSrc;
}
</script>
<template>
  <span class="symbol" aria-hidden="true">
    <img
      v-if="source && !failed"
      ref="image"
      :key="source"
      :class="{ template }"
      :crossorigin="template ? 'anonymous' : undefined"
      :sizes="`${size ?? 32}px`"
      :srcset="candidates"
      :src="source"
      draggable="false"
      alt=""
      @load="settled"
      @error="settled"
    />
    <MarIcon v-else name="mini-apps" class="fallback" />
    <span v-if="template && mask" class="mask" :style="{ maskImage: 'url(' + mask + ')' }" />
    <b
      v-if="!snapshot && !hideIndicator && app.indicator"
      :class="{ 'mar-count-badge': app.indicator.text }"
      :data-status="app.indicator.status"
      ><span v-if="app.indicator.text">{{ app.indicator.text }}</span></b
    >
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
img.template {
  opacity: 0;
}
.mask {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background-color: currentColor;
  mask: center / contain no-repeat;
  forced-color-adjust: preserve-parent-color;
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
  box-shadow: 0 0 0 1px var(--mar-ui-bg-panel);
  background: var(--mar-ui-primary-button-bg);
  color: var(--mar-ui-primary-button-fg);
}
b:empty {
  width: 9px;
  height: 9px;
  border-radius: 50%;
}
b > span {
  overflow: hidden;
  text-overflow: ellipsis;
}
b[data-status='danger'],
b[data-status='error'] {
  background: var(--mar-color-danger-text);
}
</style>
