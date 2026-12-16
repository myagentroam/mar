<script setup lang="ts">
import { computed } from 'vue';
import WorkbenchSidebarToggle from './WorkbenchSidebarToggle.vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { SettingsSection } from '../../model/settings.js';
import { translate } from '../../service/locale-preference-service.js';
import type { WorkbenchView } from '../../util/workbench-route.js';
import type { AutomationSection } from '../automation/automation-navigation.js';
type ManagementSection = string;

const props = defineProps<{
  readonly mobileFilesOpen?: boolean;
  readonly mobileViewport: boolean;
  readonly view: WorkbenchView;
  readonly scheduleSection?: AutomationSection | undefined;
  readonly scheduleSessionScoped?: boolean;
  readonly sidebarCollapsed: boolean;
  readonly workspaceStartupBlocked?: boolean;
  readonly settingsSection: SettingsSection;
  readonly managementSection: ManagementSection;
  readonly settingsItems: readonly { readonly id: SettingsSection; readonly label: string }[];
  readonly managementItems: readonly { readonly id: ManagementSection; readonly label: string }[];
  readonly conversationTitle: string | undefined;
}>();

const workspaceTabsActive = computed(() => props.view === 'nodes' && !props.mobileViewport);
const rootLabelKey = computed(() =>
  props.view === 'nodes'
    ? 'navigation.nodes'
    : props.view === 'automations'
      ? 'generated.automation.panelTitle'
      : props.view === 'settings'
        ? 'navigation.settings'
        : props.view === 'conversations'
          ? 'navigation.conversations'
          : 'navigation.management'
);
const currentLabel = computed(() => {
  if (props.view === 'automations')
    return translate(
      props.scheduleSessionScoped
        ? 'generated.automation.sessionTitle'
        : `generated.automation.${props.scheduleSection ?? 'mine'}`
    );
  if (props.view === 'conversations') return props.conversationTitle;
  if (props.view === 'settings')
    return props.settingsItems.find((item) => item.id === props.settingsSection)?.label;
  if (props.view === 'management')
    return props.managementItems.find((item) => item.id === props.managementSection)?.label;
  return undefined;
});

const emit = defineEmits<{
  toggleSidebar: [];
  toggleMobileFiles: [];
}>();
</script>

<template>
  <header :class="['workbench-header', { 'workspace-tabs-active': workspaceTabsActive }]">
    <WorkbenchSidebarToggle
      v-if="view !== 'nodes' || !workspaceStartupBlocked"
      :expanded="!sidebarCollapsed"
      @toggle="emit('toggleSidebar')"
    />
    <div v-if="workspaceTabsActive" class="workspace-tabs-slot">
      <slot name="workspace-tabs"></slot>
    </div>
    <div v-else class="breadcrumb" :aria-label="$t('navigation.currentLocation')">
      <span>{{ $t(rootLabelKey) }}</span>
      <template v-if="currentLabel">
        <MarIcon
          class="breadcrumb-separator"
          name="chevron-right"
          size="0.65rem"
          aria-hidden="true"
        />
        <component
          :is="view === 'automations' ? 'h1' : 'strong'"
          v-tooltip="view === 'conversations' ? currentLabel : undefined"
          >{{ currentLabel }}</component
        >
      </template>
    </div>
    <button
      v-if="mobileViewport && view === 'conversations'"
      type="button"
      class="conversation-mobile-files-button mar-workbench-action mar-icon-button mar-icon-action mar-icon-action--panel-toggle"
      :aria-label="$t('conversations.mobileFiles')"
      aria-controls="conversation-pane-files"
      :aria-expanded="mobileFilesOpen"
      @click="emit('toggleMobileFiles')"
    >
      <MarIcon name="folder-open" aria-hidden="true" />
    </button>
  </header>
</template>

<style scoped>
.workbench-header {
  box-sizing: border-box;
  display: flex;
  height: var(--mar-workbench-header-height);
  flex: 0 0 var(--mar-workbench-header-height);
  align-items: center;
  gap: 0.35rem;
  border-bottom: 1px solid var(--mar-border-subtle);
  background: var(--mar-bg-chrome);
  padding: 0 64px 0 4px;
}

.workbench-header.workspace-tabs-active {
  gap: 0;
}

.workspace-tabs-slot {
  display: flex;
  min-width: 0;
  height: 100%;
  flex: 1 1 auto;
  align-items: center;
  overflow: visible;
}

.breadcrumb {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 0.35rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.45;
}

.breadcrumb > span {
  flex: none;
  white-space: nowrap;
}

.breadcrumb-separator {
  flex: none;
  align-self: center;
  color: var(--mar-text-secondary);
}

.breadcrumb strong,
.breadcrumb h1 {
  min-width: 0;
  overflow: hidden;
  color: var(--mar-text-primary);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.breadcrumb h1 {
  margin: 0;
  font-size: inherit;
}

@media (max-width: 767px) {
  .workbench-header:has(.conversation-mobile-files-button) {
    padding-inline-end: 4px;
  }
  .conversation-mobile-files-button {
    margin-inline-start: auto;
    flex: none;
  }
  .breadcrumb {
    font-size: var(--mar-font-size-body);
  }
  .breadcrumb strong,
  .breadcrumb h1 {
    font-size: 0.9375rem;
  }
  .workbench-header {
    height: auto;
    min-block-size: 42px;
    flex: none;
    padding-block: 4px;
    padding-inline: 0 14px;
  }
}
</style>
