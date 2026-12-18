<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import RichMarkdownPreview from '@myagentroam/markdown-preview/rich';
import './conversation-thumbnail.css';
import SessionReferenceCard from './SessionReferenceCard.vue';
import { localePreferenceService, translate } from '../../service/locale-preference-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { themePreferenceService } from '../../service/theme-preference-service.js';
import { TOOLTIP_SERVICE_KEY } from '../../service/tooltip-service.js';
import { workspaceFileTarget, workspaceMarkdownLinkTarget } from '../../util/file-preview.js';
import { conversationThumbnailUrl } from '../../util/conversation-image-url.js';
import { observeGifThumbnail } from '../../service/conversation-image-preview-loader.js';
import { CONVERSATION_MARKDOWN_CACHE_KEY } from '../../util/conversation-markdown-cache.js';
import type { ConversationImageAttachment } from '../../service/conversation-image-service.js';
import { parseSessionReference, type OpenSessionReference } from '../../util/session-reference.js';
import { openStandaloneFencePreview } from '../../service/standalone-fence-preview.js';
import { conversationMarkdownLabels } from './conversation-markdown-labels.js';

// Conversation owns HTML cache scope, workspace links and authorized image loading, not Markdown rendering.
const props = defineProps<{
  readonly content: string;
  readonly previewFences?: boolean;
  readonly interactiveFences?: boolean;
  readonly streamingFences?: boolean;
  readonly readOnlyPreview?: boolean;
  readonly workspaceRoot?: string;
  readonly imageResourceUrl?: ((path: string) => string) | undefined;
  readonly cacheIdentity?: readonly string[] | undefined;
  readonly openUrl?: ((url: string, alternate: boolean) => boolean) | undefined;
  readonly navigateSession?: OpenSessionReference | undefined;
}>();
const emit = defineEmits<{
  'open-image': [attachment: ConversationImageAttachment];
  'open-file': [
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    heading?: string
  ];
}>();

const locale = localePreferenceService().locale;
const mounted = ref(false);
onMounted(() => (mounted.value = true));
const darkDiagrams = computed(
  () => mounted.value && props.previewFences && themePreferenceService().baseTheme.value === 'dark'
);
const chartPaletteKey = computed(() => {
  if (!mounted.value || !props.previewFences) return;
  const theme = themePreferenceService();
  return theme.customThemes.value.find(({ id }) => id === theme.theme.value)?.source;
});
const tooltips = inject(TOOLTIP_SERVICE_KEY, undefined);
const cache = inject(CONVERSATION_MARKDOWN_CACHE_KEY, undefined);
const acceptFence = computed(() =>
  props.navigateSession && !props.readOnlyPreview && props.content.includes('mar-session')
    ? isSessionReferenceFence
    : undefined
);

function isSessionReferenceFence(language: string, source: string): boolean {
  return language === 'mar-session' && parseSessionReference(source) !== undefined;
}

const labels = computed(() => ({
  ...conversationMarkdownLabels(),
  openFencePreview: translate('generated.conversationTimeline.openFencePreview')
}));

function resolveFile(target: string) {
  return workspaceFileTarget(target, props.workspaceRoot, globalThis.window?.location.origin ?? '');
}

function resolveLink(target: string) {
  return workspaceMarkdownLinkTarget(
    target,
    props.workspaceRoot,
    globalThis.window?.location.origin ?? ''
  );
}

function deferImage(source: string): boolean {
  return source.startsWith('/api/');
}

// Parent renders recreate identity tuples; equal values must not invalidate mounted HTML.
const stableCacheIdentity = computed<readonly string[] | undefined>((previous) => {
  const next = props.cacheIdentity;
  return previous &&
    next &&
    previous.length === next.length &&
    previous.every((part, index) => part === next[index])
    ? previous
    : next;
});

function renderCached(render: () => string): string {
  const language = locale.value;
  const identity = stableCacheIdentity.value;
  // Resource callbacks can depend on live context; never reuse HTML containing image syntax.
  if (
    !cache ||
    !identity ||
    props.readOnlyPreview ||
    acceptFence.value ||
    (props.imageResourceUrl && props.content.includes('!'))
  )
    return render();
  return cache.render([...identity, props.content, props.workspaceRoot ?? '', language], render);
}
</script>

<template>
  <RichMarkdownPreview
    :content="content"
    :preview-fences="previewFences"
    :interactive-fences="interactiveFences !== false"
    :streaming-fences="streamingFences"
    :dark-diagrams="darkDiagrams"
    :chart-palette-key="chartPaletteKey"
    :labels="labels"
    :read-only-preview="readOnlyPreview"
    :resolve-file="resolveFile"
    :resolve-link="resolveLink"
    :image-resource-url="imageResourceUrl"
    :thumbnail-url="conversationThumbnailUrl"
    :defer-image="deferImage"
    :observe-image="observeGifThumbnail"
    :open-url="openUrl"
    :render-cached="renderCached"
    :accept-fence="acceptFence"
    :tooltips="tooltips"
    @open-file="
      (path, line, column, external, heading) =>
        emit('open-file', path, line, column, external, heading)
    "
    @open-image="emit('open-image', $event)"
    @open-fence-preview="
      (snapshot) => {
        const outcome = openStandaloneFencePreview(snapshot);
        if (outcome === 'blocked')
          showMessage(
            translate('generated.conversationTimeline.fencePreviewPopupBlocked'),
            'error'
          );
        else if (outcome === 'handoff-failed')
          showMessage(translate('generated.conversationTimeline.fencePreviewOpenFailed'), 'error');
      }
    "
    @copy-failed="showMessage(translate('generated.conversationTimeline.copyCodeFailed'), 'error')"
  >
    <template #fence="{ source }">
      <template v-for="reference in [parseSessionReference(source)]" :key="source">
        <SessionReferenceCard
          v-if="reference"
          :reference="reference"
          @open="navigateSession?.(reference.target, $event)"
        />
      </template>
    </template>
  </RichMarkdownPreview>
</template>
