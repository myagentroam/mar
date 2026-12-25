<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service';

const keyword = defineModel<string>({ required: true });
defineProps<{ readonly writable: boolean; readonly loading: boolean; readonly writing: boolean }>();
const emit = defineEmits<{ refresh: []; create: [] }>();
</script>
<template>
  <div class="secret-heading">
    <label class="mar-filter-field"
      ><span>{{ translate('generated.environmentSecretManager.secretName') }}</span
      ><MarInput
        v-model="keyword"
        clearable
        :placeholder="translate('generated.environmentSecretManager.enterASecretName')"
        :clear-icon="marIcon('clear-input')"
    /></label>
  </div>
  <div class="secret-toolbar">
    <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="emit('refresh')">{{
      translate('generated.environmentSecretManager.refresh')
    }}</MarButton>
    <MarButton
      v-if="writable"
      type="primary"
      :icon="marIcon('plus')"
      :disabled="writing"
      @click="emit('create')"
      >{{ translate('generated.environmentSecretManager.addSecret') }}</MarButton
    >
  </div>
</template>
<style scoped>
.secret-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0 8px;
}
.secret-heading .mar-filter-field {
  min-width: 0;
  flex-wrap: wrap;
  white-space: normal;
  overflow-wrap: anywhere;
}
.secret-heading .mar-ui-input {
  flex: 1 1 12rem;
  min-width: 0;
  width: 240px;
}
.secret-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  margin-bottom: 8px;
}
.secret-toolbar > .mar-ui-button + .mar-ui-button {
  margin-inline-start: 0;
}
</style>
