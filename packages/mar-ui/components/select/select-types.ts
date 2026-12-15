import type { Component } from 'vue';
import type { MarIconName } from '../../icons/icon-shapes.js';
import type { OptionValue } from './option-context.js';

export interface MarSelectProps<
  Value extends OptionValue,
  Multiple extends boolean = false,
  Clearable extends boolean = false
> {
  id?: string;
  ariaLabel?: string;
  ariaLabelledby?: string;
  tooltip?: string | undefined;
  modelValue?: Value | readonly Value[] | null | undefined;
  disabled?: boolean | undefined;
  validateEvent?: boolean;
  placeholder?: string;
  prefixIcon?: MarIconName | Component;
  suffixIcon?: MarIconName | Component;
  clearIcon?: MarIconName | Component;
  clearable?: boolean & Clearable;
  filterable?: boolean;
  /** The caller supplies the filtered options and owns requests and pagination. */
  remote?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  retryLabel?: string | undefined;
  multiple?: boolean & Multiple;
  multipleLimit?: number;
  allowCreate?: boolean;
  defaultFirstOption?: boolean;
  collapseTags?: boolean;
  collapseTagsTooltip?: boolean;
  options?: readonly { readonly value: Value; readonly label: string | number }[];
  loading?: boolean;
  popperClass?: string;
}

export type MarSelection<
  Value extends OptionValue,
  Multiple extends boolean,
  Clearable extends boolean
> = Multiple extends true ? Value[] : Value | (Clearable extends true ? undefined : never);
