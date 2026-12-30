<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
// Presents a bounded preview of the saved snapshot; it never changes it or reads its source.
import { computed, ref } from 'vue';
import type { ComposerReference } from '@myagentroam/protocol';
import {
  composerReferenceDescription,
  composerReferencePreview
} from '../../util/composer-reference.js';
import { translate } from '../../service/locale-preference-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = defineProps<{
  readonly reference: Extract<ComposerReference, { type: 'quote' }>;
  readonly hideNote?: boolean;
  readonly collapsible?: boolean;
}>();
const expanded = ref(false);
const preview = computed(() => composerReferencePreview(props.reference.text));
const long = computed(() => preview.value.length > 400 || preview.value.split('\n').length > 8);
</script>

<template>
  <blockquote class="quote-excerpt">
    <div class="quote-excerpt-source">
      <span class="quote-excerpt-icon"><MarIcon name="quote" /></span>
      <span>{{ composerReferenceDescription(reference) }}</span>
    </div>
    <div class="quote-excerpt-text" :class="{ collapsed: collapsible && long && !expanded }">
      {{ preview }}
    </div>
    <MarButton
      v-if="collapsible && long"
      link
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      {{ translate(expanded ? 'composer.collapseQuote' : 'composer.expandQuote') }}
    </MarButton>
    <div v-if="!hideNote && 'note' in reference && reference.note" class="quote-excerpt-note">
      <strong>{{ translate('composer.quoteNoteLabel') }}</strong> {{ reference.note }}
    </div>
  </blockquote>
</template>

<style scoped>
.quote-excerpt {
  min-width: 0;
  margin: 0;
  padding: 0.35rem 0 0.35rem 0.7rem;
  border-left: 2px solid var(--mar-border-strong);
}
.quote-excerpt-source {
  display: flex;
  align-items: flex-start;
  gap: 0.35rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.quote-excerpt-icon {
  display: grid;
  flex: none;
  block-size: 1lh;
  place-items: center;
}
.quote-excerpt-note {
  margin-top: 0.5rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--mar-text-primary);
}
.quote-excerpt-note strong {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  margin-right: 0.3rem;
}
.quote-excerpt-text {
  margin-top: 0.35rem;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.quote-excerpt-text.collapsed {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 8;
  overflow: hidden;
}
</style>
