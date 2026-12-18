<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { translate } from '../../service/locale-preference-service.js';
import type { CollaborationViewMode } from '../../util/collaboration-view.js';

/** Presents view choice and quick locate without owning the canvas, session, or board selection. */
const props = defineProps<{
  mode: CollaborationViewMode;
  running: readonly { id: string; title: string; parentTitle: string | undefined }[];
  showActivity: boolean;
  truncated: boolean;
}>();
const emit = defineEmits<{
  mode: [mode: CollaborationViewMode];
  locate: [id: string];
}>();
const options = computed(
  () =>
    [
      { value: 'running', label: translate('collaboration.runningOnly') },
      { value: 'all', label: translate('collaboration.viewAll') }
    ] as const
);
const runningLabel = computed(() =>
  props.showActivity
    ? translate(
        props.truncated ? 'collaboration.loadedRunningCount' : 'collaboration.runningCount',
        {
          count: props.running.length
        }
      )
    : translate('collaboration.runningUnknown')
);
const toolbar = useTemplateRef<HTMLElement>('toolbar');
const runningMenu = useTemplateRef<MarDropdownInstance>('runningMenu');
const hasRunningMenu = computed(() => props.showActivity && props.running.length > 0);

watch([hasRunningMenu, () => props.running], ([available, sessions]) => {
  const element = toolbar.value;
  const focused = element?.ownerDocument.activeElement;
  if (!(focused instanceof HTMLElement) || !element?.contains(focused)) return;
  if (!available) {
    // The running trigger and its popup disappear together; keep focus inside the toolbar.
    if (focused.closest('.mar-ui-dropdown')) {
      element.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus({
        preventScroll: true
      });
    }
  } else if (
    focused.dataset.runningSession &&
    !sessions.some(({ id }) => id === focused.dataset.runningSession)
  ) {
    runningMenu.value?.handleClose();
  }
});
</script>

<template>
  <div ref="toolbar" class="network-view-toolbar">
    <MarDropdown
      v-if="hasRunningMenu"
      ref="runningMenu"
      placement="bottom-start"
      :persistent="false"
      :popper-style="{ width: 'min(18rem, calc(100vw - 2rem))' }"
      @command="(id: string) => emit('locate', id)"
    >
      <MarButton>
        <span class="network-running-trigger-content">
          <span class="mar-session-activity" aria-hidden="true"><i /></span>
          <span class="network-running-label">{{ runningLabel }}</span>
          <MarIcon name="chevron-down" />
        </span>
      </MarButton>
      <template #dropdown>
        <MarDropdownMenu>
          <MarDropdownItem
            v-for="session in running"
            :key="session.id"
            icon="locate-current"
            :command="session.id"
            :data-running-session="session.id"
          >
            <span class="network-running-row">
              <span class="network-running-session">{{ session.title }}</span>
              <span v-if="session.parentTitle" class="network-running-parent">{{
                session.parentTitle
              }}</span>
            </span>
          </MarDropdownItem>
        </MarDropdownMenu>
      </template>
    </MarDropdown>
    <span v-else class="network-running-status" role="status">{{ runningLabel }}</span>
    <MarSegmented
      :model-value="mode"
      :options="options"
      :label="translate('collaboration.viewMode')"
      @update:model-value="emit('mode', $event)"
    />
  </div>
</template>

<style scoped>
.network-view-toolbar {
  display: flex;
  flex: none;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.375rem 0.625rem;
  padding: 0.5rem 0.625rem;
  border-block-end: 1px solid var(--mar-workbench-divider);
}
.network-view-toolbar > :last-child {
  margin-inline-start: auto;
}
.network-running-trigger-content {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}
.network-running-label {
  text-box: trim-both text;
}
.network-running-trigger-content > .mar-icon {
  flex: none;
}
.network-running-status,
.network-running-parent {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.network-running-row {
  display: grid;
  gap: 0.125rem;
  min-width: 0;
  padding-block: 0.125rem;
}
.network-running-session {
  color: var(--mar-text-primary);
}
</style>
