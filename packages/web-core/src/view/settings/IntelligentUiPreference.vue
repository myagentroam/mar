<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import {
  readIntelligentUiPreference,
  saveIntelligentUiPreference
} from '../../service/intelligent-ui-preference-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import type { WorkbenchHttpService } from '../../service/workbench-http-service.js';

const props = defineProps<{ request: WorkbenchHttpService['request'] }>();
const id = useId();
const lifetime = new AbortController();
const enabled = ref<boolean>();
const busy = ref(false);
const failure = ref<'loadFailed' | 'saveFailed'>();

async function load() {
  busy.value = true;
  failure.value = undefined;
  try {
    const value = await readIntelligentUiPreference(props.request, lifetime.signal);
    if (!lifetime.signal.aborted) enabled.value = value;
  } catch {
    if (!lifetime.signal.aborted) failure.value = 'loadFailed';
  } finally {
    busy.value = false;
  }
}

async function save(value: boolean) {
  if (enabled.value === undefined || busy.value) return;
  busy.value = true;
  failure.value = undefined;
  try {
    await saveIntelligentUiPreference(props.request, value);
    if (!lifetime.signal.aborted) enabled.value = value;
  } catch {
    if (!lifetime.signal.aborted) failure.value = 'saveFailed';
  } finally {
    busy.value = false;
  }
}

onMounted(load);
onBeforeUnmount(() => lifetime.abort());
</script>

<template>
  <div class="mar-settings-option-row">
    <label :id="`${id}-label`" :for="id">{{ t('settings.intelligentUi') }}</label>
    <MarSelect
      :id="id"
      :model-value="enabled"
      :disabled="busy || enabled === undefined"
      :loading="busy"
      :aria-labelledby="`${id}-label`"
      :aria-describedby="`${id}-help`"
      @update:model-value="save"
    >
      <MarOption :label="t('settings.intelligentUiOff')" :value="false" />
      <MarOption :label="t('settings.intelligentUiOn')" :value="true" />
    </MarSelect>
  </div>
  <p :id="`${id}-help`" class="mar-settings-group-help">{{ t('settings.intelligentUiHelp') }}</p>
  <p v-if="failure" role="alert">
    {{
      t(
        failure === 'loadFailed'
          ? 'settings.intelligentUiLoadFailed'
          : 'settings.intelligentUiSaveFailed'
      )
    }}
    <MarButton v-if="failure === 'loadFailed'" link @click="load">{{
      t('settings.intelligentUiRetry')
    }}</MarButton>
  </p>
</template>
