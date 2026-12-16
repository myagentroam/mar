import type { InjectionKey, Ref, ShallowRef, StyleValue } from 'vue';

export type DropdownCommand = string | number | object;
export interface DropdownPoint {
  readonly clientX: number;
  readonly clientY: number;
}
export interface MarDropdownInstance {
  handleOpen(): void;
  handleOpenAt(anchor: DropdownPoint | HTMLElement, origin?: HTMLElement): Promise<void>;
  handleClose(): void;
}

export const dropdownContext: InjectionKey<{
  menuId: string;
  open: Readonly<Ref<boolean>>;
  triggerId: Readonly<Ref<string | undefined>>;
  surface: ShallowRef<HTMLElement | null>;
  popupClass: Readonly<Ref<string | undefined>>;
  popupStyle: Readonly<Ref<StyleValue | undefined>>;
  activate(command?: DropdownCommand): void;
}> = Symbol('mar-ui-command');
