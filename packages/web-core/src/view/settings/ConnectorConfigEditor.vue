<script setup lang="ts">
import { computed, watch } from 'vue';
import { MarFormItem } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import type { ConnectorConfigSchema, ConnectorField } from '@myagentroam/protocol';

import { translate } from '../../service/locale-preference-service';
import NetworkProxyField from './NetworkProxyField.vue';
import type { NetworkProxySelection } from '../../model/network-proxy-selection';
import type { ResourceOwnership } from '@myagentroam/protocol';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  ownership?: ResourceOwnership | null | undefined;
  ownershipLabel?: ((ownership: ResourceOwnership) => string) | undefined;
  selections: Record<string, NetworkProxySelection>;
  schema: ConnectorConfigSchema | undefined;
  modelValue: Record<string, string | boolean | null>;
  configured?: Readonly<Record<string, boolean>> | undefined;
  requiredFields?: readonly string[] | undefined;
  credentials?: readonly { readonly id: string; readonly name: string }[] | undefined;
  custom?: boolean;
  disabled?: boolean | undefined;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: Record<string, string | boolean | null>];
  'branch-change': [];
  proxy: [string, NetworkProxySelection];
}>();

const branches = computed(() => props.schema?.oneOf ?? []);
const branchIndex = computed(() => {
  if (branches.value.length === 0) return -1;
  const index = branches.value.findIndex((branch) =>
    Object.entries(branch.properties).every(
      ([key, field]) => field.const === undefined || props.modelValue[key] === field.const
    )
  );
  return index < 0 ? 0 : index;
});
const currentBranch = computed(() =>
  branchIndex.value < 0 ? undefined : branches.value[branchIndex.value]
);
const fields = computed(() => {
  const entries = Object.entries(currentBranch.value?.properties ?? props.schema?.properties ?? {});
  return entries.filter(([, field]) => field.const === undefined);
});
const branchOptions = computed(() =>
  branches.value.map((branch, index) => {
    const discriminators = Object.entries(branch.properties).filter(
      ([, field]) => field.const !== undefined
    );
    const provider = discriminators.find(([key]) => key === 'provider')?.[1].const;
    const authType = discriminators.find(([key]) => key === 'authType')?.[1].const;
    const label =
      provider === 'OPENAI' && authType !== undefined
        ? `OPENAI_${authType}`
        : (provider ?? discriminators[0]?.[1].const ?? String(index));
    const value = String(index);
    return { index, value, label, field: discriminators[0]?.[1] };
  })
);
const branchLabel = computed(() => {
  const field = branchOptions.value[0]?.field;
  return props.custom && field
    ? fieldLabel(field)
    : translate('marAgentModels.connectorConfigurationType');
});
const selectedBranch = computed(() => String(branchIndex.value));

function initialValues(schema: Pick<ConnectorConfigSchema, 'properties' | 'required'>) {
  const defaults: Record<string, string | boolean> = {};
  for (const [key, field] of Object.entries(schema.properties ?? {})) {
    if (field.writeOnly) continue;
    if (field.const !== undefined) defaults[key] = field.const;
    else if (field.default !== undefined) defaults[key] = field.default;
    else if (field.type === 'boolean' && schema.required?.includes(key)) defaults[key] = false;
  }
  return defaults;
}

watch(
  () => props.schema,
  (schema) => {
    if (!schema) return;
    const defaults = initialValues(currentBranch.value ?? schema);
    if (Object.keys(defaults).some((key) => !Object.hasOwn(props.modelValue, key)))
      emit('update:modelValue', { ...defaults, ...props.modelValue });
  },
  { immediate: true }
);

function update(key: string, value: string | boolean): void {
  emit('update:modelValue', { ...props.modelValue, [key]: value });
}

function changeBranch(indexText: string): void {
  const branch = branches.value[Number(indexText)];
  if (branch === undefined) return;
  emit('update:modelValue', initialValues(branch));
  emit('branch-change');
}

function fieldLabel(field: ConnectorField): string {
  if (!props.custom && field.format === 'socks5-url') return translate('marAgentModels.codexProxy');
  return props.custom ? field['x-labelKey'] : translate(field['x-labelKey']);
}

function optionLabel(value: string): string {
  const key = `connectors.options.${value}`;
  const label = translate(key);
  return label === key ? value : label;
}

function fieldPlaceholder(key: string, field: ConnectorField): string {
  if (field.writeOnly && props.configured?.[key]) return translate('marAgentModels.keyHint');
  if (field.format === 'codex-credential')
    return translate('marAgentModels.connectorCredentialSelect');
  return '';
}
</script>

<template>
  <template v-if="branches.length > 1">
    <MarFormItem :label="branchLabel">
      <MarSelect
        :model-value="selectedBranch"
        :disabled="disabled"
        :clear-icon="marIcon('clear-input')"
        :suffix-icon="marIcon('chevron-down')"
        @update:model-value="changeBranch"
      >
        <MarOption
          v-for="option in branchOptions"
          :key="option.index"
          :label="custom ? option.label : optionLabel(option.label)"
          :value="String(option.index)"
        />
      </MarSelect>
    </MarFormItem>
  </template>
  <MarFormItem
    v-for="[key, field] in fields"
    :key="key"
    :label="fieldLabel(field)"
    :prop="`config.${key}`"
  >
    <MarSwitch
      v-if="field.type === 'boolean'"
      :model-value="typeof modelValue[key] === 'boolean' ? modelValue[key] : false"
      :disabled="disabled"
      @update:model-value="update(key, $event)"
    />
    <MarSelect
      v-else-if="field.format === 'codex-credential'"
      :model-value="typeof modelValue[key] === 'string' ? modelValue[key] : ''"
      :disabled="disabled"
      :placeholder="fieldPlaceholder(key, field)"
      :clear-icon="marIcon('clear-input')"
      :suffix-icon="marIcon('chevron-down')"
      @update:model-value="update(key, $event)"
    >
      <MarOption
        v-for="credential in credentials ?? []"
        :key="credential.id"
        :label="credential.name"
        :value="credential.id"
      />
    </MarSelect>
    <!-- Never expose write-only values as select options. -->
    <MarSelect
      v-else-if="!field.writeOnly && field.enum !== undefined"
      :model-value="typeof modelValue[key] === 'string' ? modelValue[key] : ''"
      :disabled="disabled"
      :clear-icon="marIcon('clear-input')"
      :suffix-icon="marIcon('chevron-down')"
      @update:model-value="update(key, $event)"
    >
      <MarOption
        v-for="value in field.enum"
        :key="value"
        :label="custom ? value : optionLabel(value)"
        :value="value"
      />
    </MarSelect>
    <NetworkProxyField
      v-else-if="field.format === 'socks5-url'"
      :request="request"
      :ownership="ownership"
      :ownership-label="ownershipLabel"
      :label="fieldLabel(field)"
      :model-value="selections[key] ?? { kind: 'DIRECT' }"
      :required="!!requiredFields?.includes(key)"
      :max-length="field.maxLength"
      :disabled="disabled"
      @update:model-value="emit('proxy', key, $event)"
    />
    <MarInput
      v-else
      :model-value="typeof modelValue[key] === 'string' ? modelValue[key] : ''"
      :type="field.writeOnly ? 'password' : 'text'"
      :disabled="disabled"
      :autocomplete="field.writeOnly ? 'new-password' : 'off'"
      :placeholder="fieldPlaceholder(key, field)"
      :show-password="!!field.writeOnly"
      :password-toggle-label="translate('marAgentModels.showPassword')"
      @update:model-value="update(key, $event)"
    >
      <template #password-icon="{ visible }"
        ><MarIcon :name="visible ? 'view' : 'view-off'"
      /></template>
    </MarInput>
  </MarFormItem>
</template>
