<script setup lang="ts">
import { createListReadFeedback } from '../../service/management-page-feedback.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarButton } from '@myagentroam/mar-ui/button';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue';
import {
  resolveMarAgentDefaultReasoningEffort,
  type MarAgentCompactConfiguration,
  type PromptCompletionConfiguration,
  type MemoryConfiguration,
  type MarAgentModelSummary
} from '@myagentroam/protocol';
import { createManagementFormService } from '../../service/management-form-service.js';
import { createModelPreferenceService } from '../../service/model-preference-service.js';
import { createMarAgentCompactService } from '../../service/mar-agent-compact-service';
import { translate } from '../../service/locale-preference-service';
import { orderMarAgentReasoningEfforts } from '../../util/mar-agent-reasoning-effort.js';
import { errorMessage } from '../../util/workbench-presentation';
import { isAccessDenied, type ApiError } from '../../util/api-error.js';

// Each preference owns its own draft and lifecycle; the model and reasoning controls share one layout.
const props = defineProps<{
  kind: 'compact' | 'prompt' | 'memory';
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  preferredOrganizationId?: number | undefined;
}>();
const compact = props.kind === 'compact';
const memory = props.kind === 'memory';
const service =
  props.kind === 'compact'
    ? createMarAgentCompactService(props.request)
    : createModelPreferenceService(props.request, props.kind);
const lifetime = new AbortController();
const form = ref<FormInstance>();
const loading = ref(false);
const feedback = createListReadFeedback();
const { ready, failed } = feedback;
const invalidConfiguration = shallowRef<ApiError>();
const { saving, submit } = createManagementFormService(
  () => props.writable,
  () => loading.value || !ready.value
);
const busy = computed(() => loading.value || saving.value);
const models = ref<MarAgentModelSummary[]>([]);
const emptyDraft:
  MarAgentCompactConfiguration | PromptCompletionConfiguration | MemoryConfiguration = {
  enabled: props.kind === 'prompt',
  modelId: null,
  reasoningEffort: null
};
const draft = reactive({ ...emptyDraft });
const candidates = computed(() =>
  [...models.value].sort((left, right) => {
    const preferred = (model: MarAgentModelSummary) =>
      model.ownership?.ownerType === 'ORGANIZATION' &&
      model.ownership.ownerOrganizationId === props.preferredOrganizationId;
    return Number(preferred(right)) - Number(preferred(left));
  })
);
const selected = computed(() => models.value.find((model) => model.id === draft.modelId));
const efforts = computed(() =>
  selected.value === undefined
    ? []
    : selected.value.reasoningEfforts.length
      ? orderMarAgentReasoningEfforts(selected.value.reasoningEfforts)
      : [
          resolveMarAgentDefaultReasoningEffort(
            selected.value.defaultReasoningEffort,
            selected.value.reasoningEfforts
          )
        ]
);
const rules: FormRules = {
  modelId: [
    {
      validator: (_rule, _value, done) =>
        !draft.enabled || selected.value?.enabled === true
          ? done()
          : done(
              new Error(
                translate(
                  compact ? 'marAgentModels.compactModelRequired' : 'promptCompletion.modelRequired'
                )
              )
            ),
      trigger: 'change'
    }
  ],
  reasoningEffort: [
    {
      validator: (_rule, _value, done) =>
        !draft.enabled ||
        (draft.reasoningEffort !== null && efforts.value.includes(draft.reasoningEffort))
          ? done()
          : done(
              new Error(
                translate(
                  compact
                    ? 'marAgentModels.compactEffortRequired'
                    : 'promptCompletion.effortRequired'
                )
              )
            ),
      trigger: 'change'
    }
  ]
};
function modelChanged() {
  draft.reasoningEffort =
    selected.value === undefined
      ? null
      : resolveMarAgentDefaultReasoningEffort(
          selected.value.defaultReasoningEffort,
          selected.value.reasoningEfforts
        );
}
async function load() {
  if (busy.value) return;
  loading.value = true;
  try {
    const result = await service.load(lifetime.signal);
    if (lifetime.signal.aborted) return;
    models.value = result.models;
    invalidConfiguration.value =
      'invalidConfiguration' in result ? result.invalidConfiguration : undefined;
    Object.assign(draft, result.configuration ?? emptyDraft);
    form.value?.clearValidate();
    feedback.succeeded();
  } catch (error) {
    if (lifetime.signal.aborted) return;
    if (isAccessDenied(error)) {
      models.value = [];
      invalidConfiguration.value = undefined;
      Object.assign(draft, emptyDraft);
    }
    feedback.rejected(error);
  } finally {
    loading.value = false;
  }
}
async function save() {
  await submit(form, undefined, async () => {
    try {
      const configuration = await service.save({ ...draft }, lifetime.signal);
      if (lifetime.signal.aborted) return;
      Object.assign(draft, configuration);
      invalidConfiguration.value = undefined;
      showMessage(
        translate(
          compact
            ? 'marAgentModels.compactSaved'
            : memory
              ? 'memory.saved'
              : 'promptCompletion.saved'
        ),
        'success'
      );
    } catch (error) {
      if (!lifetime.signal.aborted) showMessage(errorMessage(error), 'error', error);
    }
  });
}
onMounted(() => {
  void load();
});
onBeforeUnmount(() => lifetime.abort());
</script>

<template>
  <section
    v-mar-loading:page="busy && !ready && !failed"
    class="compact-settings"
    :class="{ 'memory-model': memory }"
  >
    <p class="compact-hint">
      {{
        invalidConfiguration
          ? errorMessage(invalidConfiguration, translate('marAgentModels.compactReplacementHint'))
          : translate(
              compact
                ? 'marAgentModels.compactHint'
                : memory
                  ? 'memory.hint'
                  : 'promptCompletion.hint'
            )
      }}
    </p>
    <ManagementReadFailure v-if="failed" :retrying="loading" @retry="load" />
    <MarForm
      v-else
      ref="form"
      @submit.prevent="save"
      scroll-to-error
      :model="draft"
      :rules="rules"
      label-position="top"
      :disabled="!writable || busy || !ready"
    >
      <MarFormItem
        :label="
          translate(
            compact
              ? 'marAgentModels.compactEnabled'
              : memory
                ? 'memory.enabled'
                : 'promptCompletion.enabled'
          )
        "
        prop="enabled"
      >
        <MarSwitch v-model="draft.enabled" />
      </MarFormItem>
      <MarFormItem
        :label="
          translate(
            compact
              ? 'marAgentModels.compactModel'
              : memory
                ? 'memory.model'
                : 'promptCompletion.model'
          )
        "
        prop="modelId"
      >
        <MarSelect
          v-model="draft.modelId"
          filterable
          clearable
          @change="modelChanged"
          @clear="draft.modelId = null"
          :clear-icon="marIcon('clear-input')"
          :suffix-icon="marIcon('chevron-down')"
        >
          <MarOption
            v-for="model in candidates"
            :key="model.id"
            :label="model.name"
            :value="model.id"
            :disabled="!model.enabled"
          />
        </MarSelect>
      </MarFormItem>
      <MarFormItem
        :label="translate(compact ? 'marAgentModels.compactEffort' : 'promptCompletion.effort')"
        prop="reasoningEffort"
      >
        <MarSelect
          v-model="draft.reasoningEffort"
          :disabled="selected ? undefined : true"
          :clear-icon="marIcon('clear-input')"
          :suffix-icon="marIcon('chevron-down')"
        >
          <MarOption
            v-for="effort in efforts"
            :key="effort"
            :label="translate(`marAgentModels.compactEffortOptions.${effort}`)"
            :value="effort"
          />
        </MarSelect>
      </MarFormItem>
      <div class="compact-actions">
        <MarButton type="primary" :icon="marIcon('check')" :loading="saving" @click="save">{{
          translate(compact ? 'marAgentModels.compactSave' : 'promptCompletion.save')
        }}</MarButton>
        <MarButton
          :icon="marIcon('refresh')"
          :loading="loading && ready"
          :disabled="busy"
          @click="load"
          >{{
            translate(compact ? 'marAgentModels.refresh' : 'promptCompletion.refresh')
          }}</MarButton
        >
      </div>
    </MarForm>
  </section>
</template>

<style scoped>
.compact-settings {
  max-width: 36rem;
}
.compact-hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  margin: 0 0 1rem;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.compact-settings :deep(.mar-ui-select) {
  width: 100%;
}
.compact-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.compact-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-left: 0;
}
</style>
