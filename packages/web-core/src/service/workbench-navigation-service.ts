import type { WorkbenchView as ApplicationView } from '../util/workbench-route.js';
import type { SettingsSection as ApplicationSettings } from '../model/settings.js';
import type { AdminState } from './admin-auth-service.js';
import type { ManagementComposition } from './management-composition.js';
import { translate } from './locale-preference-service.js';
import type { MobileUtilityPanel } from './workbench-layout-service.js';
import { computed, proxyRefs, ref, watch, type Ref } from 'vue';
import {
  MOBILE_WORKBENCH_VIEWPORT_QUERY,
  transitionMobileWorkbenchLayout,
  type MobileWorkspaceSurface
} from '../util/mobile-workbench.js';

export interface WorkbenchNavigationService<
  WorkbenchView extends string,
  SettingsSection extends string,
  ManagementSection extends string
> {
  readonly view: Ref<WorkbenchView>;
  readonly settingsSection: Ref<SettingsSection>;
  readonly managementSection: Ref<ManagementSection>;
  readonly mobileViewport: Ref<boolean>;
  readonly sidebarCollapsed: Ref<boolean>;
  readonly mobileSidebarOpen: Ref<boolean>;
  readonly mobileWorkspaceSurface: Ref<MobileWorkspaceSurface>;
  readonly mobileUtilityPanel: Ref<MobileUtilityPanel | undefined>;
  start(): void;
  dispose(): void;
  selectView(view: WorkbenchView, mode?: 'preserve-layout'): void;
  closeMobileSidebar(): void;
  selectSettings(section: SettingsSection): void;
  selectManagement(section: ManagementSection): void;
  openMobileWorkspaceSurface(surface: Exclude<MobileWorkspaceSurface, 'conversation'>): void;
  closeMobileWorkspaceSurface(): void;
  selectMobileUtilityPanel(panel: MobileUtilityPanel | undefined): void;
}

export function createWorkbenchNavigationService<
  WorkbenchView extends string,
  SettingsSection extends string,
  ManagementSection extends string
>(options: {
  readonly initialView: WorkbenchView;
  readonly initialSettingsSection: SettingsSection;
  readonly initialManagementSection: ManagementSection;
  readonly opensMobileSidebar: (view: WorkbenchView) => boolean;
}): WorkbenchNavigationService<WorkbenchView, SettingsSection, ManagementSection> {
  const initialMobileViewport = window.matchMedia(MOBILE_WORKBENCH_VIEWPORT_QUERY).matches;
  const view = ref(options.initialView) as Ref<WorkbenchView>;
  const settingsSection = ref(options.initialSettingsSection) as Ref<SettingsSection>;
  const managementSection = ref(options.initialManagementSection) as Ref<ManagementSection>;
  const mobileViewport = ref(initialMobileViewport);
  const sidebarCollapsed = ref(initialMobileViewport);
  const mobileSidebarOpen = ref(false);
  const mobileWorkspaceSurface = ref<MobileWorkspaceSurface>('conversation');
  const mobileUtilityPanel = ref<MobileUtilityPanel>();
  let viewportQuery: MediaQueryList | undefined;

  function updateViewportMode(nextMobileViewport: boolean, force = false): void {
    const next = transitionMobileWorkbenchLayout(
      {
        mobileViewport: mobileViewport.value,
        sidebarCollapsed: sidebarCollapsed.value,
        mobileSidebarOpen: mobileSidebarOpen.value,
        mobileWorkspaceSurface: mobileWorkspaceSurface.value
      },
      nextMobileViewport,
      force
    );
    if (force || nextMobileViewport !== mobileViewport.value) mobileUtilityPanel.value = undefined;
    mobileViewport.value = next.mobileViewport;
    sidebarCollapsed.value = next.sidebarCollapsed;
    mobileSidebarOpen.value = next.mobileSidebarOpen;
    mobileWorkspaceSurface.value = next.mobileWorkspaceSurface;
  }

  function handleViewportChange(event: MediaQueryListEvent): void {
    updateViewportMode(event.matches);
  }

  function start(): void {
    if (viewportQuery !== undefined) return;
    viewportQuery = window.matchMedia(MOBILE_WORKBENCH_VIEWPORT_QUERY);
    updateViewportMode(viewportQuery.matches, true);
    viewportQuery.addEventListener('change', handleViewportChange);
  }

  function dispose(): void {
    viewportQuery?.removeEventListener('change', handleViewportChange);
    viewportQuery = undefined;
  }

  function closeMobileWorkspaceSurface(): void {
    mobileWorkspaceSurface.value = 'conversation';
  }

  function closeMobileSidebar(): void {
    mobileUtilityPanel.value = undefined;
    if (mobileViewport.value) mobileSidebarOpen.value = false;
  }

  function selectView(nextView: WorkbenchView, mode?: 'preserve-layout'): void {
    if (mode === 'preserve-layout') {
      view.value = nextView;
      return;
    }
    mobileUtilityPanel.value = undefined;
    view.value = nextView;
    if (mobileViewport.value) {
      closeMobileWorkspaceSurface();
      mobileSidebarOpen.value = options.opensMobileSidebar(nextView);
      return;
    }
    sidebarCollapsed.value = false;
  }

  function selectSettings(section: SettingsSection): void {
    settingsSection.value = section;
    closeMobileSidebar();
  }

  function selectManagement(section: ManagementSection): void {
    managementSection.value = section;
    closeMobileSidebar();
  }

  function openMobileWorkspaceSurface(
    surface: Exclude<MobileWorkspaceSurface, 'conversation'>
  ): void {
    if (!mobileViewport.value) return;
    mobileUtilityPanel.value = undefined;
    closeMobileSidebar();
    mobileWorkspaceSurface.value = surface;
  }

  function selectMobileUtilityPanel(panel: MobileUtilityPanel | undefined): void {
    if (!mobileViewport.value) return;
    const hadUtilityPanel = mobileUtilityPanel.value !== undefined;
    mobileUtilityPanel.value = panel;
    if (panel === undefined) {
      if (hadUtilityPanel) closeMobileSidebar();
      return;
    }
    mobileSidebarOpen.value = true;
    closeMobileWorkspaceSurface();
  }

  return {
    view,
    settingsSection,
    managementSection,
    mobileViewport,
    sidebarCollapsed,
    mobileSidebarOpen,
    mobileWorkspaceSurface,
    mobileUtilityPanel,
    start,
    dispose,
    selectView,
    closeMobileSidebar,
    selectSettings,
    selectManagement,
    openMobileWorkspaceSurface,
    closeMobileWorkspaceSurface,
    selectMobileUtilityPanel
  };
}

export function createWorkbenchNavigationPresentation<ManagementSection extends string>(input: {
  readonly navigation: WorkbenchNavigationService<
    ApplicationView,
    ApplicationSettings,
    ManagementSection
  >;
  readonly management: Pick<ManagementComposition<ManagementSection>, 'items'>;
  readonly admin: Readonly<Ref<AdminState>>;
  readonly defaultManagement: ManagementSection;

  readonly recoverNotifications: () => Promise<unknown>;
  readonly layout: Pick<
    ReturnType<typeof import('./workbench-layout-service.js').createWorkbenchLayoutService>,
    'panelWidths' | 'setPanelWidth'
  >;
}) {
  type WorkbenchView = ApplicationView;
  type SettingsSection = ApplicationSettings;
  const navigationService = input.navigation;
  const {
    view,
    managementSection,
    mobileViewport,
    mobileSidebarOpen,
    mobileUtilityPanel,
    mobileWorkspaceSurface,
    sidebarCollapsed,
    closeMobileSidebar,
    closeMobileWorkspaceSurface,
    openMobileWorkspaceSurface,
    selectView: selectWorkbenchView
  } = navigationService;
  const managementComposition = input.management;
  const admin = input.admin;
  const conversationMobileFilesOpen = ref(false);

  watch(mobileViewport, (mobile) => {
    if (!mobile) {
      conversationMobileFilesOpen.value = false;
    }
  });

  const navigationItems = computed<
    readonly {
      readonly id: WorkbenchView;
      readonly label: string;
      readonly icon: string;
    }[]
  >(() => [
    { id: 'nodes', label: translate('navigation.nodes'), icon: '◫' },
    { id: 'automations', label: translate('generated.automation.panelTitle'), icon: '▣' },
    { id: 'management' as const, label: translate('navigation.management'), icon: '☷' },
    { id: 'settings', label: translate('navigation.settings'), icon: '⚙' }
  ]);

  const sidebarContentVisible = computed(() => !sidebarCollapsed.value || mobileSidebarOpen.value);

  const settingsItems = computed(() => [
    {
      id: 'appearance' as const,
      label: translate('settings.appearance'),
      groupKey: 'navigation.groups.workbench'
    },
    {
      id: 'my-apps' as const,
      label: translate('miniApps.mine'),
      groupKey: 'navigation.groups.workbench'
    },
    {
      id: 'notifications' as const,
      label: translate('workbenchNotificationCenter.preferences.title'),
      groupKey: 'navigation.groups.workbench'
    },
    {
      id: 'shortcuts' as const,
      label: translate('navigation.shortcuts'),
      groupKey: 'navigation.groups.workbench'
    },
    {
      id: 'model-order' as const,
      label: translate('marAgentModels.personalOrderTab'),
      groupKey: 'navigation.groups.agent'
    },
    {
      id: 'personal-instructions' as const,
      label: translate('navigation.personalInstructions'),
      groupKey: 'navigation.groups.agent'
    },
    {
      id: 'quick-prompts' as const,
      label: translate('quickPrompts.title'),
      groupKey: 'navigation.groups.agent'
    },
    {
      id: 'memory' as const,
      label: translate('memory.title'),
      groupKey: 'navigation.groups.agent'
    },
    {
      id: 'git' as const,
      label: translate('personalGit.title'),
      groupKey: 'navigation.groups.tools'
    },
    {
      id: 'browser' as const,
      label: translate('browser.settings'),
      groupKey: 'navigation.groups.tools'
    },
    {
      id: 'account' as const,
      label: translate('navigation.account'),
      groupKey: 'navigation.groups.identity'
    },
    {
      id: 'usage' as const,
      label: translate('usageStatistics.title'),
      groupKey: 'navigation.groups.identity'
    },
    {
      id: 'api-keys' as const,
      label: translate('navigation.personalKey'),
      groupKey: 'navigation.groups.identity'
    },
    {
      id: 'developer' as const,
      label: translate('miniApps.developer'),
      groupKey: 'navigation.groups.other'
    },
    {
      id: 'about' as const,
      label: translate('navigation.about'),
      groupKey: 'navigation.groups.other'
    }
  ]);

  const managementItems = computed(() =>
    managementComposition.items(admin.value).map(({ id, labelKey, icon, groupKey }) => ({
      groupKey,
      id,
      label: translate(labelKey),
      icon
    }))
  );

  watch(
    [view, managementItems, managementSection],
    () => {
      if (
        view.value === 'management' &&
        admin.value.authenticated &&
        !managementItems.value.some((item) => item.id === managementSection.value)
      )
        managementSection.value = input.defaultManagement;
    },
    { immediate: true }
  );

  function selectNavigation(nextView: WorkbenchView): void {
    const previousView = view.value;

    const isSessionView = nextView === 'nodes' || nextView === 'conversations';
    const repeatsCurrentView = previousView === nextView;
    conversationMobileFilesOpen.value = false;
    if (nextView === 'automations' && repeatsCurrentView) {
      if (mobileViewport.value) {
        selectMobileUtilityPanel(
          mobileUtilityPanel.value === 'automations' ? undefined : 'automations'
        );
      } else sidebarCollapsed.value = false;
      return;
    }
    const collapseSidebar =
      mobileViewport.value &&
      repeatsCurrentView &&
      mobileSidebarOpen.value &&
      mobileUtilityPanel.value === undefined;
    if (mobileViewport.value && repeatsCurrentView && isSessionView) {
      closeMobileSidebar();
      closeMobileWorkspaceSurface();
      mobileSidebarOpen.value = !collapseSidebar;
      return;
    }
    if (
      nextView === 'management' &&
      !managementItems.value.some((item) => item.id === managementSection.value)
    )
      managementSection.value = managementItems.value[0]?.id ?? input.defaultManagement;
    const enteringContent = (isSessionView || nextView === 'automations') && !repeatsCurrentView;

    if (mobileViewport.value && (collapseSidebar || enteringContent)) {
      closeMobileSidebar();
      closeMobileWorkspaceSurface();
      selectWorkbenchView(nextView, 'preserve-layout');
    } else selectWorkbenchView(nextView);
    if (!repeatsCurrentView && isSessionView)
      void input.recoverNotifications().catch(() => undefined);
  }

  function closeConversationMobileFiles(): void {
    conversationMobileFilesOpen.value = false;
  }

  function selectMobileUtilityPanel(panel: typeof mobileUtilityPanel.value): void {
    if (!mobileViewport.value) return;
    if (panel !== undefined) {
      closeConversationMobileFiles();
    }
    navigationService.selectMobileUtilityPanel(panel);
  }

  return {
    navigationItems,
    settingsItems,
    managementItems,
    selectNavigation,
    selectMobileUtilityPanel,
    conversationMobileFilesOpen,
    closeConversationMobileFiles,
    layoutView: proxyRefs({
      mobileViewport,
      mobileSidebarOpen,
      mobileUtilityPanel,
      mobileWorkspaceSurface,
      closeMobileSidebar,
      closeMobileWorkspaceSurface,
      openMobileWorkspaceSurface,
      selectMobileUtilityPanel,
      sidebarCollapsed,
      sidebarContentVisible,
      panelWidths: input.layout.panelWidths,
      setPanelWidth: input.layout.setPanelWidth
    })
  };
}
