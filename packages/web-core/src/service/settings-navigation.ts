import { inject, onBeforeUnmount, onMounted, type InjectionKey, type Ref } from 'vue';
import type { SettingsSection } from '../model/settings.js';
import { createMobileLayerHistoryService } from './mobile-layer-history-service.js';
import { useMessageBoxSignal } from './message-box-lifetime.js';
import { MarMessageBox } from './message-box-service.js';
import { translate } from './locale-preference-service.js';

type Leave = (proceed: () => void) => void;
// Only a mounted order editor can delay an explicit workbench navigation.
export function createSettingsNavigation(open: (section: SettingsSection) => void) {
  let leave: Leave | undefined;
  function request(proceed: () => void) {
    if (leave) leave(proceed);
    else proceed();
  }
  return {
    request,
    open: (section: SettingsSection) => request(() => open(section)),
    register(handler: Leave) {
      leave = handler;
      return () => {
        if (leave === handler) leave = undefined;
      };
    }
  };
}
export const settingsNavigationKey: InjectionKey<ReturnType<typeof createSettingsNavigation>> =
  Symbol('settings-navigation');

export function useOrderLeave(
  order: { sorting: Ref<boolean>; changed: Readonly<Ref<boolean>>; cancelSorting(): void },
  saving: Ref<boolean>
) {
  const navigation = inject(settingsNavigationKey, undefined);
  const signal = useMessageBoxSignal(() => order.sorting.value);
  let asking = false;
  async function leave(proceed: () => void) {
    if (saving.value || asking) return;
    if (order.changed.value) {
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
        return;
      } finally {
        asking = false;
      }
      if (owner.aborted || saving.value) return;
    }
    if (order.sorting.value) order.cancelSorting();
    proceed();
  }
  const unregister = navigation?.register(leave);
  const layer = createMobileLayerHistoryService({
    isOpen: () => order.sorting.value,
    close: () => leave(() => {})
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
