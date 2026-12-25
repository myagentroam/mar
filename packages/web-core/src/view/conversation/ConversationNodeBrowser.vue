<script setup lang="ts">
// Keep profile dialogs and their navigation pinned to the mounted Chat browser.
import { ref } from 'vue';
import type { BrowserCapability } from '@myagentroam/protocol';
import type {
  WorkbenchBrowserService,
  BrowserDestination
} from '../../service/workbench-browser-service.js';
import type { AsideWorkspace } from '../../service/workbench-aside-service.js';
import WorkspaceNodeBrowser from '../workbench/WorkspaceNodeBrowser.vue';
import BrowserHistoryDialog from '../workbench/BrowserHistoryDialog.vue';
import BrowserClearDialog from '../settings/BrowserClearDialog.vue';

defineProps<{
  scope: AsideWorkspace;
  browser: WorkbenchBrowserService;
  connected: boolean;
  capability: BrowserCapability;
  label: string;
  restoreId?: string | undefined;
}>();
const emit = defineEmits<{ closed: []; settings: [id: string | undefined]; restored: [] }>();
const data = ref<{ kind: 'cache' | 'history'; id: string }>();
const requested = ref<BrowserDestination>();
function showData(kind: 'cache' | 'history', id: string) {
  data.value = { kind, id };
}
function open(url: string) {
  data.value = undefined;
  requested.value = { url };
}
</script>
<template>
  <WorkspaceNodeBrowser
    :scope="scope"
    :browser="browser"
    :connected="connected"
    :capability="{
      ...capability,
      vnc: true,
      resizeViewport: true,
      tabIcons: true,
      downloadManagement: true,
      agentActivity: true,
      foregroundPresence: true,
      nativeTouch: true,
      contextMenu: true,
      find: true,
      tabControls: true
    }"
    :requested="requested"
    @consumed="requested = undefined"
    @data="showData"
    @closed="emit('closed')"
    :restore-id="restoreId"
    @restored="emit('restored')"
    @settings="emit('settings', $event)"
  />
  <BrowserHistoryDialog
    v-if="data?.kind === 'history'"
    :browser="browser"
    :connected="connected"
    :scope="scope"
    :scope-label="label"
    :expected-live-id="data.id"
    @close="data = undefined"
    @open="open"
  />
  <BrowserClearDialog
    v-if="data?.kind === 'cache'"
    :browser="browser"
    :connected="connected"
    :scope="scope"
    :scope-label="label"
    :expected-live-id="data.id"
    @close="data = undefined"
  />
</template>
