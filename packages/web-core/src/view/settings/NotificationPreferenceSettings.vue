<script setup lang="ts">
import { type NotificationPreferences, notificationPreferencesSchema } from '@myagentroam/protocol';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarForm, MarFormItem, type FormRules } from '@myagentroam/mar-ui/form';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { translate as t } from '../../service/locale-preference-service.js';
import type { WorkbenchHttpService } from '../../service/workbench-http-service.js';
import { errorMessage } from '../../util/error-presentation.js';

const props = defineProps<{
  readonly request: WorkbenchHttpService['request'];
}>();
const path = '/api/notifications/preferences';
const form = ref<InstanceType<typeof MarForm>>();
const rules = {
  email: [{ type: 'boolean', required: true }],
  push: [{ type: 'boolean', required: true }]
} satisfies FormRules<NotificationPreferences>;
const saved = ref<NotificationPreferences>();
const draft = ref<NotificationPreferences>();
const loading = ref(true);
const saving = ref(false);
const savedFeedback = ref(false);
const error = ref('');
const dirty = computed(
  () => draft.value?.email !== saved.value?.email || draft.value?.push !== saved.value?.push
);
const lifetime = new AbortController();
onMounted(load);
onUnmounted(() => lifetime.abort());

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const result = notificationPreferencesSchema.parse(
      await props.request(path, { signal: lifetime.signal })
    );
    saved.value = result;
    draft.value = { ...result };
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  if (!dirty.value || saving.value || draft.value === undefined || form.value === undefined) return;
  saving.value = true;
  error.value = '';
  savedFeedback.value = false;
  try {
    if (!(await form.value.validate().catch(() => false)) || lifetime.signal.aborted) return;
    const result = notificationPreferencesSchema.parse(
      await props.request(path, {
        method: 'PUT',
        body: JSON.stringify(draft.value),
        signal: lifetime.signal
      })
    );
    saved.value = result;
    draft.value = { ...result };
    savedFeedback.value = true;
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = errorMessage(cause);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <p v-if="loading" role="status">{{ t('workbenchNotificationCenter.preferences.loading') }}</p>
  <MarForm v-else-if="draft" ref="form" :model="draft" :rules="rules" @submit.prevent="save">
    <fieldset
      :disabled="saving"
      class="notification-preference-options"
      @change="savedFeedback = false"
    >
      <legend>{{ t('workbenchNotificationCenter.preferences.channels') }}</legend>
      <MarFormItem prop="email" class="notification-preference-option">
        <MarCheckbox v-model="draft.email" name="email" :disabled="saving">
          {{ t('workbenchNotificationCenter.preferences.email') }}
        </MarCheckbox>
      </MarFormItem>
      <MarFormItem prop="push" class="notification-preference-option">
        <MarCheckbox v-model="draft.push" name="push" :disabled="saving">
          {{ t('workbenchNotificationCenter.preferences.push') }}
        </MarCheckbox>
      </MarFormItem>
    </fieldset>
    <MarButton native-type="submit" :disabled="!dirty" :loading="saving">
      {{ t('workbenchNotificationCenter.preferences.save') }}
    </MarButton>
    <p v-if="savedFeedback" role="status">
      {{ t('workbenchNotificationCenter.preferences.saved') }}
    </p>
  </MarForm>
  <p v-if="error" role="alert">{{ error }}</p>
  <MarButton v-if="!loading && !draft" icon="refresh" @click="load">
    {{ t('workbenchNotificationCenter.preferences.retry') }}
  </MarButton>
</template>

<style scoped>
.notification-preference-option {
  margin: 0;
}
.notification-preference-options {
  display: grid;
  justify-items: start;
  min-inline-size: 0;
  margin: 0 0 0.75rem;
  padding: 0.25rem 0 0;
  border: 0;
}
</style>
