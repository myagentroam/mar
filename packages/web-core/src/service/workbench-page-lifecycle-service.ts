import type { WorkspaceTarget } from '../model/workbench.js';
import { onBeforeUnmount, onMounted, watch, type Ref, type WatchSource } from 'vue';

import {
  consoleKeyboardShortcutService,
  type ConsoleShortcutBinding
} from './console-keyboard-shortcut-service.js';

interface WorkbenchPageLifecycleOptions {
  readonly persistenceSources: WatchSource<unknown>[];
  readonly cacheSources: WatchSource<unknown>[];
  readonly routeSources: WatchSource<unknown>[];
  readonly newSessionRunner: WatchSource<unknown>;
  readonly newSessionModel: WatchSource<unknown>;
  readonly workspaceTarget: WatchSource<WorkspaceTarget | undefined>;
  readonly selectedSessionId: WatchSource<string | undefined>;
  readonly conversationTurns: WatchSource<unknown>;
  readonly conversationScroll: Ref<HTMLElement | undefined>;
  readonly followConversation: Readonly<Ref<boolean>>;
  readonly persistWorkbenchState: () => void;
  readonly syncWorkbenchRoute: () => void;
  readonly normalizeNewSessionOptions: () => void;
  readonly clearRunnerCommand: () => void;
  readonly clearComposerModelEffort: () => void;
  readonly closeFileReferences: () => void;
  readonly saveCurrentWorkspaceView: () => void;
  readonly scrollConversationToLatest: () => void;
  readonly stopSelectedSessionWatch: () => void;
  readonly restoreWorkbenchState: () => void;
  readonly restoreWorkbenchEventCursors: () => void;
  readonly restoreWorkspaceUploads: () => void;
  readonly startNavigation: () => void;
  readonly handleSessionWatchVisibility: () => void;
  readonly workspaceShortcuts: readonly ConsoleShortcutBinding[];
  readonly refreshAdmin: () => Promise<unknown>;
  readonly recoverAuthentication: () => void;
  readonly recordSessionActivity: () => Promise<void>;
  readonly cancelFileReferenceSearch: () => void;
  readonly disposeNavigation: () => void;
  readonly disposeWorkspaceUploads: () => void;
  readonly disposeWorkbenchNotifications: () => void;
  readonly disposeWebVersionUpdateCheck: () => void;
  readonly stopWorkspaceWatch: () => void;
  readonly closeWorkbenchLive: () => void;
  readonly disposeDirectTransport: () => void;
  readonly clearNewSessionAttachments: () => void;
  readonly releaseRunImagePreviews: () => void;
}

const LOGIN_ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'click'] as const;

export function installWorkbenchPageLifecycle(options: WorkbenchPageLifecycleOptions): void {
  let conversationResizeObserver: ResizeObserver | undefined;
  let cacheSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let unregisterShortcuts: (() => void)[] = [];

  function recordSessionActivity(event: Event): void {
    // Capture real foreground input (including terminal input), not app events or heartbeats.
    if (event.isTrusted && document.visibilityState === 'visible')
      void options.recordSessionActivity();
  }

  function scheduleWorkspaceViewSave(): void {
    if (cacheSaveTimer !== undefined) return;
    cacheSaveTimer = setTimeout(() => {
      cacheSaveTimer = undefined;
      options.saveCurrentWorkspaceView();
    }, 0);
  }

  watch(options.persistenceSources, options.persistWorkbenchState, { deep: true });
  watch(options.routeSources, options.syncWorkbenchRoute);
  watch(options.newSessionRunner, () => {
    options.normalizeNewSessionOptions();
    options.clearRunnerCommand();
    options.clearComposerModelEffort();
  });
  watch(options.newSessionModel, options.normalizeNewSessionOptions);
  watch(options.workspaceTarget, options.closeFileReferences);

  watch(options.cacheSources, scheduleWorkspaceViewSave, { flush: 'post' });
  watch(
    options.conversationTurns,
    () => {
      if (options.followConversation.value) options.scrollConversationToLatest();
    },
    { flush: 'post' }
  );
  watch(options.conversationScroll, (element) => {
    conversationResizeObserver?.disconnect();
    if (element === undefined) return;
    conversationResizeObserver = new ResizeObserver(() => {
      if (options.followConversation.value) options.scrollConversationToLatest();
    });
    conversationResizeObserver.observe(element);
  });
  watch(
    options.selectedSessionId,
    (next, previous) => {
      if (next !== previous) options.stopSelectedSessionWatch();
    },
    { flush: 'sync' }
  );

  onMounted(() => {
    options.restoreWorkbenchState();
    options.restoreWorkbenchEventCursors();
    options.restoreWorkspaceUploads();
    options.startNavigation();
    document.addEventListener('visibilitychange', options.handleSessionWatchVisibility);
    for (const event of LOGIN_ACTIVITY_EVENTS)
      document.addEventListener(event, recordSessionActivity, { capture: true, passive: true });
    window.addEventListener('online', options.recoverAuthentication);
    unregisterShortcuts = options.workspaceShortcuts.map((binding) =>
      consoleKeyboardShortcutService.register(binding)
    );
    void options.refreshAdmin();
  });

  onBeforeUnmount(() => {
    if (cacheSaveTimer !== undefined) clearTimeout(cacheSaveTimer);
    options.cancelFileReferenceSearch();
    options.disposeNavigation();
    document.removeEventListener('visibilitychange', options.handleSessionWatchVisibility);
    for (const event of LOGIN_ACTIVITY_EVENTS)
      document.removeEventListener(event, recordSessionActivity, true);
    window.removeEventListener('online', options.recoverAuthentication);
    for (const unregister of unregisterShortcuts) unregister();
    options.disposeWorkspaceUploads();
    options.disposeWorkbenchNotifications();
    options.disposeWebVersionUpdateCheck();
    conversationResizeObserver?.disconnect();
    options.stopSelectedSessionWatch();
    options.stopWorkspaceWatch();
    options.disposeDirectTransport();
    options.closeWorkbenchLive();
    options.clearNewSessionAttachments();
    options.releaseRunImagePreviews();
  });
}
