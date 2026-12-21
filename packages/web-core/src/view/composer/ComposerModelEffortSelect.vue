<script setup lang="ts">
import { computed, useTemplateRef } from 'vue';
import { MarScrollbar } from '@myagentroam/mar-ui/scrollbar';
import { MarOption, MarOptionGroup, MarSelect } from '@myagentroam/mar-ui/select';
import { translate } from '../../service/locale-preference-service.js';
import { composerModelKeys, shortcutTooltip } from '../../service/console-shortcut-keys.js';
const props = defineProps<{
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly group?: string;
  }[];
  readonly efforts: readonly string[];
  readonly selectedModel: string;
  readonly selectedEffort: string;
  readonly modelEffortLabel: string;
  readonly modelEffortSelection?: string | undefined;
  readonly modelShortcut?: boolean | undefined;
  readonly configurationDisabled: boolean;
  readonly loading?: boolean | undefined;
  readonly effortLabel: (effort: string) => string;
}>();
const emit = defineEmits<{ updateModelEffort: [value: string] }>();
const hasModelAndEffort = computed(() => props.models.length > 0 && props.efforts.length > 0);
const modelMenuValues = computed(() => [
  ...props.models.map((model) => `model:${model.id}`),
  ...props.efforts.map((effort) => `effort:${effort}`)
]);
const modelSelect = useTemplateRef('modelSelect');

function openModelMenu(): boolean {
  if (props.configurationDisabled || !modelSelect.value) return false;
  modelSelect.value.focus();
  modelSelect.value.toggleMenu();
  return true;
}

function onModelMenuKeydown(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  const select = modelSelect.value;
  if (!select?.expanded) return;
  // Use stable option values; a profile refresh can reorder the rendered options.
  const hovered = modelMenuValues.value.findIndex((value) => value === select.activeValue);
  const modelIndex = Math.max(
    0,
    props.models.findIndex((model) => model.id === props.selectedModel)
  );
  const effortIndex =
    props.models.length + Math.max(0, props.efforts.indexOf(props.selectedEffort));
  const inModels = props.models.length > 0 && (hovered < 0 || hovered < props.models.length);
  const start = inModels ? 0 : props.models.length;
  const count = inModels ? props.models.length : props.efforts.length;
  if (count === 0) return;
  const current = hovered < 0 ? (inModels ? modelIndex : effortIndex) : hovered;
  let target: number;
  switch (event.key) {
    case 'Tab':
    case 'ArrowLeft':
    case 'ArrowRight':
      if (!hasModelAndEffort.value) return;
      target =
        event.key === 'ArrowLeft'
          ? modelIndex
          : event.key === 'ArrowRight'
            ? effortIndex
            : inModels
              ? effortIndex
              : modelIndex;
      break;
    case 'ArrowUp':
    case 'ArrowDown':
      target = start + ((current - start + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
      break;
    case 'Home':
      target = start;
      break;
    case 'End':
      target = start + count - 1;
      break;
    case 'PageUp':
      target = Math.max(start, current - 10);
      break;
    case 'PageDown':
      target = Math.min(start + count - 1, current + 10);
      break;
    default:
      return;
  }
  const value = modelMenuValues.value[target];
  if (value === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  select.setActiveValue(value);
}

defineExpose({ openModelMenu });
</script>
<template>
  <div class="composer-select-slot" :data-label="modelEffortLabel">
    <MarSelect
      ref="modelSelect"
      :model-value="modelEffortSelection"
      :disabled="configurationDisabled"
      :loading="loading"
      :placeholder="modelEffortLabel"
      :aria-description="modelEffortLabel"
      :aria-label="translate('generated.composerToolbar.modelAndReasoningEffort')"
      :tooltip="
        modelShortcut && !configurationDisabled
          ? shortcutTooltip(
              modelEffortLabel || translate('generated.composerToolbar.modelAndReasoningEffort'),
              composerModelKeys
            )
          : undefined
      "
      class="composer-model-effort-select mar-composer-dropdown-trigger"
      :popper-class="
        hasModelAndEffort
          ? 'composer-mini-popper composer-model-effort-popper'
          : 'composer-mini-popper composer-model-effort-popper composer-model-menu-single-column'
      "
      @change="emit('updateModelEffort', String($event))"
      @keydown.capture="onModelMenuKeydown"
    >
      <div class="composer-model-menu-columns">
        <MarOptionGroup v-if="models.length" :label="translate('common.model')">
          <MarScrollbar always max-height="var(--composer-model-list-height)">
            <template v-for="(model, index) in models" :key="model.id">
              <div
                v-if="model.group && model.group !== models[index - 1]?.group"
                class="model-section"
              >
                {{ model.group }}
              </div>
              <MarOption
                :class="{ 'composer-model-effort-option-selected': model.id === selectedModel }"
                :label="model.label"
                :value="`model:${model.id}`"
                ><span>{{ model.label }}</span></MarOption
              >
            </template>
          </MarScrollbar>
        </MarOptionGroup>
        <MarOptionGroup v-if="efforts.length" :label="translate('common.reasoning')">
          <MarScrollbar always max-height="var(--composer-model-list-height)">
            <MarOption
              v-for="effort in efforts"
              :key="effort"
              :class="{ 'composer-model-effort-option-selected': effort === selectedEffort }"
              :label="props.effortLabel(effort)"
              :value="`effort:${effort}`"
            />
          </MarScrollbar>
        </MarOptionGroup>
      </div>
    </MarSelect>
  </div>
</template>
<style scoped>
.model-section {
  padding: 6px var(--mar-ui-menu-row-padding);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}

.composer-model-effort-select {
  grid-area: 1/1;
  width: 100%;
  max-width: 100%;
}
:global(
  .composer-model-effort-popper
    .mar-ui-option.composer-model-effort-option-selected:not([aria-disabled='true'])
) {
  background-color: var(--mar-fill-selection);
}

:global(.composer-model-effort-popper) {
  --composer-model-list-height: max(
    0px,
    calc(var(--mar-ui-popup-max-height, 100dvh) - 2rem - 2px - var(--mar-ui-menu-inset))
  );
  --mar-ui-popup-content-overflow: clip;
  --mar-ui-popup-padding: 0;
  --mar-ui-popup-width-cap: 500px;
}
@media (forced-colors: active) {
  .composer-model-menu-columns
    :deep(.composer-model-effort-option-selected .mar-ui-option__content) {
    text-decoration: underline;
  }
}

.composer-model-menu-columns {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 6.75rem;
}

.composer-model-menu-columns :deep(.mar-ui-option-group) {
  min-width: 0;
  min-height: 0;
  padding-block-end: var(--mar-ui-menu-inset);
}

/* Inset each list independently, leaving the divider and scrollbar at the column edge. */
.composer-model-menu-columns :deep(.mar-ui-scrollbar) {
  padding-inline: var(--mar-ui-menu-inset);
}

.composer-model-menu-columns :deep(.mar-ui-option-group__label) {
  box-sizing: border-box;
  display: block;
  height: 2rem;
  padding: 0 calc(var(--mar-ui-menu-inset) + var(--mar-ui-menu-row-padding));
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 2rem;
}

.composer-model-menu-columns :deep(.mar-ui-option-group + .mar-ui-option-group) {
  border-left: 1px solid var(--mar-border-default);
}

:global(.composer-model-menu-single-column .composer-model-menu-columns) {
  grid-template-columns: minmax(0, 1fr);
}
</style>
