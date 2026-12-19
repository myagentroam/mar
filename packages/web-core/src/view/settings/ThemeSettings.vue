<script setup lang="ts">
import './settings-layout.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { PWA_APPLICATION_SERVICE_KEY } from '../../service/pwa-application-service.js';

import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, inject, onBeforeUnmount, onMounted, reactive, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  type BuiltinTheme,
  type CustomTheme,
  type ThemePreference
} from '../../model/custom-theme.js';
import { themePreferenceService } from '../../service/theme-preference-service.js';
import { analyzeCustomTheme, createThemeSource } from '../../util/custom-theme.js';
import ThemePreview from './ThemePreview.vue';
import ThemeTokenHelp from './ThemeTokenHelp.vue';

const { t } = useI18n();
const service = themePreferenceService();
interface ThemeRow {
  id: ThemePreference;
  name: string;
  source?: string;
  builtin: boolean;
}
const themes = computed<ThemeRow[]>(() => [
  { id: 'dark', name: t('settings.dark'), builtin: true },
  { id: 'daylight', name: t('settings.light'), builtin: true },
  ...service.customThemes.value.map((item) => ({
    ...item,
    name: analyzeCustomTheme(item.source).name ?? t('customThemes.untitled'),
    builtin: false
  }))
]);
const form = ref<FormInstance>();
const editorId = useId();
const fileInput = ref<HTMLInputElement>();
const selectedId = ref<CustomTheme['id']>();
const selectedBuiltin = ref<BuiltinTheme | undefined>('dark');
const isBuiltin = computed(() => selectedBuiltin.value !== undefined);
const paletteReady = ref(false);
const expandedPreview = ref(false);
const draft = reactive({
  source: createThemeSource(t('settings.dark'))
});
const baseline = ref(draft.source);
const dirty = computed(() => !isBuiltin.value && draft.source !== baseline.value);
const unsaved = computed(() => !isBuiltin.value && (!selectedId.value || dirty.value));
const pwaApplication = inject(PWA_APPLICATION_SERVICE_KEY, undefined);
const analysis = computed(() => analyzeCustomTheme(draft.source));
const previewColors = computed(() =>
  paletteReady.value ? service.resolveColors(draft.source) : analysis.value.colors
);
const swatchTokens = [
  '--mar-bg-page',
  '--mar-bg-panel',
  '--mar-text-primary',
  '--mar-control-primary-bg',
  '--mar-color-accent'
];
const themeOptions = computed<Array<ThemeRow & { colors: Record<string, string> }>>(() =>
  themes.value.map((item) => ({
    ...item,
    colors: paletteReady.value ? service.resolveColors(rowSource(item)) : {}
  }))
);
const rules = computed<FormRules>(() => ({
  source: [
    {
      validator: (_rule, value, callback) =>
        callback(
          analyzeCustomTheme(value).validJson ? undefined : new Error(t('customThemes.invalidJson'))
        ),
      trigger: ['blur', 'change']
    }
  ]
}));

const lifetime = new AbortController();
async function confirmDiscard(): Promise<boolean> {
  if (!unsaved.value) return true;
  try {
    await MarMessageBox.confirm(t('customThemes.discard'), t('customThemes.discardTitle'), {
      type: 'danger',
      signal: lifetime.signal,
      confirmButtonText: t('customThemes.discardAction'),
      cancelButtonText: t('customThemes.cancel')
    });
    return true;
  } catch {
    return false;
  }
}
async function load(source: string, id?: CustomTheme['id'], builtin?: BuiltinTheme): Promise<void> {
  if (!(await confirmDiscard())) return;
  selectedId.value = id;
  selectedBuiltin.value = builtin;
  draft.source = source;
  baseline.value = source;
  form.value?.clearValidate();
}
function rowSource(item: ThemeRow): string {
  return item.source ?? service.builtinSource(item.id as BuiltinTheme, item.name);
}
async function selectTheme(item: ThemeRow): Promise<void> {
  try {
    await load(
      rowSource(item),
      item.builtin ? undefined : (item.id as CustomTheme['id']),
      item.builtin ? (item.id as BuiltinTheme) : undefined
    );
  } catch {
    showMessage(t('customThemes.paletteFailed'), 'error');
  }
}
async function reset(): Promise<void> {
  if (!dirty.value) return;
  try {
    await MarMessageBox.confirm(t('customThemes.resetConfirm'), t('customThemes.resetTitle'), {
      type: 'danger',
      signal: lifetime.signal,
      confirmButtonText: t('customThemes.reset'),
      cancelButtonText: t('customThemes.cancel')
    });
  } catch {
    return;
  }
  draft.source = baseline.value;
  form.value?.clearValidate();
}
function applyTheme(item: ThemeRow): void {
  try {
    service.setTheme(item.id);
  } catch {
    showMessage(t('customThemes.storageFailed'), 'error');
  }
}
function themeAction(item: ThemeRow, command: string): void {
  if (command === 'duplicate') duplicate(item);
  else if (command === 'remove' && !item.builtin)
    void remove(item.id as CustomTheme['id'], item.name);
}
async function save(): Promise<void> {
  if (isBuiltin.value) return;
  if (!(await form.value?.validate().catch(() => false))) return;
  try {
    const item = service.saveCustomTheme(draft.source, selectedId.value);
    selectedId.value = item.id;
    baseline.value = draft.source;
    showMessage(t('customThemes.saved'), 'success');
  } catch {
    showMessage(t('customThemes.storageFailed'), 'error');
  }
}
async function remove(id: CustomTheme['id'], name: string): Promise<void> {
  try {
    await MarMessageBox.confirm(
      t('customThemes.deleteConfirm', { name }),
      t('customThemes.deleteTitle'),
      {
        type: 'danger',
        signal: lifetime.signal,
        confirmButtonText: t('customThemes.remove'),
        cancelButtonText: t('customThemes.cancel')
      }
    );
  } catch {
    return;
  }
  try {
    service.deleteCustomTheme(id);
    if (selectedId.value === id) {
      selectedId.value = undefined;
      baseline.value = draft.source;
    }
    showMessage(t('customThemes.deleted'), 'success');
  } catch {
    showMessage(t('customThemes.storageFailed'), 'error');
  }
}
function duplicate(item: ThemeRow): void {
  try {
    void load(
      service.duplicateSource(rowSource(item), t('customThemes.copyName', { name: item.name }))
    );
  } catch {
    showMessage(t('customThemes.paletteFailed'), 'error');
  }
}
async function importFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    await load(await file.text());
  } catch {
    showMessage(t('customThemes.importFailed'), 'error');
  }
}
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(draft.source);
    showMessage(t('customThemes.copied'), 'info');
  } catch {
    showMessage(t('customThemes.copyFailed'), 'error');
  }
}
async function exportFile(): Promise<void> {
  if (!(await form.value?.validate().catch(() => false))) return;
  const url = URL.createObjectURL(new Blob([draft.source], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${(analysis.value.name ?? 'theme').replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(0, 80)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function format(): void {
  if (isBuiltin.value) return;
  if (analysis.value.validJson) draft.source = JSON.stringify(JSON.parse(draft.source), null, 2);
  else void form.value?.validate().catch(() => false);
}
function beforeUnload(event: BeforeUnloadEvent): void {
  if (pwaApplication?.isReloadingForUpdate()) return;
  if (unsaved.value) {
    event.preventDefault();
    event.returnValue = '';
  }
}
onMounted(() => {
  paletteReady.value = true;
  void selectTheme(themes.value[0]!);
  window.addEventListener('beforeunload', beforeUnload);
});
onBeforeUnmount(() => {
  lifetime.abort();
  window.removeEventListener('beforeunload', beforeUnload);
});
</script>

<template>
  <section class="theme-settings mar-settings-page mar-settings-wide">
    <header>
      <div class="mar-settings-heading">
        <h2 class="mar-settings-page-title">{{ t('customThemes.title') }}</h2>

        <MarButton icon="upload" @click="fileInput?.click()">{{
          t('customThemes.import')
        }}</MarButton>
        <input
          ref="fileInput"
          class="file-input"
          type="file"
          accept=".json,application/json"
          :aria-label="t('customThemes.import')"
          @change="importFile"
        />
      </div>
      <p class="mar-settings-page-summary">{{ t('customThemes.summary') }}</p>
    </header>
    <ul class="theme-options" :aria-label="t('customThemes.title')">
      <li
        v-for="item in themeOptions"
        :key="item.id"
        class="theme-option"
        :class="{
          selected: item.id === (selectedBuiltin ?? selectedId),
          active: item.id === service.theme.value
        }"
      >
        <button
          type="button"
          class="theme-choice"
          :aria-label="t('customThemes.inspect', { name: item.name })"
          :aria-pressed="item.id === (selectedBuiltin ?? selectedId)"
          @click="selectTheme(item)"
        >
          <span class="theme-swatches" aria-hidden="true">
            <span
              v-for="token in swatchTokens"
              :key="token"
              :style="{ backgroundColor: item.colors[token] }"
            ></span>
          </span>
          <span class="theme-name">{{ item.name }}</span>
          <span v-if="item.builtin" class="theme-meta">{{ t('customThemes.builtin') }}</span>
        </button>
        <div class="theme-controls">
          <MarButton
            class="theme-apply"
            link
            icon="check"
            :disabled="service.theme.value === item.id"
            @click="applyTheme(item)"
          >
            {{ t(service.theme.value === item.id ? 'customThemes.active' : 'customThemes.apply') }}
          </MarButton>
          <MarDropdown trigger="click" @command="themeAction(item, $event)">
            <MarButton
              v-tooltip="t('customThemes.moreActions', { name: item.name })"
              class="mar-icon-action"
              text
              icon="more"
              :aria-label="t('customThemes.moreActions', { name: item.name })"
            />
            <template #dropdown>
              <MarDropdownMenu>
                <MarDropdownItem command="duplicate" icon="copy">{{
                  t('customThemes.duplicate')
                }}</MarDropdownItem>
                <MarDropdownItem
                  v-if="!item.builtin"
                  command="remove"
                  danger
                  icon="delete"
                  divided
                  >{{ t('customThemes.remove') }}</MarDropdownItem
                >
              </MarDropdownMenu>
            </template>
          </MarDropdown>
        </div>
      </li>
    </ul>
    <div class="editor-heading">
      <h3>
        {{
          isBuiltin
            ? t('customThemes.view')
            : selectedId
              ? t('customThemes.edit')
              : t('customThemes.newTheme')
        }}
      </h3>
      <MarTag v-if="unsaved" type="warning">{{ t('customThemes.unsaved') }}</MarTag>
    </div>
    <div class="editor-layout">
      <MarForm ref="form" :model="draft" :rules="rules" label-position="top" @submit.prevent="save">
        <div class="actions">
          <MarButton v-if="!isBuiltin" icon="check" type="primary" native-type="submit">{{
            t('customThemes.save')
          }}</MarButton>
          <MarButton v-if="!isBuiltin" icon="administration" @click="format">{{
            t('customThemes.format')
          }}</MarButton>
          <MarButton v-if="!isBuiltin" icon="undo" :disabled="!dirty" @click="reset">{{
            t('customThemes.reset')
          }}</MarButton>
          <MarButton icon="copy" @click="copy">{{ t('customThemes.copyJson') }}</MarButton>
          <MarButton icon="download" @click="exportFile">{{ t('customThemes.export') }}</MarButton>
        </div>
        <div class="editor-label">
          <label :for="editorId">{{ t('customThemes.json') }}</label>
          <ThemeTokenHelp :colors="previewColors" />
        </div>
        <MarFormItem prop="source">
          <MarInput
            :id="editorId"
            v-model="draft.source"
            type="textarea"
            :rows="20"
            :readonly="isBuiltin"
            spellcheck="false"
            class="json-editor"
          />
        </MarFormItem>
      </MarForm>
      <aside :aria-label="t('customThemes.inspector')">
        <div class="validation" aria-live="polite">
          <MarAlert
            v-if="!analysis.validJson"
            type="error"
            :closable="false"
            show-icon
            :title="t('customThemes.invalidJson')"
            ><template #icon><MarIcon name="error" /></template
          ></MarAlert>
          <MarAlert
            v-else-if="analysis.warnings.length"
            type="warning"
            :closable="false"
            show-icon
            :title="t('customThemes.warningSummary', { count: analysis.warnings.length })"
            ><template #icon><MarIcon name="warning" /></template
          ></MarAlert>
          <MarAlert
            v-else
            type="success"
            :closable="false"
            show-icon
            :title="t('customThemes.valid')"
            ><template #icon><MarIcon name="success" /></template
          ></MarAlert>
          <ul v-if="analysis.warnings.length" class="warnings">
            <li v-for="(warning, index) in analysis.warnings" :key="index">
              {{ t(`customThemes.warnings.${warning.code}`, { field: warning.field }) }}
            </li>
          </ul>
        </div>
        <div class="preview-heading">
          <h3>{{ t('customThemes.preview') }}</h3>
          <MarButton icon="zoom-in" @click="expandedPreview = true">{{
            t('customThemes.expandPreview')
          }}</MarButton>
        </div>
        <p class="summary">{{ t('customThemes.previewHint') }}</p>
        <ThemePreview :name="analysis.name ?? t('customThemes.untitled')" :colors="previewColors" />
      </aside>
    </div>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="expandedPreview"
      v-model="expandedPreview"
      :title="t('customThemes.preview')"
      width="min(54rem, calc(100vw - 32px))"
      append-to-body
    >
      <ThemePreview
        :name="analysis.name ?? t('customThemes.untitled')"
        :colors="previewColors"
        expanded
      />
    </MarDialog>
  </section>
</template>

<style scoped>
.theme-settings {
  min-width: 0;
  container-type: inline-size;
  overflow: auto;
}
h3 {
  font-size: var(--mar-font-size-body);
  line-height: 1.5;
  margin: 0;
}
.summary {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  margin: 0.5rem 0 1rem;
}
.actions,
.editor-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.preview-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.actions {
  margin-bottom: 12px;
}
.theme-settings > header {
  margin-bottom: 12px;
}
.actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
.file-input {
  display: none;
}
.theme-options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
  gap: 8px;
  max-height: 19rem;
  overflow: auto;
  margin: 0;
  padding: 2px;
  list-style: none;
}
.theme-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-width: 0;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  background: var(--mar-bg-panel);
}
.theme-option.selected {
  background: var(--mar-fill-selection);
}
.theme-choice {
  align-self: stretch;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  align-content: center;
  gap: 6px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-radius: inherit;
  text-align: left;
  font: inherit;
  color: var(--mar-text-primary);
  background: transparent;
  cursor: pointer;
}
.theme-choice:hover {
  background: var(--mar-fill-row-hover);
}
.theme-option.selected .theme-choice:hover {
  background: transparent;
}
.theme-choice:focus-visible {
  outline-offset: -2px;
}
.theme-swatches {
  display: flex;
  flex-basis: 100%;
  gap: 4px;
}
.theme-swatches > span {
  width: 1.25rem;
  height: 0.625rem;
  border: 1px solid var(--mar-border-subtle);
  border-radius: 3px;
}
.theme-name {
  overflow-wrap: anywhere;
}
.theme-meta {
  font-size: var(--mar-font-size-detail);
  color: var(--mar-text-secondary);
}
.theme-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-inline-end: 8px;
}
.theme-option.active .theme-apply:disabled {
  color: var(--mar-color-success-text);
}
.editor-heading {
  margin: 12px 0 8px;
}
.editor-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(18rem, 1fr);
  gap: 1.5rem;
  align-items: start;
}
.editor-layout > * {
  min-width: 0;
}
.json-editor :deep(textarea) {
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  tab-size: 2;
}
aside {
  border-left: 1px solid var(--mar-border-subtle);
  padding-left: 1.5rem;
}
.validation {
  margin-bottom: 0.75rem;
}
.warnings {
  padding-left: 1.25rem;
  line-height: 1.6;
  overflow-wrap: anywhere;
  max-height: 18rem;
  overflow: auto;
  color: var(--mar-color-warning-text);
}
.warnings li + li {
  margin-top: 0.5rem;
}
.editor-label {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-block-end: 6px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}
@container (min-width: 760px) {
  .editor-layout > :deep(.mar-ui-form) {
    display: flex;
    flex-direction: column;
    align-self: stretch;
  }
  .editor-layout :deep(.mar-ui-form-item) {
    display: flex;
    flex: 1;
    flex-direction: column;
    margin-bottom: 0;
  }
  .editor-layout :deep(.mar-ui-form-item__content) {
    display: flex;
    flex: 1;
    flex-direction: column;
  }
  .json-editor {
    display: flex;
    flex: 1;
  }
  .json-editor :deep(.mar-ui-input__body) {
    display: flex;
    flex: 1;
    align-items: stretch;
  }
  .json-editor :deep(textarea) {
    flex: 1;
    resize: none;
  }
}
@media (max-width: 767px) {
  .theme-choice {
    padding: 6px 8px;
    gap: 4px;
  }
  .theme-meta {
    font-size: var(--mar-font-size-meta);
  }
  .mar-settings-page-summary {
    font-size: var(--mar-font-size-detail);
    line-height: 1.4;
    margin-block: 4px 8px;
  }
  .theme-settings > .actions,
  .editor-heading {
    margin-block: 6px;
  }
  .editor-layout .actions {
    margin-bottom: 6px;
  }
  .editor-label {
    font-size: var(--mar-font-size-control);
  }
  .json-editor :deep(textarea) {
    /* Source text follows the root scale, independently of form controls. */
    font-size: 0.875rem;
  }
}
@container (width < 760px) {
  .editor-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  aside {
    border-left: 0;
    border-top: 1px solid var(--mar-border-subtle);
    padding: 1rem 0 0;
  }
}
@media (forced-colors: active) {
  .theme-choice[aria-pressed='true'] .theme-name {
    text-decoration: underline;
  }
}
</style>
