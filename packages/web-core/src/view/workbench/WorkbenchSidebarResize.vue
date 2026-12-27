<script setup lang="ts">
// Both desktop sidebars share the same measured edge and persisted shell inset.
import { MarPanelResizeHandle } from '@myagentroam/mar-ui/panel-resize-handle';
import { WORKBENCH_PANEL_LIMITS } from '../../service/workbench-layout-service.js';
defineProps<{
  readonly target: HTMLElement | undefined;
  readonly sidebarId: string;
  readonly gestureKey: string;
}>();
const emit = defineEmits<{ resize: [width: number] }>();
const sidebarInset = 9;
</script>
<template>
  <MarPanelResizeHandle
    class="workbench-sidebar-resize"
    :target="target"
    :label="$t('generated.panelResize.sidebar')"
    :aria-controls="sidebarId"
    :min="WORKBENCH_PANEL_LIMITS.sidebar.min - sidebarInset"
    :max="WORKBENCH_PANEL_LIMITS.sidebar.max - sidebarInset"
    :direction="1"
    :gesture-key="gestureKey"
    @resize="emit('resize', $event + sidebarInset)"
  />
</template>
<style scoped>
.workbench-sidebar-resize {
  position: fixed;
  z-index: 6;
  top: calc(9px + var(--mar-titlebar-height, 0px));
  bottom: 9px;
  left: calc(var(--mar-workbench-sidebar-total-width) - 4px);
}
</style>
