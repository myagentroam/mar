<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, useId } from 'vue';
import ComposerSendButton from '../composer/ComposerSendButton.vue';
import '../composer/composer-toolbar.css';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { translate as t } from '../../service/locale-preference-service.js';
import { ApiError } from '../../util/api-error.js';

const props = defineProps<{ request: <T>(path: string, init?: RequestInit) => Promise<T> }>();
type Snapshot = { revision: number; summary: string };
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
const data = ref<Snapshot>();
const draft = ref('');
const busy = ref(false);
const message = ref('');
const failed = ref(false);
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
async function load() {
  busy.value = true;
  try {
    data.value = await props.request<Snapshot>('/api/memory', { signal: lifetime.signal });
    message.value = '';
    failed.value = false;
  } catch {
    data.value = undefined;
    failed.value = true;
    message.value = t('memory.loadError');
  } finally {
    busy.value = false;
  }
}
onMounted(load);
async function send() {
  if (!data.value || busy.value || !draft.value.trim()) return;
  busy.value = true;
  failed.value = false;
  message.value = '';
  const revision = data.value.revision;
  try {
    data.value = await props.request<Snapshot>('/api/memory', {
      method: 'POST',
      signal: lifetime.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, request: draft.value.trim() })
    });
    draft.value = '';
    message.value = t(data.value.revision === revision ? 'memory.unchanged' : 'memory.updated');
  } catch (error) {
    const code = error instanceof ApiError ? error.code : '';
    if (code === 'MEMORY_CONFLICT') {
      await load();
      if (!data.value) return;
      message.value = t('memory.conflict');
    } else
      message.value = t(
        code === 'MEMORY_UNAVAILABLE'
          ? 'memory.unavailable'
          : code === 'MEMORY_DISABLED'
            ? 'memory.disabled'
            : code === 'MEMORY_MODEL_FORBIDDEN'
              ? 'memory.forbidden'
              : 'memory.error'
      );
    failed.value = true;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="full memory-settings">
    <div class="memory-column">
      <h2>{{ t('memory.summary') }}</h2>
      <div v-if="data" class="memory-body" :class="{ empty: !data.summary }">
        <p v-for="(paragraph, i) in (data.summary || t('memory.empty')).split(/\n{2,}/u)" :key="i">
          {{ paragraph }}
        </p>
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
          :disabled="busy || !data"
          :aria-describedby="feedbackId"
          @keydown="onKey"
        />
        <div class="memory-actions mar-composer-toolbar">
          <span :id="feedbackId" role="status" :class="{ failed }">{{ message }}</span>
          <MarButton
            v-if="!data && !busy"
            circle
            icon="refresh"
            :aria-label="t('memory.retry')"
            @click="load"
          />
          <!-- There is no running turn to steer in personal settings. -->
          <ComposerSendButton
            v-else
            class="mar-composer-action"
            :mobile-viewport="false"
            :can-steer="false"
            context-key="memory"
            :label="t('memory.send')"
            :submitting="busy"
            :disabled="!data || !draft.trim()"
            @send="send"
          />
        </div>
      </form>
    </div>
  </section>
</template>
<style scoped>
.memory-column {
  width: min(100%, 46rem);
  margin: clamp(1rem, 5vh, 4rem) auto 0;
  min-width: 0;
}
.memory-column h2 {
  font-size: 1.25rem;
  line-height: 1.4;
  font-weight: 600;
  margin: 0 0 1.25rem;
}
.memory-body {
  overflow-wrap: anywhere;
  font-size: 1rem;
  line-height: 1.8;
  max-height: 49dvh;
  overflow: auto;
}
.memory-body p {
  white-space: pre-wrap;
  margin: 0;
}
.memory-body p + p {
  margin-top: 0.85rem;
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
  font-size: 1rem;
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
.memory-actions .failed {
  color: var(--mar-color-danger-text);
}
</style>
