<script setup lang="ts">
import '../../styles/region-retry-action.css';
import SettingsList from './SettingsList.vue';
import SettingsListItem from './SettingsListItem.vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  QUICK_PROMPT_WRITES,
  createQuickPromptWrites
} from '../../service/quick-prompt-service.js';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { QuickPrompt } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';

const props = defineProps<{
  readonly prompts: readonly QuickPrompt[];
  readonly loading: boolean;
  readonly failed: boolean;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly refresh: () => Promise<void>;
}>();
const writes =
  inject(QUICK_PROMPT_WRITES, undefined) ?? createQuickPromptWrites(props.request, () => {});
const form = ref<FormInstance>();
const editing = ref<QuickPrompt>();
const dialogOpen = ref(false);
const editorGeneration = ref(0);
const saving = ref(false);
const removingId = ref<string>();
const busy = computed(() => saving.value || removingId.value !== undefined);
const ready = ref(false);
const retrying = ref(false);
const draft = ref({ phrase: '', prompt: '' });
const isNew = computed(() => editing.value === undefined);
const rules: FormRules = {
  phrase: [
    { required: true, message: () => translate('quickPrompts.phraseRequired'), trigger: 'blur' },
    {
      validator: (_rule, value, callback) =>
        typeof value === 'string' && value.trim().length <= 80 && !/[\s#]/u.test(value)
          ? callback()
          : callback(new Error(translate('quickPrompts.phraseInvalid'))),
      trigger: 'blur'
    }
  ],
  prompt: [
    { required: true, message: () => translate('quickPrompts.promptRequired'), trigger: 'blur' }
  ]
};

onMounted(() => void loadInitial());
onBeforeUnmount(close);

async function loadInitial(): Promise<void> {
  await props.refresh();
  await nextTick();
  if (!props.failed) ready.value = true;
}

async function retry(): Promise<void> {
  if (retrying.value || props.loading || busy.value) return;
  retrying.value = true;
  try {
    await loadInitial();
  } finally {
    retrying.value = false;
  }
}

function openCreate(): void {
  editorGeneration.value += 1;
  saving.value = false;
  editing.value = undefined;
  draft.value = { phrase: '', prompt: '' };
  dialogOpen.value = true;
}
function openEdit(prompt: QuickPrompt): void {
  if (writes.pending.has(prompt.id)) return;
  editorGeneration.value += 1;
  saving.value = false;
  editing.value = prompt;
  draft.value = { phrase: prompt.phrase, prompt: prompt.prompt };
  dialogOpen.value = true;
}
function close(): void {
  editorGeneration.value += 1;
  saving.value = false;
  dialogOpen.value = false;
  editing.value = undefined;
}
async function save(): Promise<void> {
  if (!dialogOpen.value || saving.value) return;
  const generation = editorGeneration.value;
  const valid = await form.value?.validate().catch(() => false);
  if (!valid || generation !== editorGeneration.value || saving.value) return;
  saving.value = true;
  try {
    await writes.save(editing.value?.id, draft.value);
    if (generation !== editorGeneration.value) return;
    await props.refresh();
    if (generation !== editorGeneration.value) return;
    close();
    showMessage(translate('quickPrompts.saved'), 'success');
  } catch (error) {
    if (generation === editorGeneration.value)
      showMessage(
        translate('quickPrompts.saveFailed', { value0: errorMessage(error) }),
        'error',
        error
      );
  } finally {
    if (generation === editorGeneration.value) saving.value = false;
  }
}
async function remove(prompt: QuickPrompt): Promise<void> {
  if (busy.value || props.loading) return;
  const generation = editorGeneration.value;
  try {
    await MarMessageBox.confirm(
      translate('quickPrompts.removeConfirmation', { value0: `#${prompt.phrase}` }),
      translate('quickPrompts.remove'),
      { icon: marIcon('warning'), type: 'warning' }
    );
  } catch {
    return;
  }
  if (generation !== editorGeneration.value || busy.value || props.loading) return;
  // A manual read during deletion could coalesce with the post-delete refresh and restore stale rows.
  removingId.value = prompt.id;
  try {
    await props.request(`/api/quick-prompts/${encodeURIComponent(prompt.id)}`, {
      method: 'DELETE'
    });
    if (generation !== editorGeneration.value) return;
    await loadInitial();
    if (generation === editorGeneration.value)
      showMessage(translate('quickPrompts.removed'), 'success');
  } catch (error) {
    if (generation === editorGeneration.value)
      showMessage(
        translate('quickPrompts.removeFailed', { value0: errorMessage(error) }),
        'error',
        error
      );
  } finally {
    removingId.value = undefined;
  }
}
</script>

<template>
  <MarLoadingPanel
    :loading="loading && !ready && !retrying"
    variant="page"
    class="quick-prompts settings-panel"
  >
    <SettingsList
      class="quick-prompts-content"
      :title="translate('quickPrompts.title')"
      :summary="translate('quickPrompts.summary')"
      :create-label="translate('quickPrompts.add')"
      :disabled="loading || busy"
      :refreshing="loading && ready && !retrying && !busy"
      :count="prompts.length"
      :empty-text="ready && !failed && !loading ? translate('quickPrompts.empty') : ''"
      @refresh="loadInitial"
      @create="openCreate"
    >
      <template #status>
        <MarRegionStatus v-if="retrying || (!loading && failed)" class="prompt-status">
          <span v-if="!retrying" role="status">{{ translate('quickPrompts.readFailed') }}</span>
          <MarButton
            class="mar-region-retry-action"
            link
            :disabled="busy"
            :aria-disabled="retrying || undefined"
            :aria-busy="retrying || undefined"
            :aria-label="retrying ? translate('common.loading') : undefined"
            @click="retry"
          >
            <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
            <template v-else>{{ translate('common.retry') }}</template>
          </MarButton>
        </MarRegionStatus>
      </template>
      <SettingsListItem v-for="prompt in prompts" :key="prompt.id" class="prompt-item">
        <template #heading
          ><code>#{{ prompt.phrase }}</code></template
        >
        <template #actions>
          <MarButton
            :icon="marIcon('edit')"
            link
            :disabled="loading || busy || writes.pending.has(prompt.id)"
            @click="openEdit(prompt)"
            >{{ translate('quickPrompts.edit') }}</MarButton
          >
          <MarButton
            :icon="marIcon('delete')"
            link
            type="danger"
            :disabled="loading || busy || writes.pending.has(prompt.id)"
            :loading="removingId === prompt.id"
            @click="remove(prompt)"
            >{{ translate('quickPrompts.remove') }}</MarButton
          >
        </template>
        <p>{{ prompt.prompt }}</p>
      </SettingsListItem>
    </SettingsList>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="dialogOpen"
      :key="editorGeneration"
      :model-value="dialogOpen"
      :title="translate(isNew ? 'quickPrompts.add' : 'quickPrompts.edit')"
      width="min(560px, calc(100vw - 32px))"
      append-to-body
      :before-close="close"
    >
      <MarForm ref="form" :model="draft" :rules="rules" label-position="top" @submit.prevent="save">
        <MarFormItem :label="translate('quickPrompts.phrase')" prop="phrase">
          <MarInput
            v-model="draft.phrase"
            :disabled="saving"
            maxlength="80"
            :placeholder="translate('quickPrompts.phraseHint')"
          >
            <template #prepend>#</template>
          </MarInput>
        </MarFormItem>
        <MarFormItem :label="translate('quickPrompts.prompt')" prop="prompt">
          <MarInput
            v-model="draft.prompt"
            :disabled="saving"
            maxlength="10000"
            :rows="7"
            resize="vertical"
            type="textarea"
          />
        </MarFormItem>
      </MarForm>
      <template #footer>
        <MarButton @click="close">{{ translate('common.cancel') }}</MarButton>
        <MarButton type="primary" :loading="saving" @click="save">{{
          translate('common.save')
        }}</MarButton>
      </template>
    </MarDialog>
  </MarLoadingPanel>
</template>

<style scoped>
.prompt-status {
  padding-block: 0.5rem;
}
.prompt-item code {
  font-family: var(--mar-font-mono);
  font-size: inherit;
}
.prompt-item p {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: pre-wrap;
}
</style>
