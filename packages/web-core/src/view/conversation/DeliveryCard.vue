<script setup lang="ts">
/** Presentation only. The owner of each resource supplies its identity and authorized actions. */
import { useId } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
defineEmits<{ preview: [event: MouseEvent] }>();
defineProps<{
  previewable?: boolean;
  title: string;
  hint?: string | undefined;
  description?: string | undefined;
}>();
const kindId = useId();
const descriptionId = useId();
</script>
<template>
  <section class="artifact">
    <component
      :is="previewable ? MarButton : 'div'"
      :link="previewable || undefined"
      :aria-label="previewable ? title : undefined"
      :aria-describedby="
        previewable && $slots.kind
          ? description
            ? `${kindId} ${descriptionId}`
            : kindId
          : undefined
      "
      :aria-description="previewable && !$slots.kind ? hint || description : undefined"
      v-tooltip="hint || ''"
      class="identity"
      @click="previewable && $emit('preview', $event)"
    >
      <span class="identity-content">
        <slot name="icon" />
        <span class="summary">
          <span v-if="$slots.kind" :id="kindId" class="kind"><slot name="kind" /></span>
          <strong>{{ title }}</strong>
          <span
            v-if="description"
            :id="descriptionId"
            class="description"
            v-tooltip="{ content: hint ? '' : description, overflowOnly: true }"
            >{{ description }}</span
          >
        </span>
      </span>
    </component>
    <div class="delivery-actions"><slot /></div>
  </section>
</template>
<style scoped>
.artifact .identity {
  --mar-ui-button-fg: var(--mar-text-primary);
  --mar-ui-button-hover-fg: var(--mar-ui-button-fg);
  --mar-ui-button-active-fg: var(--mar-ui-button-fg);
  flex: 1 1 15rem;
  min-inline-size: 0;
  justify-content: flex-start;
  font: inherit;
  text-align: start;
  white-space: normal;
  text-decoration: none;
}
.identity-content {
  display: flex;
  align-items: center;
  gap: 12px;
}
.artifact,
.delivery-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.artifact {
  box-sizing: border-box;
  inline-size: 100%;
  padding: 12px 16px;
  color: var(--mar-text-primary);
  border: 1px solid var(--mar-conversation-border);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-conversation-surface);
}
@media (hover: hover) {
  .artifact:hover:has(> button.identity) {
    background: var(--mar-fill-row-hover);
  }
}
.artifact:has(> button.identity:active) {
  background: linear-gradient(var(--mar-action-hover-overlay) 0 0), var(--mar-fill-row-hover);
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
.artifact.file-delivery {
  flex-wrap: nowrap;
}
.file-delivery .delivery-actions {
  flex: none;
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
