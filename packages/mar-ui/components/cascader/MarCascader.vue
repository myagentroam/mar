<script setup lang="ts" generic="Value extends string | number">
import {
  computed,
  nextTick,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
  type Component
} from 'vue';
import { MarIcon } from '../../icons/index.js';
import type { MarIconName } from '../../icons/icon-shapes.js';
import { resolveMarIcon } from '../../icons/mar-icons.js';
import { useMarUiLocale } from '../../locale/index.js';
import { useMarFormControl } from '../form/form-context.js';
import '../form/field-frame.css';
import { usePopup } from '../popup/use-popup.js';
import '../popup/surface.css';
import '../form/choice.css';

type Option = {
  readonly value: Value;
  readonly label: string;
  readonly disabled?: boolean;
  readonly children?: readonly Option[];
};

defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    modelValue?: Value | undefined;
    id?: string;
    options: readonly Option[];
    props?: { checkStrictly?: boolean; emitPath?: false };
    disabled?: boolean | undefined;
    placeholder?: string;
    filterable?: boolean;
    clearable?: boolean;
    clearIcon?: MarIconName | Component;
  }>(),
  { disabled: undefined }
);
const emit = defineEmits<{
  'update:modelValue': [value: Value | undefined];
  change: [value: Value | undefined];
}>();
const locale = useMarUiLocale();
const form = useMarFormControl({ id: () => props.id, disabled: () => props.disabled });
const anchor = useTemplateRef<HTMLElement>('anchor');
const input = useTemplateRef<HTMLInputElement>('input');
const surface = useTemplateRef<HTMLElement>('surface');
const popupId = useId();
const search = ref<string>();
const path = shallowRef<Value[]>([]);
const popup = usePopup(() => {
  search.value = undefined;
});
const { open } = popup;
const flat = computed(() => {
  function visit(
    options: readonly Option[],
    parents: readonly Option[]
  ): { option: Option; path: readonly Option[]; label: string }[] {
    return options.flatMap((option) => {
      const trail = [...parents, option];
      return [
        { option, path: trail, label: trail.map((node) => node.label).join(' / ') },
        ...visit(option.children ?? [], trail)
      ];
    });
  }
  return visit(props.options, []);
});
const selected = computed(() => flat.value.find(({ option }) => option.value === props.modelValue));
const query = computed(() => search.value?.trim().toLocaleLowerCase() ?? '');
const results = computed(() =>
  flat.value.filter(
    ({ option, label }) =>
      (props.props?.checkStrictly || !option.children?.length) &&
      label.toLocaleLowerCase().includes(query.value)
  )
);
const columns = computed(() => {
  const result = [props.options];
  let options = props.options;
  for (const key of path.value) {
    const child = options.find((option) => option.value === key)?.children;
    if (!child?.length) break;
    result.push(child);
    options = child;
  }
  return result;
});
const clearIcon = computed(() => resolveMarIcon(props.clearIcon ?? 'clear-input'));

function focus() {
  input.value?.focus();
}
function show() {
  if (open.value || form.disabled.value || !anchor.value || !surface.value) return;
  path.value = selected.value?.path.map(({ value }) => value) ?? [];
  popup.show(anchor.value, surface.value);
}
function togglePopperVisible(visible: boolean) {
  if (visible) show();
  else popup.close();
}
defineExpose({ focus, togglePopperVisible });
watch(form.disabled, (disabled) => {
  if (disabled) popup.close();
});

function select(value: Value | undefined) {
  if (value !== props.modelValue) {
    emit('update:modelValue', value);
    emit('change', value);
  }
  popup.close();
  focus();
}
async function expand(option: Option, index: number, enter = false) {
  path.value = [...path.value.slice(0, index), option.value];
  await nextTick();
  const column = surface.value?.querySelectorAll('.mar-ui-cascader__column')[index + 1];
  column?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (enter) column?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
}
function onInput(event: Event) {
  show();
  search.value = (event.currentTarget as HTMLInputElement).value;
}
async function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return;
  if (event.key === 'Escape' && open.value) {
    event.preventDefault();
    event.stopPropagation();
    popup.close();
    if (surface.value?.contains(event.target as Node)) focus();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const from = event.target as HTMLElement;
    show();
    await nextTick();
    const scope = from.closest('.mar-ui-cascader__column') ?? surface.value;
    const buttons = Array.from(
      scope?.querySelectorAll<HTMLButtonElement>('button[data-option]:not(:disabled)') ?? []
    );
    const index = buttons.indexOf(from as HTMLButtonElement);
    const target =
      event.key === 'ArrowDown'
        ? (index + 1) % buttons.length
        : index <= 0
          ? buttons.length - 1
          : index - 1;
    buttons[target]?.focus();
  } else if (event.key === 'Enter' && event.target === input.value) {
    event.preventDefault();
    const match = open.value && query.value && results.value.find(({ option }) => !option.disabled);
    if (match) select(match.option.value);
    else show();
  } else if (event.key === 'Tab' && open.value && event.target === input.value && event.shiftKey) {
    popup.close();
  }
}
function onFocusOut(event: FocusEvent) {
  const related = event.relatedTarget as Node | null;
  if (anchor.value?.contains(related) || surface.value?.contains(related)) return;
  if (related) popup.close();
  form.blur();
}
</script>

<template>
  <div
    class="mar-ui-cascader"
    :class="$attrs.class"
    :style="$attrs.style"
    @keydown="keydown"
    @focusout="onFocusOut"
  >
    <div
      ref="anchor"
      class="mar-ui-cascader__field mar-ui-field-frame"
      :data-expanded="open"
      :data-disabled="form.disabled.value"
      :data-invalid="form.ariaInvalid($attrs['aria-invalid'])"
    >
      <input
        ref="input"
        v-bind="{ ...$attrs, class: undefined, style: undefined }"
        :id="form.id.value"
        class="mar-ui-field-frame__control"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="dialog"
        :aria-controls="popupId"
        :aria-expanded="open"
        :aria-invalid="form.ariaInvalid($attrs['aria-invalid'])"
        :aria-describedby="form.describedBy($attrs['aria-describedby'])"
        :value="search ?? selected?.label ?? ''"
        :placeholder="placeholder ?? locale.select"
        :disabled="form.disabled.value"
        :readonly="!filterable"
        @input="onInput"
        @click="show"
      />
      <button
        v-if="clearable && selected && !form.disabled.value"
        type="button"
        class="mar-ui-field-action mar-ui-field-clear"
        :aria-label="locale.clear"
        @pointerdown.prevent
        @click="select(undefined)"
      >
        <component :is="clearIcon" />
      </button>
      <span
        class="mar-ui-field-action mar-ui-cascader__arrow"
        aria-hidden="true"
        @pointerdown.prevent
        @click="
          focus();
          togglePopperVisible(!open);
        "
        ><MarIcon name="chevron-down"
      /></span>
    </div>
    <div
      :id="popupId"
      ref="surface"
      class="mar-ui-popup mar-ui-cascader__popup"
      popover="manual"
      role="dialog"
      :aria-label="($attrs['aria-label'] as string) || placeholder || locale.select"
    >
      <div v-if="open" class="mar-ui-popup__content">
        <div v-if="query && results.length" class="mar-ui-cascader__column">
          <button
            v-for="entry in results"
            :key="entry.option.value"
            data-option
            type="button"
            class="mar-ui-cascader__option"
            :aria-pressed="modelValue === entry.option.value"
            :disabled="entry.option.disabled"
            @click="select(entry.option.value)"
          >
            {{ entry.label }}
          </button>
        </div>
        <p v-else-if="query || !options.length" class="mar-ui-cascader__empty">
          {{ locale.noData }}
        </p>
        <div v-else class="mar-ui-cascader__columns">
          <div v-for="(column, index) in columns" :key="index" class="mar-ui-cascader__column">
            <div
              v-for="option in column"
              :key="option.value"
              class="mar-ui-cascader__row"
              :data-current="path[index] === option.value"
            >
              <button
                v-if="props.props?.checkStrictly && option.children?.length"
                type="button"
                class="mar-ui-cascader__choose mar-ui-choice"
                :disabled="option.disabled"
                :aria-label="option.label"
                :aria-pressed="modelValue === option.value"
                @click="select(option.value)"
              />
              <button
                data-option
                type="button"
                class="mar-ui-cascader__option"
                :aria-pressed="option.children?.length ? undefined : modelValue === option.value"
                :aria-expanded="option.children?.length ? path[index] === option.value : undefined"
                :disabled="option.disabled"
                @keydown.right="option.children?.length && expand(option, index, true)"
                @click="option.children?.length ? expand(option, index) : select(option.value)"
              >
                {{ option.label }}<MarIcon v-if="option.children?.length" name="chevron-right" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mar-ui-cascader {
  display: inline-block;
  inline-size: 100%;
  min-inline-size: 0;
  max-inline-size: 100%;
}
.mar-ui-field-clear + .mar-ui-cascader__arrow {
  display: none;
}
@media (hover: hover) and (pointer: fine) and (not (any-pointer: coarse)) {
  .mar-ui-cascader__field:not(:hover, :focus-within) .mar-ui-field-clear + .mar-ui-cascader__arrow {
    display: inline-grid;
  }
}
.mar-ui-cascader__field > .mar-ui-field-action {
  grid-area: 1 / 2;
}
.mar-ui-cascader__field {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--mar-ui-field-action-size);
  align-items: center;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
}
input {
  inline-size: 100%;
  box-sizing: border-box;
  min-inline-size: 0;
  padding-block: 0;
  padding-inline: 0.5rem 0.125rem;
  border: 0;
  background: transparent;
  color: var(--mar-ui-text-primary);
  font: inherit;
  font-size: var(--mar-ui-field-value-size);
  text-overflow: ellipsis;
}
input::placeholder {
  color: var(--mar-ui-text-secondary);
  font-weight: 400;
}
input:disabled {
  color: var(--mar-ui-text-disabled);
  cursor: not-allowed;
}
.mar-ui-cascader__columns {
  display: flex;
  overflow: auto;
}
.mar-ui-cascader__column,
.mar-ui-cascader__empty {
  min-inline-size: calc(clamp(8rem, 35vw, 10rem) + 2 * var(--mar-ui-menu-inset));
}
.mar-ui-cascader__column {
  display: grid;
  align-content: start;
  max-block-size: 14rem;
  overflow: auto;
  font-size: var(--mar-ui-font-size-control);
}
.mar-ui-cascader__column + .mar-ui-cascader__column {
  border-inline-start: 1px solid var(--mar-ui-border-subtle);
}
.mar-ui-cascader__row {
  display: flex;
  align-items: stretch;
}
/* Keep leaf and parent labels aligned without indenting leaf-only columns. */
.mar-ui-cascader__column:has(.mar-ui-cascader__choose) {
  --choice-column: var(--mar-ui-menu-row-height);
}
/* Nested choices need room for both the touch target and the trailing arrow. */
.mar-ui-cascader__column + .mar-ui-cascader__column:has(.mar-ui-cascader__choose) {
  min-inline-size: calc(clamp(9rem, 35vw, 10rem) + 2 * var(--mar-ui-menu-inset));
}
.mar-ui-cascader__choose + .mar-ui-cascader__option {
  padding-inline-start: 0;
}
.mar-ui-cascader__row > .mar-ui-cascader__option:only-child {
  padding-inline-start: var(--choice-column, var(--mar-ui-menu-row-padding));
}
.mar-ui-cascader__option {
  min-block-size: var(--mar-ui-menu-row-height);
  display: flex;
  flex: 1;
  gap: var(--mar-ui-menu-row-gap);
  align-items: center;
  justify-content: space-between;
  padding: 0.25rem var(--mar-ui-menu-row-padding);
  overflow-wrap: anywhere;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.mar-ui-cascader__option :deep(.mar-icon) {
  font-size: var(--mar-ui-menu-chevron-size);
}
@media (hover: hover) {
  .mar-ui-cascader__column > .mar-ui-cascader__option:where(:enabled:hover),
  .mar-ui-cascader__row:where(:has(.mar-ui-cascader__option:enabled):hover) {
    background: var(--mar-ui-overlay-row-hover, var(--mar-ui-fill-row-hover));
  }
}
.mar-ui-cascader__column > .mar-ui-cascader__option[aria-pressed='true'],
.mar-ui-cascader__row:is([data-current='true'], :has(> [aria-pressed='true'])) {
  background: var(--mar-ui-fill-selection);
}
.mar-ui-cascader__option:focus-visible,
.mar-ui-cascader__choose:focus-visible {
  outline-offset: -2px;
}
.mar-ui-cascader__option:disabled,
.mar-ui-cascader__choose:disabled {
  color: var(--mar-ui-text-disabled);
  cursor: not-allowed;
}
.mar-ui-cascader__choose {
  display: grid;
  place-items: center;
  flex: 0 0 var(--choice-column);
  padding: 0;
  border: 0;
  border-radius: var(--mar-ui-menu-row-radius);
  background: transparent;
}
.mar-ui-cascader__choose:enabled {
  cursor: pointer;
}
.mar-ui-cascader__choose::before {
  content: '';
  box-sizing: border-box;
  inline-size: var(--mar-ui-choice-size);
  block-size: var(--mar-ui-choice-size);
  padding: 3px;
  border: 1px solid var(--mar-ui-choice-edge);
  border-radius: 50%;
  background-clip: content-box;
}
.mar-ui-cascader__choose[aria-pressed='true']::before {
  border-color: var(--mar-ui-control-primary-bg);
  background-color: var(--mar-ui-control-primary-bg);
}
.mar-ui-cascader__choose:disabled::before {
  border-color: var(--mar-ui-border-subtle);
}
.mar-ui-cascader__choose:disabled[aria-pressed='true']::before {
  background-color: var(--mar-ui-text-disabled);
}
.mar-ui-cascader__empty {
  display: grid;
  place-items: center;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
  padding: 4px var(--mar-ui-compact-option-padding-inline);
  margin-block: var(--mar-ui-menu-inset);
  color: var(--mar-ui-text-secondary);
  font-size: var(--mar-ui-font-size-control);
  line-height: 1.45;
  text-align: center;
}
@media (forced-colors: active) {
  .mar-ui-cascader__option[aria-pressed='true'] {
    text-decoration: underline;
  }
  .mar-ui-cascader__choose[aria-pressed='true']::before {
    border: 4px double ButtonText;
    padding: 0;
  }
  .mar-ui-cascader__option[aria-expanded='true'] :deep(.mar-icon) {
    transform: rotate(90deg);
  }
}
</style>
