<script setup lang="ts">
import { shortcutTooltip } from '../../service/console-shortcut-keys.js';
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { DesktopDownloadStatus } from '../../service/desktop-host.js';
// The native partition owns persistent state. Only the short visual cues live here.
const props = defineProps<{
  watchDownloads?: ((notify: (status: DesktopDownloadStatus) => void) => () => void) | undefined;
}>();
const emit = defineEmits<{ open: [] }>();
const { t } = useI18n();
const status = ref<DesktopDownloadStatus>({ active: false, failed: false });
const pulse = ref(0);
const complete = ref(false);
const label = computed(() =>
  [
    t('navigation.desktopDownloads'),
    status.value.active ? t('navigation.desktopDownloading') : '',
    status.value.failed ? t('navigation.desktopDownloadFailed') : '',
    complete.value ? t('navigation.desktopDownloadComplete') : ''
  ]
    .filter(Boolean)
    .join(' · ')
);
let stop: (() => void) | undefined;
let timer: number | undefined;
onMounted(() => {
  stop = props.watchDownloads?.((next) => {
    status.value = next;
    if (next.event === 'start') pulse.value++;
    window.clearTimeout(timer);
    complete.value = next.event === 'completed';
    if (complete.value)
      timer = window.setTimeout(() => {
        complete.value = false;
      }, 1200);
  });
});
onBeforeUnmount(() => {
  stop?.();
  window.clearTimeout(timer);
});
</script>
<template>
  <MarButton
    text
    class="desktop-downloads mar-icon-action"
    :aria-label="label"
    v-tooltip="shortcutTooltip(label, [{ key: 'j', ctrl: true }])"
    aria-keyshortcuts="Control+j"
    @click="emit('open')"
  >
    <MarIcon
      v-if="complete"
      key="completed"
      name="check"
      class="download-complete"
      aria-hidden="true"
    />
    <MarIcon
      v-else
      :key="pulse"
      name="download"
      :class="{ 'download-start': status.event === 'start' }"
      aria-hidden="true"
    />
    <span
      v-if="status.active || status.failed"
      class="download-dot mar-icon-status-badge"
      :class="{ 'download-failed': status.failed }"
      aria-hidden="true"
    />
  </MarButton>
</template>
<style scoped>
.desktop-downloads {
  position: relative;
  overflow: visible;
}
.download-dot {
  inset-inline-end: 7px;
  inset-block-end: 7px;
  box-shadow: 0 0 0 1px var(--mar-bg-page);
}
.download-failed {
  background-color: var(--mar-control-color-danger);
}
@media (prefers-reduced-motion: no-preference) {
  .download-start {
    animation: desktop-download 300ms ease-out;
  }
}
@keyframes desktop-download {
  40% {
    transform: translateY(3px);
  }
  75% {
    transform: translateY(-1px);
  }
  100% {
    transform: translateY(0);
  }
}
</style>
