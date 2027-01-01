<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { computed, inject } from 'vue';
import { settingsHeaderActions } from '../settings/settings-header-actions.js';
import WorkbenchSidebarToggle from './WorkbenchSidebarToggle.vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { SettingsSection } from '../../model/settings.js';
import { translate } from '../../service/locale-preference-service.js';
import type { WorkbenchView } from '../../util/workbench-route.js';
import type { AutomationSection } from '../automation/automation-navigation.js';
type ManagementSection = string;

const actions = inject(settingsHeaderActions, null);
const props = defineProps<{
  readonly canReturn?: boolean;
  readonly mobileViewport: boolean;
  readonly view: WorkbenchView;
  readonly scheduleSection?: AutomationSection | undefined;
  readonly scheduleScope?: 'chat' | 'session' | undefined;
  readonly sidebarCollapsed: boolean;

  readonly settingsSection: SettingsSection;
  readonly managementSection: ManagementSection;
  readonly settingsItems: readonly { readonly id: SettingsSection; readonly label: string }[];
  readonly managementItems: readonly { readonly id: ManagementSection; readonly label: string }[];
}>();

const workspaceTabsActive = computed(
  () => (props.view === 'nodes' || props.view === 'conversations') && !props.mobileViewport
);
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
      props.scheduleScope
        ? props.scheduleScope === 'chat'
          ? 'generated.automation.chatTitle'
          : 'generated.automation.sessionTitle'
        : `generated.automation.${props.scheduleSection ?? 'mine'}`
    );

  if (props.view === 'settings')
    return props.settingsItems.find((item) => item.id === props.settingsSection)?.label;
  if (props.view === 'management')
    return props.managementItems.find((item) => item.id === props.managementSection)?.label;
  return undefined;
});

const emit = defineEmits<{
  returnContext: [];
  toggleSidebar: [];
}>();
</script>

<template>
  <header :class="['workbench-header', { 'workspace-tabs-active': workspaceTabsActive }]">
    <WorkbenchSidebarToggle :expanded="!sidebarCollapsed" @toggle="emit('toggleSidebar')" />
    <MarButton
      v-if="canReturn"
      icon="chevron-left"
      class="context-back"
      :aria-label="$t('navigation.returnContext')"
      :title="$t('navigation.returnContext')"
      @click="emit('returnContext')"
      >{{ $t('navigation.back') }}</MarButton
    >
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
        <component :is="view === 'automations' || view === 'settings' ? 'h1' : 'strong'">{{
          currentLabel
        }}</component>
      </template>
    </div>
    <div v-if="view === 'settings'" ref="actions" class="settings-header-actions" />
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
  border-bottom: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-chrome);
  padding: 0 64px 0 4px;
}

.settings-header-actions {
  display: flex;
  flex: none;
  margin-inline-start: auto;
}
.settings-header-actions:empty {
  display: none;
}
.context-back {
  flex: none;
  margin-inline-end: 0.375rem;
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
  .breadcrumb {
    font-size: var(--mar-font-size-body);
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
