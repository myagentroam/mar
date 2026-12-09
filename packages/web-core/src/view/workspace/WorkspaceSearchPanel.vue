<script setup lang="ts">
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { computed, nextTick, ref } from 'vue';
import type { WorkspaceContentSearchSnapshot } from '../../service/workspace-content-search-service.js';
import type { createWorkspaceContentSearchService } from '../../service/workspace-content-search-service.js';
import type { createWorkspaceSessionHistorySearchService } from '../../service/workspace-session-history-search-service.js';
import type { WorkspaceSearchSegment } from '../workbench-contract.js';
import type { WorkbenchSelectionView } from '../../service/workbench-session-selection-service.js';
import { translate } from '../../service/locale-preference-service.js';
import WorkspaceContentSearch from './WorkspaceContentSearch.vue';
import WorkspaceSessionHistorySearch from './WorkspaceSessionHistorySearch.vue';

const props = defineProps<{
  contentSearch: ReturnType<typeof createWorkspaceContentSearchService>;
  sessionHistorySearch: ReturnType<typeof createWorkspaceSessionHistorySearchService>;
  visible: boolean;
  activeSegment: WorkspaceSearchSegment;
  contentSearchReady: boolean;
  sessionHistorySearchReady: boolean;
  nodeId: string | undefined;
  workspaceId: string | undefined;
  openSession: WorkbenchSelectionView['openSession'];
}>();
const emit = defineEmits<{
  selectSegment: [segment: WorkspaceSearchSegment];
  openFile: [path: string, line: number, column: number, external: boolean];
}>();

interface ContentSearchPanelHandle {
  focus(): Promise<void>;
  snapshot(): WorkspaceContentSearchSnapshot;
  restore(value: WorkspaceContentSearchSnapshot): void;
}
interface SessionHistorySearchPanelHandle {
  focus(): Promise<void>;
}

const contentSearchPanel = ref<ContentSearchPanelHandle>();
const sessionHistorySearchPanel = ref<SessionHistorySearchPanelHandle>();
// These options select the query scope within one tool, not another set of Workbench tabs.
const segments = computed(() => [
  { value: 'files' as const, label: translate('generated.workspaceInspector.fileSearchTab') },
  {
    value: 'session-history' as const,
    label: translate('generated.workspaceInspector.sessionHistorySearchTab')
  }
]);

async function focus(): Promise<void> {
  await nextTick();
  if (props.activeSegment === 'session-history') await sessionHistorySearchPanel.value?.focus();
  else await contentSearchPanel.value?.focus();
}

function snapshot(): WorkspaceContentSearchSnapshot {
  return contentSearchPanel.value?.snapshot() ?? props.contentSearch.snapshot();
}

function restore(value: WorkspaceContentSearchSnapshot): void {
  contentSearchPanel.value?.restore(value);
}

defineExpose({ focus, snapshot, restore });
</script>

<template>
  <div v-show="visible" class="workspace-search-panel">
    <div class="workspace-search-panel__mode">
      <MarSegmented
        :model-value="activeSegment"
        :options="segments"
        :label="translate('generated.workspaceInspector.search')"
        block
        @update:model-value="emit('selectSegment', $event)"
      />
    </div>
    <WorkspaceContentSearch
      v-show="activeSegment === 'files'"
      ref="contentSearchPanel"
      :service="contentSearch"
      :enabled="contentSearchReady"
      :node-id="nodeId"
      :workspace-id="workspaceId"
      @open="(path, line, column, external) => emit('openFile', path, line, column, external)"
    />
    <WorkspaceSessionHistorySearch
      v-show="activeSegment === 'session-history'"
      ref="sessionHistorySearchPanel"
      :service="sessionHistorySearch"
      :enabled="sessionHistorySearchReady"
      :active="visible && activeSegment === 'session-history'"
      :open-session="openSession"
    />
  </div>
</template>

<style scoped>
.workspace-search-panel {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}

.workspace-search-panel__mode {
  flex: none;
  min-width: 0;
  padding: 0.375rem var(--mar-inspector-content-inset) 0;
}
</style>
