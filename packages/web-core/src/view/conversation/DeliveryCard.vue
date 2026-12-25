<script setup lang="ts">
/** Presentation only. The owner of each resource supplies its identity and authorized actions. */
import { MarButton } from '@myagentroam/mar-ui/button';
defineEmits<{ preview: [] }>();
defineProps<{ previewable?: boolean; title?: string; description?: string | undefined }>();
</script>
<template>
  <section class="artifact">
    <slot name="rows"
      ><div class="single">
        <div class="identity">
          <slot name="icon" />
          <span class="summary">
            <span class="kind"><slot name="kind" /></span>
            <MarButton v-if="previewable" link class="delivery-title" @click="$emit('preview')"
              ><strong>{{ title }}</strong></MarButton
            >
            <strong v-else>{{ title }}</strong>
            <span v-if="description" class="description" :title="description">{{
              description
            }}</span>
          </span>
        </div>
        <div class="delivery-actions"><slot /></div></div
    ></slot>
  </section>
</template>
<style scoped>
.artifact :deep(.delivery-title) {
  --mar-ui-button-fg: var(--mar-text-primary);
  --mar-ui-button-hover-fg: var(--mar-link-text);
  --mar-ui-button-active-fg: var(--mar-link-hover);
  justify-self: start;
  min-inline-size: 0;
  max-inline-size: 100%;
  font: inherit;
  text-align: start;
  white-space: normal;
  text-decoration: none;
}
.artifact :deep(.delivery-title:focus-visible) {
  color: var(--mar-link-text);
}
.single,
.delivery-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.single {
  padding: 12px 16px;
}
.artifact {
  border: 1px solid var(--mar-conversation-border);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-conversation-surface);
}
.artifact :slotted(.artifact-icon) {
  flex: none;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: var(--mar-conversation-process);
  color: var(--mar-reply-emphasis);
  font-size: 1.5rem;
}
.identity {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1 1 15rem;
  min-inline-size: 0;
  color: var(--mar-text-primary);
}
.summary {
  display: grid;
  min-inline-size: 0;
  gap: 2px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.kind,
.description {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
.description {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.delivery-actions {
  margin-inline-start: auto;
  justify-content: flex-end;
}
.delivery-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
</style>
