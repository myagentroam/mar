import type { MobileWorkspaceSurface } from '../util/mobile-workbench.js';
import { ref, type Ref } from 'vue';
import { workspaceTabId } from '../util/workbench-presentation.js';
import type { WorkspaceTab } from '../model/workbench.js';
import { chatTab, draftTab, restoreTabs, type WorkbenchTab } from './workbench-tab-collection.js';

interface WorkbenchLayout {
  readonly sidebarCollapsed?: boolean;
  readonly explorerCollapsed?: boolean;
  readonly expandedNodeIds?: readonly string[];
  readonly nodeOrder?: readonly string[];
  readonly workspaceOrderByNode?: Readonly<Record<string, readonly string[]>>;
}

interface WorkbenchLayoutServiceOptions {
  readonly storage?: { readonly local: Storage; readonly session: Storage };
  readonly sidebarCollapsed: Ref<boolean>;
  readonly expandedNodeIds: Ref<readonly string[]>;
  readonly nodeOrder: Ref<readonly string[]>;
  readonly workspaceOrderByNode: Ref<Readonly<Record<string, readonly string[]>>>;
  readonly workspaceTabs: Ref<readonly WorkbenchTab[]>;
  readonly maxWorkspaceTabs: number;
  readonly restoreTree: (
    expandedNodeIds: readonly string[],
    workspaceOrderByNode: Readonly<Record<string, readonly string[]>>,
    nodeOrder: readonly string[]
  ) => void;
  readonly restoreTabs: (tabs: readonly WorkbenchTab[]) => void;
}

const LAYOUT_STORAGE_KEY = 'mar.workbench.layout.v1';
const TABS_STORAGE_KEY = 'mar.workbench.tabs.v1';
const WIDTHS_STORAGE_KEY = 'mar.workbench.panel-widths.v1';
const SIDEBAR_STORAGE_KEY = 'mar.workbench.sidebar-collapsed.v1';

export const WORKBENCH_PANEL_LIMITS = {
  sidebar: { min: 220, max: 420 },
  compact: { min: 275, max: 600, defaultWidth: 320 },
  content: { min: 480, max: 1280, defaultWidth: 640 }
} as const;
export type WorkbenchPanel = keyof typeof WORKBENCH_PANEL_LIMITS;
export type AsideViewMode = 'compact' | 'content';
// Web pages use the content preference but may still fit beside Main at compact width.
export function webPageAsideMode(contentWidth: number | undefined): AsideViewMode {
  return contentWidth === undefined ? 'compact' : 'content';
}
type PanelWidths = Partial<Record<WorkbenchPanel, number>>;

function panelWidth(panel: WorkbenchPanel, value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const { min, max } = WORKBENCH_PANEL_LIMITS[panel];
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function createWorkbenchLayoutService(options: WorkbenchLayoutServiceOptions) {
  const panelWidths = ref<PanelWidths>({});
  let local = options.storage?.local ?? localStorage;
  let session = options.storage?.session ?? sessionStorage;

  function setPanelWidth(panel: WorkbenchPanel, value: number): void {
    const width = panelWidth(panel, value);
    if (width === undefined || panelWidths.value[panel] === width) return;
    panelWidths.value = { ...panelWidths.value, [panel]: width };
    try {
      localStorage.setItem(WIDTHS_STORAGE_KEY, JSON.stringify(panelWidths.value));
    } catch {
      // Resizing remains usable when browser persistence is unavailable.
    }
  }

  function asideWidth(
    mode: AsideViewMode,
    availableWidth: number,
    mainMinWidth: number
  ): number | undefined {
    const config = WORKBENCH_PANEL_LIMITS[mode];
    const available = availableWidth - mainMinWidth;
    if (!Number.isFinite(available) || available < config.min) return undefined;
    return Math.min(panelWidths.value[mode] ?? config.defaultWidth, config.max, available);
  }

  function persist(): void {
    try {
      sessionStorage.setItem(SIDEBAR_STORAGE_KEY, String(options.sidebarCollapsed.value));
    } catch {
      // Browser preferences remain usable when persistence is unavailable.
    }
    try {
      session.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({
          sidebarCollapsed: options.sidebarCollapsed.value,
          expandedNodeIds: options.expandedNodeIds.value,
          nodeOrder: options.nodeOrder.value,
          workspaceOrderByNode: options.workspaceOrderByNode.value
        } satisfies WorkbenchLayout)
      );
    } catch {
      // A blocked or full browser session cache must not prevent access to Node facts.
    }
    try {
      local.setItem(TABS_STORAGE_KEY, JSON.stringify(options.workspaceTabs.value));
    } catch {
      // A blocked or full browser local cache must not prevent access to Node facts.
    }
  }

  function restore(): void {
    panelWidths.value = {};
    try {
      const widths: unknown = JSON.parse(localStorage.getItem(WIDTHS_STORAGE_KEY) ?? '{}');
      if (typeof widths === 'object' && widths !== null && !Array.isArray(widths)) {
        const stored = widths as Record<string, unknown>;
        for (const panel of ['sidebar', 'compact', 'content'] as const) {
          const width = panelWidth(panel, stored[panel]);
          if (width !== undefined) panelWidths.value[panel] = width;
        }
        if (Object.prototype.hasOwnProperty.call(stored, 'inspector')) {
          const legacy = panelWidth('compact', stored['inspector']);
          if (panelWidths.value.compact === undefined && legacy !== undefined)
            panelWidths.value.compact = legacy;
          localStorage.setItem(WIDTHS_STORAGE_KEY, JSON.stringify(panelWidths.value));
        }
      }
    } catch {
      // Invalid preferences fall back to responsive defaults independently of tabs.
    }
    try {
      const layout = JSON.parse(session.getItem(LAYOUT_STORAGE_KEY) ?? '{}') as unknown;
      if (typeof layout === 'object' && layout !== null) {
        const stored = layout as WorkbenchLayout;
        const collapsed = sessionStorage.getItem(SIDEBAR_STORAGE_KEY);
        options.sidebarCollapsed.value =
          collapsed === null
            ? stored.sidebarCollapsed === true ||
              (stored.sidebarCollapsed === undefined && stored.explorerCollapsed === true)
            : collapsed === 'true';
        options.restoreTree(
          Array.isArray(stored.expandedNodeIds)
            ? stored.expandedNodeIds.filter((id): id is string => typeof id === 'string')
            : [],
          stored.workspaceOrderByNode ?? {},
          Array.isArray(stored.nodeOrder)
            ? stored.nodeOrder.filter((id): id is string => typeof id === 'string')
            : []
        );
      }
    } catch {
      options.restoreTree([], {}, []);
    }
    try {
      const storedTabs = JSON.parse(local.getItem(TABS_STORAGE_KEY) ?? '[]') as unknown;
      if (!Array.isArray(storedTabs)) return;
      options.restoreTabs(restoreTabs(storedTabs.filter(isWorkbenchTab), options.maxWorkspaceTabs));
    } catch {
      options.restoreTabs([]);
    }
  }

  return {
    persist,
    restore,
    panelWidths,
    setPanelWidth,
    asideWidth,
    bindStorage: (next: { readonly local: Storage; readonly session: Storage }) => {
      local = next.local;
      session = next.session;
    }
  };
}

function isWorkbenchTab(value: unknown): value is WorkbenchTab {
  if (typeof value !== 'object' || value === null) return false;
  const tab = value as Partial<WorkspaceTab> & { conversationId?: string };
  if (
    typeof tab.id !== 'string' ||
    typeof tab.nodeId !== 'string' ||
    typeof tab.label !== 'string' ||
    typeof tab.lastActiveAt !== 'number' ||
    (tab.pinned !== undefined && typeof tab.pinned !== 'boolean')
  )
    return false;
  if ('workspaceId' in tab)
    return (
      typeof tab.workspaceId === 'string' &&
      tab.id === workspaceTabId(tab.nodeId, tab.workspaceId) &&
      !('conversationId' in tab) &&
      (tab.selectedSessionId === undefined ||
        (typeof tab.selectedSessionId === 'string' && tab.selectedSessionId.length > 0))
    );
  if (tab.id === draftTab.id) return !tab.pinned && tab.nodeId === '' && tab.conversationId === '';
  return (
    typeof tab.conversationId === 'string' &&
    !!tab.nodeId &&
    !!tab.conversationId &&
    tab.id === chatTab(tab.nodeId, tab.conversationId).id
  );
}

export type MobileUtilityPanel = 'activity' | 'automations';

export interface WorkbenchLayoutView {
  mobileViewport: boolean;
  mobileSidebarOpen: boolean;
  mobileUtilityPanel: MobileUtilityPanel | undefined;
  mobileWorkspaceSurface: MobileWorkspaceSurface;
  closeMobileSidebar: () => void;
  closeMobileWorkspaceSurface: () => void;
  openMobileWorkspaceSurface: (surface: Exclude<MobileWorkspaceSurface, 'conversation'>) => void;
  selectMobileUtilityPanel: (panel: MobileUtilityPanel | undefined) => void;
  sidebarCollapsed: boolean;
  sidebarContentVisible: boolean;
  panelWidths: { sidebar?: number; compact?: number; content?: number };
  setPanelWidth: (panel: WorkbenchPanel, value: number) => void;
}
