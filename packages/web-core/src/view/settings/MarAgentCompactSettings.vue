<script setup lang="ts">
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarButton } from '@myagentroam/mar-ui/button';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import {
  resolveMarAgentDefaultReasoningEffort,
  type MarAgentCompactConfiguration,
  type MarAgentModelSummary
} from '@myagentroam/protocol';
import { createMarAgentCompactService } from '../../service/mar-agent-compact-service';
import { translate } from '../../service/locale-preference-service';
import { orderMarAgentReasoningEfforts } from '../../util/mar-agent-reasoning-effort.js';
import { errorMessage } from '../../util/workbench-presentation';
import type { ApiError } from '../../util/api-error.js';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  preferredOrganizationId?: number | undefined;
}>();
const service = createMarAgentCompactService(props.request);
const lifetime = new AbortController();
// Restoring write access does not authorize a validation from the previous session.
let writeEpoch = 0;
watch(
  () => props.writable,
  () => {
    writeEpoch += 1;
  },
  { flush: 'sync' }
);
const form = ref<FormInstance>();
const busy = ref(false);
const ready = ref(false);
const invalidConfiguration = shallowRef<ApiError>();
const refreshing = ref(false);
const saving = ref(false);
const models = ref<MarAgentModelSummary[]>([]);
const emptyDraft: MarAgentCompactConfiguration = {
  enabled: false,
  modelId: null,
  reasoningEffort: null
};
const draft = reactive<MarAgentCompactConfiguration>({ ...emptyDraft });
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
          : done(new Error(translate('marAgentModels.compactModelRequired'))),
      trigger: 'change'
    }
  ],
  reasoningEffort: [
    {
      validator: (_rule, _value, done) =>
        !draft.enabled ||
        (draft.reasoningEffort !== null && efforts.value.includes(draft.reasoningEffort))
          ? done()
          : done(new Error(translate('marAgentModels.compactEffortRequired'))),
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
async function load(showRefresh = false) {
  if (busy.value) return;
  if (showRefresh) refreshing.value = true;
  busy.value = true;
  try {
    const result = await service.load(lifetime.signal);
    if (lifetime.signal.aborted) return;
    models.value = result.models;
    invalidConfiguration.value = result.invalidConfiguration;
    Object.assign(draft, result.configuration ?? emptyDraft);
    ready.value = true;
  } catch (error) {
    if (!lifetime.signal.aborted) showMessage(errorMessage(error), 'error', error);
  } finally {
    busy.value = false;
    if (showRefresh) refreshing.value = false;
  }
}
async function save() {
  if (!props.writable || busy.value || !ready.value || !form.value) return;
  const epoch = writeEpoch;
  busy.value = true;
  try {
    if (
      !(await form.value.validate().catch(() => false)) ||
      lifetime.signal.aborted ||
      epoch !== writeEpoch
    )
      return;
    saving.value = true;
    const configuration = await service.save({ ...draft }, lifetime.signal);
    if (lifetime.signal.aborted) return;
    Object.assign(draft, configuration);
    invalidConfiguration.value = undefined;
    showMessage(translate('marAgentModels.compactSaved'), 'success');
  } catch (error) {
    if (!lifetime.signal.aborted) showMessage(errorMessage(error), 'error', error);
  } finally {
    busy.value = false;
    saving.value = false;
  }
}
onMounted(() => {
  void load();
});
onBeforeUnmount(() => lifetime.abort());
</script>

<template>
  <section v-mar-loading:page="busy && !ready" class="compact-settings">
    <p class="compact-hint">
      {{
        invalidConfiguration
          ? errorMessage(invalidConfiguration, translate('marAgentModels.compactReplacementHint'))
          : translate('marAgentModels.compactHint')
      }}
    </p>
    <MarForm
      ref="form"
      scroll-to-error
      :model="draft"
      :rules="rules"
      label-position="top"
      :disabled="!writable || busy || !ready"
    >
      <MarFormItem :label="translate('marAgentModels.compactEnabled')" prop="enabled">
        <MarSwitch v-model="draft.enabled" />
      </MarFormItem>
      <MarFormItem :label="translate('marAgentModels.compactModel')" prop="modelId">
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
      <MarFormItem :label="translate('marAgentModels.compactEffort')" prop="reasoningEffort">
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
          translate('marAgentModels.compactSave')
        }}</MarButton>
        <MarButton :icon="marIcon('refresh')" :loading="refreshing && ready" @click="load(true)">{{
          translate('marAgentModels.refresh')
        }}</MarButton>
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
