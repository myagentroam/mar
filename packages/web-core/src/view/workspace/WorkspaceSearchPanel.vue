<script setup lang="ts">
import { MarRadio, MarRadioGroup } from '@myagentroam/mar-ui/radio';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { computed, nextTick, ref, useId } from 'vue';
import type { WorkspaceContentSearchSnapshot } from '../../service/workspace-content-search-service.js';
import type { createWorkspaceContentSearchService } from '../../service/workspace-content-search-service.js';
import type {
  createWorkspaceSessionHistorySearchService,
  WorkspaceHistorySearchScope
} from '../../service/workspace-session-history-search-service.js';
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
  currentHistorySearch?: ReturnType<typeof createWorkspaceSessionHistorySearchService> | undefined;
  currentHistorySearchReady?: boolean | undefined;
  currentHistorySessionId?: string | undefined;
  historyScope?: WorkspaceHistorySearchScope | undefined;
  nodeId: string | undefined;
  workspaceId: string | undefined;
  openSession: WorkbenchSelectionView['openSession'];
}>();
const emit = defineEmits<{
  selectSegment: [segment: WorkspaceSearchSegment];
  selectHistoryScope: [scope: WorkspaceHistorySearchScope];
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
const currentOnly = computed(() => props.historyScope === 'session');
const historyService = computed(() =>
  currentOnly.value ? props.currentHistorySearch : props.sessionHistorySearch
);
const historyScopeLabelId = useId();
const historyScopes = computed(() => [
  {
    value: 'session' as const,
    label: translate('generated.workspaceInspector.currentSessionScope')
  },
  {
    value: 'workspace' as const,
    label: translate('generated.workspaceInspector.entireWorkspaceScope')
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
        class="mar-workbench-control"
        :model-value="activeSegment"
        :options="segments"
        :label="translate('generated.workspaceInspector.search')"
        block
        @update:model-value="emit('selectSegment', $event)"
      />
    </div>
    <div
      v-if="activeSegment === 'session-history' && (currentHistorySearchReady || currentOnly)"
      class="workspace-search-panel__scope"
    >
      <span :id="historyScopeLabelId" class="workspace-search-panel__scope-label">
        {{ translate('generated.workspaceInspector.historySearchScope') }}
      </span>
      <MarRadioGroup
        :aria-labelledby="historyScopeLabelId"
        :model-value="historyScope ?? 'workspace'"
        @update:model-value="emit('selectHistoryScope', $event)"
      >
        <MarRadio v-for="option in historyScopes" :key="option.value" :value="option.value">
          {{ option.label }}
        </MarRadio>
      </MarRadioGroup>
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
      v-if="historyService"
      v-show="activeSegment === 'session-history'"
      :key="currentOnly ? `session:${currentHistorySessionId ?? ''}` : 'workspace'"
      ref="sessionHistorySearchPanel"
      :service="historyService"
      :enabled="currentOnly ? currentHistorySearchReady === true : sessionHistorySearchReady"
      :active="visible && activeSegment === 'session-history'"
      :current-session="currentOnly"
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

.workspace-search-panel__mode,
.workspace-search-panel__scope {
  flex: none;
  min-width: 0;
  padding: 6px var(--mar-inspector-content-inset) 0;
}

.workspace-search-panel__scope {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.75rem;
}

.workspace-search-panel__scope-label {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
</style>
