import { createSSRApp, h, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, beforeEach, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../../src/service/locale-preference-service.js';
import { createConversationScrollService } from '../../../src/service/conversation-scroll-service.js';
import type { ConversationItem, ConversationTurn } from '../../../src/model/workbench.js';

// Node SSR cannot execute DOMPurify; this isolates Timeline branching from Markdown rendering.
vi.mock('../../../src/view/conversation/AgentMarkdown.vue', () => ({
  default: {
    name: 'AgentMarkdownStub',
    props: {
      content: { type: String, required: true },
      cacheIdentity: String,
      previewFences: Boolean,
      streamingFences: Boolean
    },
    template:
      '<div class="agent-markdown-stub" :data-cache-identity="cacheIdentity && JSON.parse(cacheIdentity).join(\':\')" :data-preview-fences="previewFences" :data-streaming-fences="streamingFences">{{ content }}</div>'
  }
}));
// Dialog tests verify preview inputs; loading and decoding have dedicated component/browser tests.
vi.mock('../../../src/view/workspace/DecodedPreviewImage.vue', () => ({
  default: {
    name: 'DecodedPreviewImageStub',
    props: ['source', 'name', 'original'],
    template:
      '<div class="decoded-preview-image-stub" :data-source="source" :data-name="name" :data-original="original"></div>'
  }
}));
vi.mock('@myagentroam/mar-ui/dialog', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    MarDialog: defineComponent({
      props: { modelValue: Boolean, title: String },
      setup:
        (props, { slots }) =>
        () =>
          props.modelValue
            ? h('section', { 'data-dialog-title': props.title ?? '' }, slots.default?.())
            : null
    })
  };
});

export const originalLocale = localePreferenceService().locale.value;
// The custom host renderer has no CSS engine; browser tests cover transition timing.
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, Transition: vue.BaseTransition };
});

export async function render(
  component: Component,
  props: Record<string, unknown>,
  slots?: Record<string, () => ReturnType<typeof h>>,
  tooltipValues?: unknown[]
): Promise<string> {
  const app = createSSRApp({ render: () => h(component, props, slots) });
  app.use(i18n);
  app.directive('tooltip', {
    getSSRProps: (binding) => {
      tooltipValues?.push(binding.value);
      return {};
    }
  });
  return renderToString(app);
}

export function conversationItem(
  id: string,
  kind: string,
  payload: unknown,
  status = 'COMPLETED'
): ConversationItem {
  const itemPayload =
    kind === 'reasoning' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
      ? { representation: 'unspecified', ...payload }
      : payload;
  return { id, kind, payload: itemPayload, status };
}

export function conversationTurn(
  items: readonly ConversationItem[],
  overrides: Partial<ConversationTurn> = {}
): ConversationTurn {
  return {
    id: 'turn-1',
    sessionId: 'session-1',
    runId: 'run-1',
    status: 'SUCCEEDED',
    items,
    ...overrides
  };
}

export const timelineProps = {
  captureRenderAnchor: createConversationScrollService().captureRenderAnchor,
  turns: [] as readonly ConversationTurn[],
  workspaceRoot: undefined,
  loading: false,
  initializing: false,
  initialRenderVersion: 0,
  imageAttachments: () => [],
  userInputQuestions: () => [],
  userInputAnswer: () => '',
  userInputSubmitted: () => false,
  planContinuation: undefined,
  nodeReady: false,
  rewindEnabled: false,
  rollbackEnabled: false
};
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('document', {
    documentElement: {
      lang: '',
      classList: { add: vi.fn(), remove: vi.fn() },
      style: { removeProperty: vi.fn(), setProperty: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn()
    }
  });
});
afterEach(() => {
  localePreferenceService().setLocale(originalLocale);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
