import { provide, shallowRef, type InjectionKey, type ShallowRef } from 'vue';

// The workbench owns the mount point; each settings page owns its actions and their lifetime.
export const settingsHeaderActions: InjectionKey<ShallowRef<HTMLElement | null>> =
  Symbol('settingsHeaderActions');

export function provideSettingsHeaderActions(): void {
  provide(settingsHeaderActions, shallowRef<HTMLElement | null>(null));
}
