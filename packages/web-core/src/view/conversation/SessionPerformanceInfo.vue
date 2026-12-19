<script setup lang="ts">
import { computed } from 'vue';
import type { RunPerformance } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { sessionPerformanceDetails } from '../../util/session-performance-presentation.js';
import { createWorkbenchSecondClock } from '../../service/workbench-clock-service.js';
import { preciseElapsedDurationLabel } from '../../util/time-presentation.js';

const props = defineProps<{
  readonly performance: RunPerformance | undefined;
  readonly responseSince?: number | undefined;
}>();
// Keep second ticks local to the Info control, independent of the process duration.
const now = createWorkbenchSecondClock(computed(() => props.responseSince !== undefined));
const metrics = computed(() => sessionPerformanceDetails(props.performance));
const details = computed(() => {
  if (props.responseSince === undefined) return metrics.value;
  const value = preciseElapsedDurationLabel(now.value - props.responseSince);
  const response =
    props.performance?.lastVisibleResponseAt === null
      ? translate('generated.conversationTimeline.waitingForFirstResponse', { value })
      : translate('generated.conversationTimeline.lastVisibleResponse', { value });
  return [metrics.value, response].filter(Boolean).join('\n');
});
</script>

<template>
  <button
    v-tooltip="{ content: details, placement: 'top', touch: true, showOnClick: true }"
    v-if="details"
    class="session-performance-info mar-icon-button mar-icon-action mar-icon-action--inline"
    type="button"
    :aria-label="`${translate('generated.conversationTimeline.modelPerformanceDetails')}: ${details}`"
  >
    <MarIcon name="info" />
  </button>
</template>

<style scoped>
.session-performance-info {
  --mar-ui-action-icon-size: calc(var(--mar-font-size-body) - 1px);
  display: inline-flex;
  flex: none;
  width: 20px;
  height: 20px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--mar-radius-control);
  padding: 0;
  font: inherit;
}

.session-performance-info .mar-icon {
  width: var(--mar-ui-action-icon-size);
  height: var(--mar-ui-action-icon-size);
}
</style>
