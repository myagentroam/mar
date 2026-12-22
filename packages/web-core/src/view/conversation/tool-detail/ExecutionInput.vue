<script setup lang="ts">
import '@myagentroam/mar-ui/code-syntax.css';
import { computed, shallowRef, watch } from 'vue';
import { commandInputPresentationSchema } from '@myagentroam/protocol';
import { renderExecutionInput, type InputPart } from './execution-input.js';
const props = defineProps<{ text: string; truncated: boolean; presentation?: unknown }>();
const inputParts = shallowRef<InputPart[]>([]);
const hints = computed(() => commandInputPresentationSchema.safeParse(props.presentation).data);
// Output snapshots can replace the whole item. Only a changed input needs new display work.
watch(
  [() => props.text, () => props.truncated, () => JSON.stringify(hints.value)],
  async ([text, truncated], _, onCleanup) => {
    inputParts.value = [];
    if (!text || truncated || !hints.value) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    const rendered = await renderExecutionInput(text, hints.value);
    if (active) inputParts.value = rendered;
  },
  { immediate: true }
);
</script>
<template>
  <span v-if="inputParts.length" class="execution-highlight mar-code-syntax hljs">
    <template v-for="(part, index) in inputParts" :key="index">
      <span v-if="part.html" v-html="part.html" />
      <span v-else-if="part.heredoc" class="hljs-string">{{ part.text }}</span>
      <template v-else>{{ part.text }}</template>
    </template>
  </span>
  <template v-else>{{ text }}</template>
</template>
<style scoped>
.execution-highlight.mar-code-syntax.hljs {
  background: transparent;
  color: inherit;
}
</style>
