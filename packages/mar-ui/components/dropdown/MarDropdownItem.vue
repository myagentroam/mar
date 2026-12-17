<script setup lang="ts">
import { useAttrs, inject, useTemplateRef, type Component } from 'vue';
import type { MarIconName } from '../../icons/icon-shapes.js';
import { resolveMarIcon } from '../../icons/mar-icons.js';
import { marUiTooltipDirectiveKey, readOverflowText } from '../tooltip/tooltip-directive.js';
import { dropdownContext, type DropdownCommand } from './dropdown-context.js';

const props = withDefaults(
  defineProps<{
    command?: DropdownCommand;
    disabled?: boolean;
    divided?: boolean;
    icon?: MarIconName | Component;
    checked?: boolean | undefined;
  }>(),
  { checked: undefined }
);
const emit = defineEmits<{ click: [event: MouseEvent] }>();
const attrs = useAttrs();
const dropdown = inject(dropdownContext);
const tooltip = inject(marUiTooltipDirectiveKey, undefined);
const vOverflowTooltip = tooltip ?? {};
const label = useTemplateRef<HTMLElement>('label');

function collectClippedText(element: HTMLElement, clipped: string[]) {
  for (const part of element.children) {
    if (!(part instanceof HTMLElement)) continue;
    const { overflowX, textOverflow } = getComputedStyle(part);
    const text =
      textOverflow === 'ellipsis' && (overflowX === 'hidden' || overflowX === 'clip')
        ? readOverflowText(part)
        : undefined;
    if (text) clipped.push(text);
    else collectClippedText(part, clipped);
  }
}

function overflowText() {
  const element = label.value;
  if (!element?.childElementCount) return readOverflowText(element);

  // Composite labels have no box; the slotted parts own their truncation.
  const clipped: string[] = [];
  collectClippedText(element, clipped);
  return clipped.join('\n') || undefined;
}

function activate(event: MouseEvent) {
  if (props.disabled) return;
  emit('click', event);
  if (!event.defaultPrevented && attrs['aria-haspopup'] !== 'menu')
    dropdown?.activate(props.command);
}
</script>

<template>
  <button
    v-overflow-tooltip="overflowText"
    type="button"
    :role="checked === undefined ? 'menuitem' : 'menuitemradio'"
    :aria-checked="checked"
    tabindex="-1"
    class="mar-ui-dropdown-item"
    :class="{ 'mar-ui-dropdown-item--divided': divided }"
    :disabled="disabled"
    :aria-disabled="disabled || undefined"
    @click="activate"
  >
    <component
      v-if="checked !== undefined"
      :is="resolveMarIcon('check')"
      class="mar-ui-dropdown-item__check"
      aria-hidden="true"
    />
    <component :is="resolveMarIcon(icon)" v-if="icon" aria-hidden="true" />
    <span
      ref="label"
      class="mar-ui-dropdown-item__label"
      :class="{ 'mar-ui-dropdown-item__label--hint': tooltip }"
      ><slot
    /></span>
    <component
      v-if="attrs['aria-haspopup'] === 'menu'"
      :is="resolveMarIcon('chevron-right')"
      class="mar-ui-dropdown-item__arrow"
      aria-hidden="true"
    />
  </button>
</template>

<style scoped>
.mar-ui-dropdown-item {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-height: var(--mar-ui-compact-control-size);
  padding: 0.25rem 0.75rem;
  border: 0;
  background: transparent;
  color: var(--mar-ui-text-secondary);
  font: inherit;
  font-size: var(--mar-ui-font-size-control);
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.mar-ui-dropdown-item__arrow {
  margin-inline-start: auto;
}
.mar-ui-dropdown-item__label {
  min-width: 0;
}
.mar-ui-dropdown-item__label:has(> *) {
  display: contents;
}
@media (hover: hover) and (pointer: fine) {
  .mar-ui-dropdown-item__label--hint:not(:has(> *)) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
.mar-ui-dropdown-item--divided {
  position: relative;
  margin-block-start: 9px;
}
.mar-ui-dropdown-item--divided::before {
  position: absolute;
  inset-block-start: -5px;
  inset-inline: 0.75rem;
  block-size: 1px;
  background: var(--mar-ui-border-subtle);
  pointer-events: none;
  content: '';
}
.mar-ui-dropdown-item[aria-checked='false'] .mar-ui-dropdown-item__check {
  visibility: hidden;
}
.mar-ui-dropdown-item:enabled:is(
    [aria-expanded='true'],
    :focus-visible:not(.mar-ui-dropdown__popup[data-pointer-driven] *)
  ):not([aria-current='true'], [aria-checked='true']) {
  background: var(--mar-ui-overlay-row-hover, var(--mar-ui-fill-row-hover));
  color: var(--mar-ui-text-primary);
}
@media (hover: hover) {
  .mar-ui-dropdown-item:enabled:hover:not([aria-current='true'], [aria-checked='true']) {
    background: var(--mar-ui-overlay-row-hover, var(--mar-ui-fill-row-hover));
    color: var(--mar-ui-text-primary);
  }
}
.mar-ui-dropdown-item:enabled:is([aria-current='true'], [aria-checked='true']) {
  background: var(--mar-ui-fill-selection);
  color: var(--mar-ui-text-primary);
}
:where(.mar-ui-dropdown__popup[data-pointer-driven]) .mar-ui-dropdown-item:focus {
  outline-style: none;
}
.mar-ui-dropdown-item:focus-visible {
  outline-offset: -2px;
}
.mar-ui-dropdown-item:disabled {
  color: var(--mar-ui-text-disabled);
  cursor: not-allowed;
}
</style>
