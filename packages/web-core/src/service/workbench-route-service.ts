import type { Ref } from 'vue';
import { captureMobileLayerRoute } from './mobile-layer-history-service.js';
import type { WorkbenchView } from '../util/workbench-route.js';
import { parseWorkbenchRoute } from '../util/workbench-route.js';
import {
  createWorkbenchSelectionPersistenceService,
  type WorkbenchSelectionPersistenceOptions
} from './workbench-selection-persistence-service.js';

const MODE_KEY = 'mar.workbench.mode.v1';

interface WorkbenchRouteServiceOptions extends Omit<
  WorkbenchSelectionPersistenceOptions,
  'isWorkbenchActive'
> {
  readonly selectedConversationNodeId?: Ref<string | undefined>;
  readonly selectedConversationId?: Ref<string | undefined>;
  readonly view: Ref<WorkbenchView>;
  readonly managementSection: Readonly<Ref<string>>;
  readonly settingsSection?: Readonly<Ref<string>>;
}

export function createWorkbenchRouteService(options: WorkbenchRouteServiceOptions) {
  const {
    restore,
    restoreSession,
    persist,
    bindStorage: bindSelectionStorage
  } = createWorkbenchSelectionPersistenceService({
    ...options,
    isWorkbenchActive: () => options.view.value === 'nodes'
  });
  const initialRoute = parseWorkbenchRoute(window.location);
  const conversationRoute = initialRoute.conversation;
  let storage = options.storage;
  let previousView = options.view.value;
  // Work resumes this browser tab's mode, not a preference changed by another tab.
  let workMode: 'nodes' | 'conversations' = 'nodes';

  function rememberMode(view: WorkbenchView): void {
    if (view !== 'nodes' && view !== 'conversations') return;
    workMode = view;
    try {
      storage?.setItem(MODE_KEY, view);
    } catch {
      // Navigation remains available when browser storage is blocked.
    }
  }

  function bindStorage(next: Storage): void {
    bindSelectionStorage(next);
    storage = next;
    if (initialRoute.view === 'nodes' || initialRoute.view === 'conversations') {
      rememberMode(options.view.value);
    } else {
      workMode = options.view.value === 'conversations' ? 'conversations' : 'nodes';
      try {
        const saved = next.getItem(MODE_KEY);
        if (saved === 'nodes' || saved === 'conversations') {
          workMode = saved;
          if (initialRoute.view === undefined) options.view.value = saved;
        }
      } catch {
        // Keep the default view when preferences are unavailable.
      }
    }
    previousView = options.view.value;
  }

  function sync(): void {
    // Background selection changes must not overwrite a newer choice in another tab.
    if (options.view.value !== previousView) {
      previousView = options.view.value;
      rememberMode(previousView);
    }
    persist();
    const url = new URL(window.location.href);
    // An explicit security callback is not a sticky personal-settings preference.
    if (options.view.value !== 'settings' || options.settingsSection?.value !== 'account')
      url.searchParams.delete('settings');
    if (options.view.value === 'nodes') {
      url.searchParams.delete('view');
      url.searchParams.delete('management');
      url.searchParams.delete('skill');
      url.searchParams.delete('node');
      url.searchParams.delete('conversation');
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`
      );
      captureMobileLayerRoute();
      return;
    }
    url.searchParams.set('view', options.view.value);
    if (options.view.value === 'management')
      url.searchParams.set('management', options.managementSection.value);
    else url.searchParams.delete('management');
    url.searchParams.delete('skill');
    if (options.view.value === 'conversations') {
      const nodeId = options.selectedConversationNodeId?.value;
      const conversationId = options.selectedConversationId?.value;
      if (nodeId !== undefined && conversationId !== undefined) {
        url.searchParams.set('node', nodeId);
        url.searchParams.set('conversation', conversationId);
      } else {
        url.searchParams.delete('node');
        url.searchParams.delete('conversation');
      }
    } else {
      url.searchParams.delete('node');
      url.searchParams.delete('conversation');
    }
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
    captureMobileLayerRoute();
  }

  return {
    restore,
    restoreSession,
    sync,
    conversationRoute,
    bindStorage,
    workMode: () => workMode
  };
}
