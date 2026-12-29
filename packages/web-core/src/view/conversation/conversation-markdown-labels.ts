import type { RichMarkdownLabels } from '@myagentroam/markdown-preview';
import { computed } from 'vue';
import { translate } from '../../service/locale-preference-service.js';

export function conversationMarkdownLabels(): RichMarkdownLabels {
  return {
    copyCode: translate('generated.conversationTimeline.copyCode'),
    copiedCode: translate('generated.conversationTimeline.copiedCode'),
    codeBlock: translate('generated.conversationTimeline.codeBlock'),
    diagramPreview: translate('generated.conversationTimeline.diagramPreview'),
    mathPreview: translate('generated.conversationTimeline.mathPreview'),
    chartPreview: translate('generated.conversationTimeline.chartPreview'),
    imageAttachment: translate('generated.conversationTimeline.imageAttachment'),
    enlarge: (name: string) => translate('generated.conversationTimeline.enlarge', { value0: name })
  };
}

// These labels depend only on the application locale, not the mounted reply.
export const agentMarkdownLabels = computed(() => ({
  ...conversationMarkdownLabels(),
  openFencePreview: translate('generated.conversationTimeline.openFencePreview')
}));
