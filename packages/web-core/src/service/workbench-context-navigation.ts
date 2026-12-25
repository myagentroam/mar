import { computed, shallowRef, watch } from 'vue';
import type { WorkbenchView } from '../util/workbench-route.js';
import type { SettingsSection } from '../model/settings.js';
import type { WorkbenchNavigationService } from './workbench-navigation-service.js';

type WorkMode = 'nodes' | 'conversations';
type Source<M extends string> =
  | { view: 'settings'; section: SettingsSection }
  | { view: 'management'; section: M }
  | { view: WorkMode; browser?: { scope: string; id: string | undefined } };

// Only explicit detours own return points. Live Work/Chat selections (including
// drafts and any fallback after deletion) stay with their existing owners.
export function createWorkbenchContextNavigation<M extends string>(options: {
  navigation: WorkbenchNavigationService<WorkbenchView, SettingsSection, M>;
  select: (view: WorkbenchView) => void;
  canManage: (id: M) => boolean;
  canConfigure: (id: SettingsSection) => boolean;
  browserScope: (mode: WorkMode) => string;
  revealBrowser: (mode: WorkMode) => void;
}) {
  const nav = options.navigation;
  const stack = shallowRef<Source<M>[]>([]);
  const resume = shallowRef<{ id: string | undefined; scope: string; view: WorkMode }>();
  // A delayed browser mount must never consume another tab's resume request.
  watch(
    () => resume.value && options.browserScope(resume.value.view),
    (scope) => {
      if (resume.value && resume.value.scope !== scope) resume.value = undefined;
    },
    { flush: 'sync' }
  );
  function clear() {
    stack.value = [];
    resume.value = undefined;
  }
  // Non-context navigation (including notification targets) supersedes the chain.
  watch(nav.view, clear, { flush: 'sync' });
  function enter(open: () => void, browser?: { id: string | undefined }) {
    const view = nav.view.value;
    const source: Source<M> | undefined =
      view === 'management'
        ? { view, section: nav.managementSection.value }
        : view === 'settings'
          ? { view, section: nav.settingsSection.value }
          : view === 'automations'
            ? undefined
            : {
                view,
                ...(browser && { browser: { ...browser, scope: options.browserScope(view) } })
              };
    const previous = stack.value;
    open();
    if (source) stack.value = [...previous, source];
  }
  function openSettings(section: SettingsSection, id?: string) {
    if (
      !options.canConfigure(section) ||
      (nav.view.value === 'settings' && nav.settingsSection.value === section)
    )
      return false;
    enter(
      () => {
        if (nav.view.value !== 'settings') options.select('settings');
        nav.selectSettings(section);
      },
      section === 'browser' ? { id } : undefined
    );
  }
  function available(source: Source<M>) {
    if (source.view === 'management') return options.canManage(source.section);
    if (source.view === 'settings') return options.canConfigure(source.section);
    return true;
  }
  function current(source: Source<M>) {
    return (
      source.view === nav.view.value &&
      (source.view === 'settings'
        ? source.section === nav.settingsSection.value
        : source.view === 'management'
          ? source.section === nav.managementSection.value
          : true)
    );
  }
  watch(
    () => stack.value.filter((source) => available(source) && !current(source)),
    (valid) => {
      // Reaching an origin through its menu completes that detour too. Do not
      // resurrect its arrow on the next sibling selection.
      if (valid.length !== stack.value.length) stack.value = valid;
    },
    { flush: 'sync' }
  );
  const canReturn = computed(() => stack.value.length > 0);
  function restoreBrowser(source: Source<M> | undefined, mode: WorkbenchView) {
    if (
      !source ||
      source.view !== mode ||
      !('browser' in source) ||
      !source.browser ||
      source.browser.scope !== options.browserScope(source.view)
    )
      return;
    resume.value = { ...source.browser, view: source.view };
    options.revealBrowser(source.view);
  }
  function back() {
    if (!canReturn.value) return false;
    const path = stack.value.slice();
    while (path.length) {
      const source = path.pop()!;
      if (!available(source) || current(source)) continue;
      if (source.view !== nav.view.value) options.select(source.view);
      if (source.view === 'management') nav.selectManagement(source.section);
      else if (source.view === 'settings') nav.selectSettings(source.section);
      else restoreBrowser(source, source.view);
      break;
    }
    stack.value = path;
    return true;
  }
  function primary(view: WorkbenchView) {
    if (view === nav.view.value) {
      options.select(view);
      return;
    }
    const source = stack.value[0];
    clear();
    options.select(view);
    // A normal Work activation may still reattach the live browser.
    restoreBrowser(source, view);
  }
  return {
    canReturn,
    back,
    clear,
    enter,
    openSettings,
    primary,
    resume,
    consumed: () => {
      resume.value = undefined;
    }
  };
}
