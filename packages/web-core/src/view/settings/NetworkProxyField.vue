<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import type { NetworkProxyOption, ResourceOwnership } from '@myagentroam/protocol';
import { listNetworkProxyOptions } from '../../service/network-proxy-service.js';
import type { NetworkProxySelection } from '../../model/network-proxy-selection.js';
import { translate } from '../../service/locale-preference-service.js';
import { socks5InputProps } from '../../util/socks5-input.js';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  ownership?: ResourceOwnership | null | undefined;
  modelValue: NetworkProxySelection;
  required?: boolean;
  label?: string;
  disabled?: boolean | undefined;
  maxLength?: number | undefined;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: NetworkProxySelection];
}>();

const options = ref<NetworkProxyOption[]>([]);
const loading = ref(false);
const failed = ref(false);
const retry = ref(0);
const selected = computed(() =>
  props.modelValue.kind === 'RESOURCE' ? props.modelValue.reference : undefined
);
const warning = computed(() =>
  selected.value && selected.value.status !== 'AVAILABLE'
    ? translate('errors.NETWORK_PROXY_' + selected.value.status)
    : ''
);
watch(
  [() => props.modelValue.kind, () => props.ownership, retry],
  async ([mode, owner], _, onCleanup) => {
    options.value = [];
    failed.value = false;
    loading.value = false;
    if (mode !== 'RESOURCE' || owner === null) return;
    let current = true;
    onCleanup(() => {
      current = false;
    });
    loading.value = true;
    try {
      const items = await listNetworkProxyOptions(props.request, owner);
      if (current) options.value = items;
    } catch {
      if (current) failed.value = true;
    } finally {
      if (current) loading.value = false;
    }
  },
  { immediate: true }
);
function changeMode(value: string) {
  if (value === props.modelValue.kind) return;
  if (value === 'RESOURCE')
    emit('update:modelValue', { kind: 'RESOURCE', reference: { id: '', status: 'AVAILABLE' } });
  else
    emit(
      'update:modelValue',
      value === 'INLINE' ? { kind: 'INLINE', socks5Url: '' } : { kind: 'DIRECT' }
    );
}
function select(id: string) {
  const item = options.value.find((o) => o.id === id);
  if (item)
    emit('update:modelValue', {
      kind: 'RESOURCE',
      reference: { id: item.id, name: item.name, status: 'AVAILABLE' }
    });
}
function optionLabel(item: NetworkProxyOption) {
  return (
    item.name +
    ' · ' +
    (item.ownership.ownerType === 'PERSONAL'
      ? translate('networkProxyManagement.personalOwner')
      : translate('networkProxyManagement.organizationFallback', {
          id: item.ownership.ownerOrganizationId
        }))
  );
}
</script>
<template>
  <div class="network-proxy-field">
    <MarSelect
      :model-value="modelValue.kind"
      :aria-label="translate('marAgentModels.networkProxyMode')"
      :disabled="disabled"
      @update:model-value="changeMode"
    >
      <MarOption
        :disabled="required"
        :label="translate('marAgentModels.networkProxyDirect')"
        value="DIRECT"
      />
      <MarOption :label="translate('networkProxyManagement.useResource')" value="RESOURCE" />
      <MarOption :label="translate('marAgentModels.networkProxyCustom')" value="INLINE" />
    </MarSelect>
    <MarInput
      v-if="modelValue.kind === 'INLINE'"
      v-bind="socks5InputProps(maxLength)"
      :model-value="modelValue.socks5Url"
      :disabled="disabled"
      :aria-label="label ?? translate('marAgentModels.codexProxy')"
      @update:model-value="emit('update:modelValue', { kind: 'INLINE', socks5Url: String($event) })"
    />
    <template v-if="selected">
      <MarSelect
        :model-value="selected.id"
        :aria-label="translate('networkProxyManagement.title')"
        :placeholder="translate('networkProxyManagement.pick')"
        filterable
        :loading="loading"
        :disabled="disabled || ownership === null"
        @update:model-value="select"
      >
        <MarOption
          v-if="selected.id && !options.some((o) => o.id === selected?.id)"
          :value="selected.id"
          :label="selected.name ?? translate('networkProxyManagement.unavailable')"
          disabled
        />
        <MarOption
          v-for="item in options"
          :key="item.id"
          :label="optionLabel(item)"
          :value="item.id"
        />
      </MarSelect>
      <p v-if="ownership === null" class="mar-form-hint">
        {{ translate('marAgentModels.networkProxyOwnerRequired') }}
      </p>
      <p v-else-if="failed" class="mar-form-hint" role="alert">
        {{ translate('marAgentModels.networkProxyOptionsLoadFailed') }}
        <MarButton link @click="retry++">{{ translate('networkProxyManagement.retry') }}</MarButton>
      </p>
      <p v-if="warning" class="proxy-warning" role="alert">{{ warning }}</p>
    </template>
  </div>
</template>
<style scoped>
.network-proxy-field {
  display: grid;
  width: 100%;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.proxy-warning {
  margin: 0;
  color: var(--mar-color-danger-text);
  line-height: 1.5;
}
</style>
