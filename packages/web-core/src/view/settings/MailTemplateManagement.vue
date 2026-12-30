<script setup lang="ts">
import ManagementReadFailure from './ManagementReadFailure.vue';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, ref, shallowRef, triggerRef, watch } from 'vue';
import { createManagementFormService } from '../../service/management-form-service.js';
import { translate } from '../../service/locale-preference-service';
import {
  createMailTemplateManagementService,
  type MailTemplate
} from '../../service/mail-template-management-service';
import { errorMessage } from '../../util/workbench-presentation';

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
}>();
const service = createMailTemplateManagementService(props.request);
const viewerOpen = ref(false);
const templates = shallowRef<readonly MailTemplate[]>();
const loading = ref(false);
const { saving, submit } = createManagementFormService(() => props.writable && viewerOpen.value);
const selected = shallowRef<MailTemplate>();
const rendered = ref<{ readonly subject: string; readonly text: string; readonly html: string }>();
const previewing = ref(false);

const testOpen = ref(false);
const testForm = ref<FormInstance>();
const testAddress = ref('');
const testTemplateId = ref('');
const testTemplates = computed(
  () => templates.value?.filter((template) => template.kind === 'TEST') ?? []
);
const testModel = computed(() => ({ email: testAddress.value, templateId: testTemplateId.value }));
const testRules: FormRules = {
  email: [
    {
      required: true,
      pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/u,
      message: translate('generated.systemConfigurationPage.mailAddressInvalid'),
      trigger: 'blur'
    }
  ],
  templateId: [{ required: true, trigger: 'change' }]
};

function failure(error: unknown): string {
  return error instanceof Error
    ? errorMessage(error)
    : translate('generated.systemConfigurationPage.mailOperationFailed');
}
// Each opening and selection owns its read, including errors and loading feedback.
const readAttempt = ref(0);
watch(
  [viewerOpen, readAttempt],
  async ([open], _, onCleanup) => {
    templates.value = undefined;
    selected.value = undefined;
    if (!open) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    loading.value = true;
    try {
      const result = await service.load(controller.signal);
      if (controller.signal.aborted) return;
      templates.value = result;
      selected.value = result[0];
    } catch {
      // Undefined after this read is the inline retry state; an empty array is a valid result.
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  },
  { flush: 'sync' }
);

watch(
  selected,
  async (template, _, onCleanup) => {
    rendered.value = undefined;
    previewing.value = !!template;
    if (!template) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
      const result = await service.preview(
        template,
        translate('generated.systemConfigurationPage.mailPreviewMessage'),
        controller.signal
      );
      if (!controller.signal.aborted) rendered.value = result;
    } catch (error) {
      if (!controller.signal.aborted) showMessage(failure(error), 'error', error);
    } finally {
      if (!controller.signal.aborted) previewing.value = false;
    }
  },
  { flush: 'sync' }
);
function select(template: MailTemplate): void {
  if (selected.value !== template) selected.value = template;
  else if (!previewing.value && !rendered.value) triggerRef(selected);
}
function openTest(): void {
  testAddress.value = '';
  testTemplateId.value =
    (selected.value?.kind === 'TEST' ? selected.value.id : testTemplates.value[0]?.id) ?? '';
  testOpen.value = true;
}
async function sendTest(): Promise<void> {
  await submit(testForm, testOpen, async (close) => {
    try {
      await service.test(testAddress.value, testTemplateId.value);
      if (close())
        showMessage(translate('generated.systemConfigurationPage.mailTestAccepted'), 'success');
    } catch (error) {
      if (testForm.value) showMessage(failure(error), 'error', error);
    }
  });
}
</script>

<template>
  <MarButton :icon="marIcon('mail')" @click="viewerOpen = true">
    {{ translate('generated.systemConfigurationPage.mailTemplateView') }}
  </MarButton>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="viewerOpen"
    v-model="viewerOpen"
    append-to-body
    :title="translate('generated.systemConfigurationPage.mailTemplates')"
    width="min(780px, calc(100vw - 32px))"
  >
    <div v-mar-loading:region="loading" class="template-viewer">
      <p class="template-description">
        {{ translate('generated.systemConfigurationPage.mailTemplateBuiltIn') }}
      </p>
      <ManagementReadFailure v-if="!loading && templates === undefined" @retry="readAttempt++" />
      <div v-else-if="templates?.length" class="template-layout">
        <div
          class="template-choices"
          role="group"
          :aria-label="translate('generated.systemConfigurationPage.mailTemplates')"
        >
          <button
            v-for="template in templates"
            :key="template.id"
            type="button"
            class="template-choice"
            :class="{ 'is-selected': selected === template }"
            :aria-pressed="selected === template"
            @click="select(template)"
          >
            <span class="template-choice__meta">
              {{
                translate(
                  template.kind === 'TEST'
                    ? 'generated.systemConfigurationPage.mailKindTest'
                    : 'generated.systemConfigurationPage.mailKindNotification'
                )
              }}
              <span aria-hidden="true">·</span>
              {{ template.locale }}
            </span>
            <span class="template-choice__name">{{ template.name }}</span>
            <span class="template-choice__subject">{{ template.subject }}</span>
          </button>
        </div>
        <div v-if="selected" v-mar-loading:region="previewing" class="template-preview">
          <div class="template-preview__header">
            <span>{{ translate('generated.systemConfigurationPage.mailPreviewSample') }}</span>
            <span class="template-preview__locale">{{ selected.locale }}</span>
          </div>
          <iframe
            v-if="rendered?.html"
            class="template-preview__document"
            :srcdoc="rendered.html"
            sandbox=""
            referrerpolicy="no-referrer"
            :title="translate('generated.systemConfigurationPage.mailPreviewSample')"
          />
          <div v-else class="template-preview__fallback">
            <span>
              {{ translate('generated.systemConfigurationPage.mailSubject') }}
            </span>
            <strong>
              {{ rendered?.subject ?? selected.subject }}
            </strong>
            <span>
              {{ translate('generated.systemConfigurationPage.mailBody') }}
            </span>
            <p>{{ rendered?.text ?? selected.body }}</p>
          </div>
        </div>
      </div>
      <p v-else-if="templates?.length === 0" class="template-empty">
        {{ translate('generated.systemConfigurationPage.mailTemplateEmpty') }}
      </p>
    </div>
    <template #footer>
      <MarButton :disabled="!writable || testTemplates.length === 0 || saving" @click="openTest">
        {{ translate('generated.systemConfigurationPage.mailTest') }}
      </MarButton>
      <MarButton @click="viewerOpen = false">{{ translate('common.close') }}</MarButton>
    </template>
  </MarDialog>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="testOpen"
    v-model="testOpen"
    :doing="saving"
    append-to-body
    :title="translate('generated.systemConfigurationPage.mailTest')"
    width="min(480px, calc(100vw - 32px))"
  >
    <MarForm
      ref="testForm"
      scroll-to-error
      :disabled="saving || !writable"
      @submit.prevent="sendTest"
      :model="testModel"
      :rules="testRules"
      label-position="top"
    >
      <MarFormItem :label="translate('generated.systemConfigurationPage.mailAddress')" prop="email">
        <MarInput v-model="testAddress" type="email" />
      </MarFormItem>
      <MarFormItem
        :label="translate('generated.systemConfigurationPage.mailTemplate')"
        prop="templateId"
      >
        <MarSelect
          v-model="testTemplateId"
          class="template-test-select"
          :clear-icon="marIcon('clear-input')"
          :suffix-icon="marIcon('chevron-down')"
        >
          <MarOption
            v-for="template in testTemplates"
            :key="template.id"
            :value="template.id"
            :label="template.name"
          />
        </MarSelect>
      </MarFormItem>
    </MarForm>
    <template #footer>
      <MarButton :disabled="saving" @click="testOpen = false">{{
        translate('common.cancel')
      }}</MarButton>
      <MarButton type="primary" :loading="saving" :disabled="!writable" @click="sendTest">
        {{ translate('generated.systemConfigurationPage.mailTestSend') }}
      </MarButton>
    </template>
  </MarDialog>
</template>

<style scoped>
.template-description {
  margin: 0 0 14px;
  color: var(--mar-text-secondary);
  line-height: 1.55;
  border-left: 2px solid var(--mar-border-medium);
  padding-left: 12px;
}
.template-layout {
  display: grid;
  grid-template-columns: minmax(200px, 0.9fr) minmax(0, 1.6fr);
  gap: 18px;
  min-height: 360px;
}
.template-choices {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.template-choice {
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 100%;
  border: 1px solid var(--mar-input-border);
  border-radius: var(--mar-radius-selection);
  padding: 13px 14px;
  background: var(--mar-bg-panel);
  color: var(--mar-text-secondary);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 150ms ease,
    background-color 150ms ease;
}
.template-choice.is-selected {
  border-color: var(--mar-border-medium);
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
}
.template-choice:hover {
  background: var(--mar-fill-row-hover);
}
.template-choice.is-selected:hover {
  background: var(--mar-fill-selection);
}
.template-choice__meta,
.template-choice__subject {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.template-choice__meta {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
}
.template-choice__name {
  font-size: var(--mar-font-size-body);
  font-weight: 400;
  line-height: 1.45;
}
.template-choice__subject {
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.template-preview {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 10px;
}
.template-preview__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 25px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.template-preview__locale {
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}
.template-preview__document {
  display: block;
  box-sizing: border-box;
  width: 100%;
  height: 410px;
  border: 0;
  background: transparent;
}
.template-preview__fallback {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 340px;
  padding: 18px;
  overflow-wrap: anywhere;
}
.template-preview__fallback span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.template-preview__fallback p {
  margin: 0;
  white-space: pre-wrap;
}
.template-test-select {
  width: 100%;
}
@media (max-width: 620px) {
  .template-layout {
    grid-template-columns: 1fr;
  }
  .template-preview__document {
    height: 360px;
  }
  .template-choices {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 420px) {
  .template-choices {
    grid-template-columns: 1fr;
  }
}
@media (prefers-reduced-motion: reduce) {
  .template-choice {
    transition: none;
  }
}
@media (forced-colors: active) {
  .template-choice[aria-pressed='true'] .template-choice__name {
    text-decoration: underline;
  }
}
</style>
