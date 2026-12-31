<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { createMemoryAdjustment } from '../../service/memory-adjustment-service.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import RichMarkdownPreview from '@myagentroam/markdown-preview/rich';
import { conversationMarkdownLabels } from '../conversation/conversation-markdown-labels.js';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { computed, onMounted, inject, useId } from 'vue';
import ComposerSendButton from '../composer/ComposerSendButton.vue';
import '../composer/composer-toolbar.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarInput } from '@myagentroam/mar-ui/input';
import { translate as t } from '../../service/locale-preference-service.js';
import { WORKBENCH_HTTP_KEY } from '../../service/workbench-http-service.js';

const props = defineProps<{
  projectId?: string;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const {
  data,
  draft,
  phase,
  seconds,
  stop,
  notice,
  delta,
  active,
  busy,
  changing,
  load,
  toggle,
  send
} = createMemoryAdjustment(
  props.request,
  props.projectId,
  inject(WORKBENCH_HTTP_KEY, undefined)?.authenticationSignal
);
const message = computed(() =>
  notice.value ? t('memory.' + notice.value, { ...delta.value, seconds: seconds.value }) : ''
);
const failed = computed(
  () => !!notice.value && !['updated', 'unchanged', 'stopped'].includes(notice.value)
);
const titleId = useId();
const switchId = useId();
const hintId = useId();
const inputId = useId();
const feedbackId = useId();
function onKey(event: KeyboardEvent) {
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.defaultPrevented
  )
    return;
  if (matchMedia('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  if (!event.repeat) void send();
}
const markdownLabels = computed(conversationMarkdownLabels);
onMounted(load);
</script>
<template>
  <section
    :class="
      projectId
        ? 'project-memory'
        : 'full mar-settings-page mar-settings-grouped-page memory-settings'
    "
    :aria-labelledby="titleId"
  >
    <p v-if="projectId" :id="titleId" class="mar-settings-group-help">
      {{
        t(
          !data || active
            ? 'memory.projectHint'
            : !data.systemEnabled
              ? 'memory.systemOff'
              : 'memory.projectDisabled'
        )
      }}
    </p>
    <header v-else class="mar-settings-heading">
      <h1 :id="titleId" class="mar-settings-page-title">{{ t('memory.title') }}</h1>
    </header>
    <div v-if="data && !projectId" class="memory-preference">
      <div>
        <label :for="switchId">{{ t('memory.personal') }}</label>
        <p :id="hintId" class="mar-settings-group-help">
          {{
            t(
              !data.systemEnabled
                ? 'memory.systemOff'
                : data.personalEnabled
                  ? 'memory.personalOn'
                  : 'memory.personalOff'
            )
          }}
        </p>
      </div>
      <MarSwitch
        :id="switchId"
        :aria-label="t('memory.personal')"
        :aria-describedby="hintId"
        :model-value="data.personalEnabled"
        :loading="changing"
        :disabled="busy || !data.systemEnabled"
        @change="toggle"
      />
    </div>
    <div v-if="active && data" class="memory-details">
      <h2 class="mar-settings-group-heading">{{ t('memory.summary') }}</h2>
      <div class="memory-body" :class="{ empty: !data.summary }">
        <RichMarkdownPreview
          v-if="data.summary"
          :content="data.summary"
          :labels="markdownLabels"
          read-only-preview
          images-as-text
        />
        <template v-else>{{ t(projectId ? 'memory.projectEmpty' : 'memory.empty') }}</template>
      </div>
      <form class="memory-request" @submit.prevent="send">
        <label class="memory-label" :for="inputId">{{ t('memory.adjust') }}</label>
        <MarInput
          :id="inputId"
          v-model="draft"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 8 }"
          :rows="2"
          :maxlength="4000"
          :placeholder="t('memory.placeholder')"
          :disabled="busy || changing"
          :aria-describedby="feedbackId"
          @keydown="onKey"
        />
        <div class="memory-actions mar-composer-toolbar">
          <span :id="feedbackId" :class="{ failed }"
            ><span role="status">{{ phase ? t('memory.' + phase) : message }}</span
            ><span v-if="phase" aria-hidden="true">
              · {{ t('memory.elapsed', { seconds }) }}</span
            ></span
          >
          <MarButton v-if="phase" link :disabled="phase === 'saving'" @click="stop">{{
            t('memory.stop')
          }}</MarButton>
          <!-- There is no running turn to steer in personal settings. -->
          <ComposerSendButton
            v-else
            class="mar-composer-action"
            :mobile-viewport="false"
            :can-steer="false"
            context-key="memory"
            :label="t('memory.send')"
            :submitting="busy"
            :disabled="changing || !draft.trim()"
            @send="send"
          />
        </div>
      </form>
    </div>
    <ManagementReadFailure
      v-else-if="!data && message"
      :message="message"
      :retrying="busy"
      @retry="load"
    />
    <div
      v-else-if="!data && busy"
      class="mar-page-loading-state"
      role="progressbar"
      :aria-label="t('common.loading')"
    >
      <MarBusyIndicator />
    </div>
    <div v-else-if="message" class="memory-feedback">
      <span role="status" :class="{ failed }">{{ message }}</span>
    </div>
  </section>
</template>
<style scoped>
.project-memory {
  display: grid;
  gap: 1rem;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.project-memory .memory-body {
  max-height: 38dvh;
}
.memory-settings {
  align-content: start;
}
.memory-details {
  border-block-start: 1px solid var(--mar-border-subtle);
  padding-block-start: 12px;
}
.memory-body {
  margin-block-start: 0.5rem;
  overflow-wrap: anywhere;
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  max-height: 49dvh;
  overflow: auto;
}
.memory-preference {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.25rem;
}
.memory-preference label {
  font-size: var(--mar-font-size-body);
}
.memory-request {
  margin-top: 1.75rem;
  padding: 0.45rem 0.5rem 0.35rem;
  border: 1px solid var(--mar-border-medium);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-surface-composer);
}
.memory-request:focus-within {
  border-color: var(--mar-ui-input-border-focus);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--mar-ui-input-border-focus) 14%, transparent);
}
.memory-label {
  position: absolute;
  clip-path: inset(50%);
  width: 1px;
  height: 1px;
  overflow: hidden;
  white-space: nowrap;
}
.memory-request :deep(.mar-ui-input) {
  box-shadow: none;
  background: transparent;
}
.memory-request :deep(textarea) {
  line-height: 1.55;
}
.memory-actions {
  justify-content: space-between;
  padding-inline: 0.45rem 0.25rem;
  gap: 0.75rem;
}
.memory-actions::before {
  content: none;
}
.memory-actions span,
.empty {
  color: var(--mar-text-secondary);
}
.memory-feedback {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-top: 1rem;
}
.memory-actions .failed,
.memory-actions .failed span,
.failed {
  color: var(--mar-color-danger-text);
}
</style>
