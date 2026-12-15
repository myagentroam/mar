<script setup lang="ts">
import '../session/session-markers.css';
import { computed } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import type { NavigationSummary } from '../../service/session-navigation-projection.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = defineProps<{
  sessionId: string;
  open: boolean;
  summary?: NavigationSummary | undefined;
  status: 'idle' | 'loading' | 'ready' | 'failed';
}>();
const emit = defineEmits<{ show: [sessionId: string] }>();
const activity = computed(() =>
  (props.status === 'ready' || props.status === 'loading') && props.summary?.hasRunningCollaborators
    ? translate('collaboration.runningCollaborators')
    : undefined
);
</script>

<template>
  <button
    type="button"
    class="mar-icon-button mar-icon-action conversation-collaboration-button"
    v-tooltip="translate('collaboration.entry')"
    :aria-description="status === 'failed' ? translate('collaboration.unavailable') : activity"
    :aria-label="translate('collaboration.entry')"
    :aria-expanded="open"
    aria-haspopup="dialog"
    @click="emit('show', sessionId)"
  >
    <span class="collaboration-icon">
      <MarIcon name="collaboration-network" />
      <span
        v-if="activity"
        class="collaboration-active-indicator mar-icon-status-badge"
        aria-hidden="true"
      />
    </span>
  </button>
</template>

<style scoped>
.conversation-collaboration-button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
}
.collaboration-icon {
  position: relative;
  display: inline-flex;
  font-size: var(--mar-ui-action-icon-size, 18px);
}
.collaboration-active-indicator {
  --mar-icon-status-size: 4px;
  --mar-icon-status-surface: var(--mar-conversation-canvas);
  inset-block-end: 0;
  inset-inline-end: 0;
}

@media (max-width: 767px) {
  .conversation-collaboration-button {
    width: 36px;
    height: 36px;
  }
}
</style>
