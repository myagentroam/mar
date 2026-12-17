<script setup lang="ts">
import { computed, inject, watchEffect } from 'vue';
import RichMarkdownPreview from '@myagentroam/markdown-preview/rich';
import { readStandaloneFencePreview } from '../../service/standalone-fence-preview.js';
import { translate } from '../../service/locale-preference-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { themePreferenceService } from '../../service/theme-preference-service.js';
import { TOOLTIP_SERVICE_KEY } from '../../service/tooltip-service.js';
import { conversationMarkdownLabels } from './conversation-markdown-labels.js';

// The page owns the tab's snapshot; the Markdown renderer still owns sanitization and execution.
const snapshot = readStandaloneFencePreview();
const theme = themePreferenceService();
const tooltips = inject(TOOLTIP_SERVICE_KEY, undefined);
const chartPaletteKey = computed(
  () => theme.customThemes.value.find(({ id }) => id === theme.theme.value)?.source
);
const labels = computed(conversationMarkdownLabels);
const title = computed(() =>
  snapshot?.kind === 'mermaid'
    ? labels.value.diagramPreview
    : translate('generated.conversationTimeline.reactFencePreview')
);
const content = snapshot ? fenceContent(snapshot.source, snapshot.kind) : '';
watchEffect(() => {
  document.title = `${title.value} · MyAgentRoam`;
});

function fenceContent(source: string, kind: 'mermaid' | 'interactive'): string {
  // Delimit the snapshot as exactly one fence, even if the code contains fence markers.
  let length = 3;
  for (const run of source.matchAll(/~{3,}/gu)) length = Math.max(length, run[0].length + 1);
  const marker = '~'.repeat(length);
  return `${marker}${kind === 'mermaid' ? kind : 'ui4a/tsx'}\n${source}${source.endsWith('\n') ? '' : '\n'}${marker}`;
}
</script>

<template>
  <main class="fence-page" :aria-label="title">
    <div class="fence-page__content">
      <RichMarkdownPreview
        v-if="snapshot"
        :content="content"
        :labels="labels"
        preview-fences
        interactive-fences
        :chart-palette-key="chartPaletteKey"
        :dark-diagrams="theme.baseTheme.value === 'dark'"
        :tooltips="tooltips"
        @copy-failed="
          showMessage(translate('generated.conversationTimeline.copyCodeFailed'), 'error')
        "
      />
      <p v-else class="fence-page__empty">
        {{ translate('generated.conversationTimeline.fencePreviewMissing') }}
      </p>
    </div>
  </main>
</template>

<style scoped>
.fence-page {
  display: flex;
  flex-direction: column;
  block-size: 100dvb;
  overflow: auto;
  overscroll-behavior: contain;
  padding-block: 1rem;
  padding-inline: clamp(1rem, 4vw, 2.5rem);
  background: var(--mar-bg-page);
  color: var(--mar-text-primary);
}

.fence-page__content {
  flex: none;
  /* Center when there is room; keep the start reachable when the preview overflows. */
  margin-block: auto;
}

.fence-page__empty {
  text-align: center;
}
</style>
