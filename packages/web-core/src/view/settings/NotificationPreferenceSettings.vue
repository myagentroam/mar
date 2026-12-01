<script setup lang="ts">
import { type NotificationPreferences, notificationPreferencesSchema } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { onMounted, onUnmounted, ref, useId } from 'vue';
import { translate as t } from '../../service/locale-preference-service.js';
import type { WorkbenchHttpService } from '../../service/workbench-http-service.js';
import { errorMessage } from '../../util/error-presentation.js';

const props = defineProps<{
  readonly request: WorkbenchHttpService['request'];
}>();
const path = '/api/notifications/preferences';
const channels = ['inApp', 'email', 'push'] as const;
type Channel = (typeof channels)[number];
const channel = ref<Channel>();
const channelId = useId();
const loading = ref(true);
const saving = ref(false);
const savedFeedback = ref(false);
const error = ref('');
const lifetime = new AbortController();
onMounted(load);
onUnmounted(() => lifetime.abort());

function channelFor(preferences: NotificationPreferences): Channel {
  return preferences.email ? 'email' : preferences.push ? 'push' : 'inApp';
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const result = notificationPreferencesSchema.parse(
      await props.request(path, { signal: lifetime.signal })
    );
    channel.value = channelFor(result);
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

async function select(next: Channel): Promise<void> {
  const previous = channel.value;
  if (previous === undefined || next === previous || saving.value) return;
  channel.value = next;
  saving.value = true;
  error.value = '';
  savedFeedback.value = false;
  try {
    const result = notificationPreferencesSchema.parse(
      await props.request(path, {
        method: 'PUT',
        body: JSON.stringify({ email: next === 'email', push: next === 'push' }),
        signal: lifetime.signal
      })
    );
    channel.value = channelFor(result);
    savedFeedback.value = true;
  } catch (cause) {
    if (!lifetime.signal.aborted) {
      channel.value = previous;
      error.value = errorMessage(cause);
    }
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="notification-preference">
    <p v-if="loading" role="status">{{ t('workbenchNotificationCenter.preferences.loading') }}</p>
    <div v-else-if="channel" class="notification-preference-field">
      <label :for="channelId">{{ t('workbenchNotificationCenter.preferences.channel') }}</label>
      <MarSelect
        :id="channelId"
        class="notification-preference-select"
        :model-value="channel"
        :loading="saving"
        @update:model-value="select"
      >
        <MarOption
          v-for="option in channels"
          :key="option"
          :value="option"
          :label="t(`workbenchNotificationCenter.preferences.${option}`)"
        />
      </MarSelect>
    </div>
    <p class="notification-preference-feedback" role="status">
      <span v-if="savedFeedback">{{ t('workbenchNotificationCenter.preferences.saved') }}</span>
    </p>
    <p v-if="error" class="notification-preference-error" role="alert">{{ error }}</p>
    <MarButton v-if="!loading && !channel" icon="refresh" @click="load">
      {{ t('workbenchNotificationCenter.preferences.retry') }}
    </MarButton>
  </div>
</template>

<style scoped>
.notification-preference {
  max-inline-size: 34rem;
  padding-block: 0.875rem;
  border-block-end: 1px solid var(--mar-border-subtle);
}
.notification-preference-field {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
}
.notification-preference-field > .notification-preference-select {
  inline-size: fit-content;
  max-inline-size: 100%;
}
.notification-preference-feedback {
  margin: 0;
  color: var(--mar-text-secondary);
}
.notification-preference-feedback > span {
  display: block;
  padding-block-start: 0.375rem;
}
.notification-preference-error {
  margin-block: 0.375rem 0;
}
</style>
