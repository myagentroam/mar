<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
defineProps<{ path: string }>();
const emit = defineEmits<{ source: [path: string]; external: [path: string] }>();
</script>
<template>
  <MarButton
    class="mar-icon-action"
    text
    circle
    v-tooltip="translate('htmlPreview.source')"
    :aria-label="translate('htmlPreview.source')"
    @click="emit('source', path)"
    ><MarIcon name="document"
  /></MarButton>
  <MarButton
    class="mar-icon-action"
    text
    circle
    v-tooltip="translate('htmlPreview.external')"
    :aria-label="translate('htmlPreview.external')"
    @click="emit('external', path)"
    ><MarIcon name="external-link"
  /></MarButton>
</template>
