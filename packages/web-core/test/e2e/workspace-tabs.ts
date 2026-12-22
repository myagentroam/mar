import { createTooltipApp as createApp } from './tooltip-app.js';
import { chatTab } from '../../src/service/workbench-tab-collection.js';
import { h, ref } from 'vue';
import '../../src/styles.css';
import WorkspaceTabs from '../../src/view/workspace/WorkspaceTabs.vue';
import WorkbenchHeader from '../../src/view/workbench/WorkbenchHeader.vue';
import type { WorkspaceTab } from '../../src/model/workbench.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';

const activeTabId = ref('node-1:workspace-1');
const connected = ref(true);
const sidebarCollapsed = ref(false);
const parameters = new URLSearchParams(location.search);
const locale = parameters.get('locale');
const theme = parameters.get('theme');
if (theme === 'daylight' || theme === 'dark') themePreferenceService().setTheme(theme);
const boundaryLayout = parameters.get('layout') === 'boundary';
const dynamicLayout = boundaryLayout || parameters.get('layout') === 'dynamic';
const inHeader = parameters.get('placement') === 'header';
const longMenuLabel = parameters.get('long-menu-label');
const longMenuNode = parameters.get('long-menu-node');
const hasStatus = ref(!dynamicLayout);
localePreferenceService().setLocale(locale === 'en-US' ? 'en-US' : 'zh-CN');
const tabs = ref<WorkspaceTab[]>([
  {
    id: 'node-1:workspace-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    label: 'Workspace one',
    lastActiveAt: 1,
    pinned: dynamicLayout
  },
  {
    id: 'node-1:workspace-2',
    nodeId: 'node-1',
    workspaceId: 'workspace-2',
    label: longMenuLabel ?? 'Workspace two',
    lastActiveAt: 2,
    pinned: dynamicLayout
  }
]);
if (dynamicLayout) {
  tabs.value.push({
    id: 'node-1:workspace-3',
    nodeId: 'node-1',
    workspaceId: 'workspace-3',
    label: 'Workspace three',
    lastActiveAt: 3,
    pinned: false
  });
}
if (boundaryLayout) {
  for (let index = 4; index <= 6; index++) {
    tabs.value.push({
      id: `node-1:workspace-${index}`,
      nodeId: 'node-1',
      workspaceId: `workspace-${index}`,
      label: `Workspace ${index}`,
      lastActiveAt: index,
      pinned: false
    });
  }
}
const requestedTabCount = Number(parameters.get('tab-count'));
if (Number.isInteger(requestedTabCount) && requestedTabCount > 0)
  tabs.value = tabs.value.slice(0, requestedTabCount);
const maxWidth = boundaryLayout
  ? '760px'
  : dynamicLayout
    ? inHeader
      ? '480px'
      : '640px'
    : '350px';
const app = createApp({
  render: () =>
    h(
      'main',
      {
        style: { maxWidth }
      },
      [
        h(
          'button',
          {
            onClick: () => {
              connected.value = !connected.value;
            }
          },
          'Toggle connection'
        ),
        h('button', { onClick: () => (hasStatus.value = !hasStatus.value) }, 'Toggle status'),
        boundaryLayout
          ? h(
              'button',
              {
                onClick: () => {
                  tabs.value = tabs.value.map((tab) =>
                    tab.id === activeTabId.value ? { ...tab, selectedSessionId: 'session-1' } : tab
                  );
                }
              },
              'Remember session'
            )
          : null,
        renderWorkspaceTabs()
      ]
    )
});

function renderWorkspaceTabs() {
  const content = h(WorkspaceTabs, {
    placement: inHeader ? 'header' : 'body',
    tabs: parameters.has('chat')
      ? [tabs.value[0]!, chatTab('node-1', 'conversation', 'Chat one')]
      : tabs.value,
    activeTabId: activeTabId.value,
    nodeLabel: (tab: WorkspaceTab) =>
      longMenuNode && tab.workspaceId !== 'workspace-3'
        ? longMenuNode
        : dynamicLayout
          ? 'Medium Node display'
          : 'A very long Node name that must truncate before status indicators',
    directAvailable: () => connected.value,
    directDescription: () => 'Peer-to-peer connection available (Private network IPv4 UDP)',
    runActivity: (_nodeId: string, workspaceId: string) =>
      hasStatus.value && workspaceId === 'workspace-1' ? ('running' as const) : undefined,
    unreadKind: (_nodeId: string, workspaceId: string) =>
      !dynamicLayout && hasStatus.value && workspaceId === 'workspace-1'
        ? ('unread' as const)
        : undefined,
    onActivate: (tab: WorkspaceTab) => {
      activeTabId.value = tab.id;
    },
    onReorder: (tabId: string, targetIndex: number) => {
      const sourceIndex = tabs.value.findIndex((tab) => tab.id === tabId);
      if (sourceIndex < 0) return;
      const reordered = [...tabs.value];
      const [tab] = reordered.splice(sourceIndex, 1);
      if (tab === undefined) return;
      reordered.splice(targetIndex, 0, tab);
      tabs.value = reordered;
    },
    onPin: (tabId: string, pinned: boolean) => {
      tabs.value = tabs.value.map((tab) => (tab.id === tabId ? { ...tab, pinned } : tab));
    },
    onClose: (tab: WorkspaceTab) => {
      tabs.value = tabs.value.filter((candidate) => candidate.id !== tab.id);
    }
  });
  return inHeader
    ? h(
        WorkbenchHeader,
        {
          // Match the desktop header surface supplied by WorkbenchSurface.
          style: { background: 'var(--mar-bg-panel)' },
          mobileViewport: false,
          view: 'nodes',
          sidebarCollapsed: sidebarCollapsed.value,
          onToggleSidebar: () => (sidebarCollapsed.value = !sidebarCollapsed.value),
          settingsSection: 'account',
          managementSection: '',
          settingsItems: [],
          managementItems: [],
          conversationTitle: undefined
        },
        { 'workspace-tabs': () => content }
      )
    : content;
}

app.use(i18n).mount('#app');
