import { watch, inject, onBeforeUnmount, onMounted, type InjectionKey, type Ref } from 'vue';
import type { SettingsSection } from '../model/settings.js';
import { createMobileLayerHistoryService } from './mobile-layer-history-service.js';
import { useMessageBoxSignal } from './message-box-lifetime.js';
import { MarMessageBox } from './message-box-service.js';
import { translate } from './locale-preference-service.js';

type OrderGuard = {
  editing: () => boolean;
  authorize: () => Promise<boolean> | boolean;
  discard: () => void;
};
// A decision belongs to one mounted editor. Target navigation only asks permission:
// its successful view switch unmounts the editor, never a failed lookup.
export function createSettingsNavigation(open: (section: SettingsSection) => void | boolean) {
  let guard: OrderGuard | undefined;
  let revision = 0;
  function invalidate() {
    revision++;
  }
  function decide() {
    const allowed = guard?.authorize() ?? true;
    // Only an actual prompt supersedes earlier permission. A blocked repeat
    // click returns false synchronously and leaves the current prompt alone.
    if (typeof allowed !== 'boolean') invalidate();
    const token = revision;
    return { allowed, current: () => token === revision };
  }
  function request(proceed: () => void | boolean) {
    const owner = guard;
    const decision = decide();
    function commit(allowed: boolean) {
      if (!allowed || !decision.current()) return;
      invalidate();
      if (proceed() !== false) owner?.discard();
    }
    if (typeof decision.allowed === 'boolean') commit(decision.allowed);
    else void decision.allowed.then(commit);
  }
  return {
    request,
    invalidate,
    get editing() {
      return guard?.editing() ?? false;
    },
    get revision() {
      return revision;
    },
    decide,
    open: (section: SettingsSection) => request(() => open(section)),
    register(handler: OrderGuard) {
      guard = handler;
      invalidate();
      return () => {
        if (guard === handler) {
          guard = undefined;
          invalidate();
        }
      };
    }
  };
}
export const settingsNavigationKey: InjectionKey<ReturnType<typeof createSettingsNavigation>> =
  Symbol('settings-navigation');

export function useOrderLeave(
  order: { sorting: Ref<boolean>; changed: Readonly<Ref<boolean>>; cancelSorting(): void },
  saving: Ref<boolean>,
  items: Readonly<Ref<readonly unknown[]>>
) {
  const navigation = inject(settingsNavigationKey, undefined);
  const signal = useMessageBoxSignal(() => order.sorting.value);
  let asking = false;
  function authorize() {
    if (saving.value || asking) return false;
    return order.changed.value ? confirmDiscard() : true;
  }
  async function confirmDiscard() {
    asking = true;
    const owner = signal();
    try {
      await MarMessageBox.confirm(
        translate('navigation.order.discard'),
        translate('fileEditor.unsavedTitle'),
        {
          type: 'danger',
          signal: owner,
          confirmButtonText: translate('fileEditor.discardChanges')
        }
      );
    } catch {
      return false;
    } finally {
      asking = false;
    }
    return !owner.aborted && !saving.value;
  }
  const discard = () => {
    if (order.sorting.value) order.cancelSorting();
  };
  const unregister = navigation?.register({
    editing: () => order.sorting.value,
    authorize,
    discard
  });
  // A permission granted for a previous order cannot discard a later edit.
  watch([order.sorting, saving, items], () => navigation?.invalidate(), { flush: 'sync' });
  const layer = createMobileLayerHistoryService({
    isOpen: () => order.sorting.value,
    close: () => {
      if (navigation) navigation.request(() => {});
      else
        void Promise.resolve(authorize()).then((yes) => {
          if (yes) discard();
        });
    }
  });
  onMounted(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') layer.start();
  });
  onBeforeUnmount(() => {
    unregister?.();
    layer.dispose();
  });
  return navigation;
}
