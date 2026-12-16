<script setup lang="ts">
import '../session/runner-brand-icon.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarCheckTag } from '@myagentroam/mar-ui/check-tag';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarMessageBox } from '../../service/message-box-service.js';
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import codexLogo from '../../assets/runner-codex.png';
import claudeCodeLogo from '../../assets/runner-claude-code.png';
import marAgentLogo from '../../assets/logo-icon.png';
import openCodeLogo from '../../assets/runner-opencode.svg';
import { translate } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';

type Scope = 'COMMON' | 'CODEX' | 'CLAUDE_CODE' | 'OPENCODE' | 'MAR_AGENT' | 'CONVERSATION';
interface Instructions {
  common: string;
  codex: string;
  claudeCode: string;
  openCode: string;
  marAgent: string;
  conversation: string;
}

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();

const form = ref<FormInstance>();
const activeScope = ref<Scope>('COMMON');
const loading = ref(true);
const operation = ref<'save' | 'clear'>();
const retrying = ref(false);
const failed = ref(false);
const instructions = ref<Instructions>({
  common: '',
  codex: '',
  claudeCode: '',
  openCode: '',
  marAgent: '',
  conversation: ''
});
const formState = ref({ content: '' });
const scopeItems = [
  { id: 'COMMON' as const, label: 'personalInstructions.common', property: 'common' as const },
  {
    id: 'MAR_AGENT' as const,
    label: 'personalInstructions.marAgent',
    property: 'marAgent' as const,
    logo: marAgentLogo
  },
  {
    id: 'CODEX' as const,
    label: 'personalInstructions.codex',
    property: 'codex' as const,
    logo: codexLogo
  },
  {
    id: 'CLAUDE_CODE' as const,
    label: 'personalInstructions.claudeCode',
    property: 'claudeCode' as const,
    logo: claudeCodeLogo
  },
  {
    id: 'OPENCODE' as const,
    label: 'personalInstructions.openCode',
    property: 'openCode' as const,
    logo: openCodeLogo
  },
  {
    id: 'CONVERSATION' as const,
    label: 'personalInstructions.conversation',
    property: 'conversation' as const
  }
];
const activeItem = computed(() => scopeItems.find((item) => item.id === activeScope.value)!);
const rules: FormRules = {
  content: [
    {
      required: true,
      message: () => translate('personalInstructions.promptRequired'),
      trigger: 'blur'
    },
    {
      validator: (_rule, value, callback) =>
        typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 20_000
          ? callback()
          : callback(new Error(translate('personalInstructions.promptInvalid'))),
      trigger: 'blur'
    }
  ]
};

const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
onMounted(() => void load());

function saveDraft(): void {
  instructions.value[activeItem.value.property] = formState.value.content;
}

function select(scope: Scope): void {
  if (activeScope.value === scope) return;
  saveDraft();
  activeScope.value = scope;
  formState.value.content = instructions.value[activeItem.value.property];
  void form.value?.clearValidate();
}

function navigateScopes(event: KeyboardEvent, index: number): void {
  let next = index;
  switch (event.key) {
    case 'ArrowRight':
      next = (index + 1) % scopeItems.length;
      break;
    case 'ArrowLeft':
      next = (index + scopeItems.length - 1) % scopeItems.length;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = scopeItems.length - 1;
      break;
    case 'Enter':
    case ' ':
      break;
    default:
      return;
  }
  event.preventDefault();
  select(scopeItems[next]!.id);
  (event.currentTarget as HTMLElement).parentElement
    ?.querySelectorAll<HTMLElement>('[role="tab"]')
    [next]?.focus();
}

async function load(retry = false): Promise<void> {
  if (retry && loading.value) return;
  retrying.value = retry;
  loading.value = true;
  failed.value = false;
  try {
    instructions.value = (
      await props.request<{ instructions: Instructions }>('/api/personal-instructions')
    ).instructions;
    formState.value.content = instructions.value[activeItem.value.property];
  } catch {
    failed.value = true;
  } finally {
    loading.value = false;
    retrying.value = false;
  }
}

async function save(): Promise<void> {
  if (operation.value !== undefined) return;
  const scope = activeScope.value;
  const property = activeItem.value.property;
  const content = formState.value.content;
  operation.value = 'save';
  try {
    const valid = await form.value?.validate().catch(() => false);
    if (!valid) return;
    const response = await props.request<{ instructions: Instructions }>(
      `/api/personal-instructions/${scope}`,
      { method: 'PUT', body: JSON.stringify({ content }) }
    );
    mergeSubmittedScope(property, content, response.instructions);
    showMessage(translate('personalInstructions.saved'), 'success');
  } catch (error) {
    showMessage(
      translate('personalInstructions.saveFailed', { value0: errorMessage(error) }),
      'error',
      error
    );
  } finally {
    operation.value = undefined;
  }
}

function mergeSubmittedScope(
  property: keyof Instructions,
  submittedContent: string,
  response: Instructions
): void {
  const active = activeItem.value.property === property;
  const draft = active ? formState.value.content : instructions.value[property];
  // A response owns only its submitted scope, not other or more recent drafts.
  if (draft !== submittedContent) return;
  instructions.value[property] = response[property];
  if (active) formState.value.content = response[property];
}

async function clear(): Promise<void> {
  if (operation.value !== undefined) return;
  const scope = activeScope.value;
  const property = activeItem.value.property;
  const content = formState.value.content;
  try {
    await MarMessageBox.confirm(
      translate('personalInstructions.clearConfirmation'),
      translate('personalInstructions.clear'),
      {
        icon: marIcon('warning'),
        type: 'warning',
        signal: lifetime.signal,
        submit: async (signal) => {
          operation.value = 'clear';
          try {
            const response = await props.request<{ instructions: Instructions }>(
              `/api/personal-instructions/${scope}`,
              { method: 'DELETE', signal }
            );
            if (lifetime.signal.aborted || signal.aborted) return;
            mergeSubmittedScope(property, content, response.instructions);
            if (activeScope.value === scope) void form.value?.clearValidate();
          } finally {
            operation.value = undefined;
          }
        },
        submitError: (error) =>
          translate('personalInstructions.clearFailed', { value0: errorMessage(error) })
      }
    );
    if (!lifetime.signal.aborted) showMessage(translate('personalInstructions.cleared'), 'success');
  } catch (error) {
    if (!lifetime.signal.aborted && error !== 'cancel')
      showMessage(errorMessage(error), 'error', error);
  }
}
</script>

<template>
  <section
    v-mar-loading:page="loading && !retrying"
    class="personal-instructions settings-panel"
    :aria-busy="loading"
  >
    <header>
      <h2 class="mar-settings-page-title">{{ translate('personalInstructions.title') }}</h2>
      <p class="mar-settings-page-summary">{{ translate('personalInstructions.scopeHelp') }}</p>
    </header>
    <div
      class="instruction-scopes"
      role="tablist"
      :aria-label="translate('personalInstructions.title')"
    >
      <MarCheckTag
        v-for="(item, index) in scopeItems"
        :key="item.id"
        :id="`instruction-scope-${item.id}`"
        :checked="activeScope === item.id"
        :aria-selected="activeScope === item.id"
        :tabindex="activeScope === item.id ? 0 : -1"
        aria-controls="personal-instructions-panel"
        role="tab"
        @change="select(item.id)"
        @keydown="navigateScopes($event, index)"
      >
        <MarIcon
          v-if="item.logo === undefined"
          :name="item.id === 'CONVERSATION' ? 'conversation' : 'document'"
          aria-hidden="true"
        />
        <img
          v-else
          :src="item.logo"
          :data-runner="item.id === 'CODEX' ? 'codex' : undefined"
          class="mar-runner-brand-icon"
          aria-hidden="true"
        />
        <span>{{ translate(item.label) }}</span>
      </MarCheckTag>
    </div>
    <div
      v-if="failed || retrying"
      id="personal-instructions-panel"
      role="tabpanel"
      :aria-labelledby="`instruction-scope-${activeScope}`"
      class="instruction-state"
    >
      <span v-if="!retrying" role="status">{{ translate('personalInstructions.loadFailed') }}</span>
      <MarButton
        link
        :aria-disabled="retrying || undefined"
        :aria-busy="retrying || undefined"
        :aria-label="retrying ? translate('common.loading') : undefined"
        @click="load(true)"
      >
        <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
        <template v-else>{{ translate('common.retry') }}</template>
      </MarButton>
    </div>
    <MarForm
      v-else
      id="personal-instructions-panel"
      role="tabpanel"
      :aria-labelledby="`instruction-scope-${activeScope}`"
      ref="form"
      :model="formState"
      :rules="rules"
      :disabled="loading"
      label-position="top"
    >
      <MarFormItem
        :label="translate('personalInstructions.prompt')"
        prop="content"
        for="personal-instructions-content"
      >
        <MarInput
          id="personal-instructions-content"
          v-model="formState.content"
          type="textarea"
          :aria-label="translate('personalInstructions.prompt')"
          :disabled="loading"
          :maxlength="20000"
          :placeholder="translate('personalInstructions.placeholder')"
        />
      </MarFormItem>
      <div class="instruction-actions mar-settings-actions">
        <MarButton
          icon="delete"
          :disabled="loading || operation !== undefined"
          :loading="operation === 'clear'"
          @click="clear"
        >
          {{ translate('personalInstructions.clear') }}
        </MarButton>
        <MarButton
          icon="check"
          type="primary"
          :disabled="loading || operation !== undefined"
          :loading="operation === 'save'"
          @click="save"
        >
          {{ translate('common.save') }}
        </MarButton>
      </div>
    </MarForm>
  </section>
</template>

<style scoped>
.personal-instructions > header {
  margin-bottom: 12px;
}

.instruction-scopes {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 12px;
}

.instruction-scopes :deep(.mar-ui-check-tag) {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 30px;
  border: 1px solid transparent;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  color: var(--mar-text-secondary);
  font-size: inherit;
  font-weight: 500;
  line-height: inherit;
  padding: 0 8px;
  transition:
    border-color 120ms ease,
    background-color 120ms ease,
    color 120ms ease;
}

.instruction-scopes :deep(.mar-ui-check-tag:hover) {
  background: var(--mar-fill-row-hover);
  color: var(--mar-text-primary);
}

.instruction-scopes :deep(.mar-ui-check-tag[aria-selected='true']) {
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
}

.instruction-scopes :deep(.mar-ui-check-tag[aria-selected='true']:hover) {
  background: var(--mar-fill-selection);
}

.instruction-scopes img {
  width: 16px;
  height: 16px;
  object-fit: contain;
}
.personal-instructions {
  box-sizing: border-box;
  width: 100%;
  align-self: flex-start;
}
.personal-instructions :deep(.mar-ui-form-item) {
  margin-bottom: 1.5rem;
}
.personal-instructions :deep(.mar-ui-input--textarea textarea) {
  min-height: 12rem;
  height: clamp(12rem, 40vh, 28rem);
  padding: 0.5rem 0.7rem;
  line-height: 1.5;
}
.instruction-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}
.instruction-actions {
  justify-content: flex-end;
}
</style>
