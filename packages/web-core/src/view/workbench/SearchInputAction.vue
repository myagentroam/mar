<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';

// Keep input focus and submission with the owning form; only compose the suffix here.
defineOptions({ inheritAttrs: false });
defineProps<{
  label: string;
  icon?: 'search' | 'refresh';
  loading: boolean;
  disabled?: boolean;
  nativeType?: 'button' | 'submit';
}>();
</script>

<template>
  <span class="directory-search-divider" aria-hidden="true" />
  <MarButton
    v-bind="$attrs"
    v-tooltip="label"
    class="directory-search-action mar-icon-action mar-icon-action--inline mar-workbench-action"
    :aria-label="label"
    :native-type="nativeType ?? 'button'"
    :disabled="disabled"
    :aria-busy="loading || undefined"
    :loading="loading"
    :icon="marIcon(icon ?? 'refresh')"
    text
  />
</template>
