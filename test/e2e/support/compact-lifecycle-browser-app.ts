import { createTooltipApp as createApp } from '../../../packages/web-core/test/e2e/tooltip-app.js';
import { computed, ref } from 'vue';
import '../../../packages/web-core/src/styles.css';
import {
  i18n,
  localePreferenceService
} from '../../../packages/web-core/src/service/locale-preference-service.js';
import type {
  ConversationItem,
  ConversationTurn
} from '../../../packages/web-core/src/model/workbench.js';
import ConversationTimeline from '../../../packages/web-core/src/view/conversation/ConversationTimeline.vue';
import { createConversationScrollService } from '../../../packages/web-core/src/service/conversation-scroll-service.js';

export type CompactState =
  'READY' | 'BLOCKING_WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'BLOCKING_FAILED';

declare global {
  interface Window {
    __compactLifecycleHarness: {
      update(state: CompactState): void;
    };
  }
}

localePreferenceService().setLocale('en-US');

const prefixItems: ConversationItem[] = [
  {
    id: 'snapshot-tool',
    kind: 'tool_call',
    status: 'COMPLETED',
    processGroup: { id: 'prefix', isStart: true },
    payload: { namespace: 'mar-agent', toolName: 'read', outputSummary: 'Read the file' }
  },
  {
    id: 'work-during-preparation',
    kind: 'reasoning',
    status: 'COMPLETED',
    processGroup: { id: 'prefix' },
    payload: { representation: 'summary', sections: [{ text: 'Work during preparation' }] }
  }
];

// This fixture provides canonical Node items. The anchor is deliberately older than the cut.
function canonicalItems(state?: CompactState): ConversationItem[] {
  if (state !== 'BLOCKING_WAITING' && state !== 'BLOCKING_FAILED' && state !== 'COMPLETED')
    return prefixItems;
  const installed = state === 'COMPLETED';
  const failed = state === 'BLOCKING_FAILED';
  const compact: ConversationItem = {
    id: 'mar-agent-compact:compact-1',
    kind: 'context_compaction',
    status: installed ? 'COMPLETED' : failed ? 'FAILED' : 'IN_PROGRESS',
    payload: {
      phase: installed ? 'COMPLETED' : 'STARTED',
      summary: null,
      mode: installed ? 'BACKGROUND' : 'BLOCKING',
      anchorItemId: new URL(location.href).searchParams.has('missing-anchor')
        ? 'not-on-this-page'
        : 'snapshot-tool',
      ...(state === 'BLOCKING_WAITING' ? { stage: 'WAITING' } : {}),
      ...(failed ? { code: 'MAR_AGENT_COMPACT_FAILED' } : {})
    }
  };
  if (!installed) return [...prefixItems, compact];
  const tail: ConversationItem = {
    id: 'work-after-installation',
    kind: 'reasoning',
    status: 'COMPLETED',
    processGroup: { id: 'tail', isStart: true },
    payload: { representation: 'summary', sections: [{ text: 'Work after installation' }] }
  };
  return [...prefixItems, compact, tail];
}

const app = createApp({
  components: { ConversationTimeline },
  setup() {
    const state = ref<CompactState | undefined>(
      new URL(location.href).searchParams.has('history') ? 'COMPLETED' : undefined
    );
    const turns = computed<ConversationTurn[]>(() => [
      {
        id: 'turn-1',
        sessionId: 'session-1',
        runId: 'run-1',
        status: 'RUNNING',
        items: canonicalItems(state.value)
      }
    ]);
    window.__compactLifecycleHarness = { update: (next) => (state.value = next) };
    return {
      turns,
      captureRenderAnchor: createConversationScrollService().captureRenderAnchor,
      noImageAttachments: () => [],
      noQuestions: () => [],
      noAnswer: () => '',
      notSubmitted: () => false
    };
  },
  template: `
    <main>
      <ConversationTimeline
        :turns="turns"
        :runs="[{ id: 'run-1', status: 'RUNNING' }]"
        :synchronized="true"
        :workspace-root="undefined"
        :loading="false"
        :initializing="false"
        :initial-render-version="1"
        :capture-render-anchor="captureRenderAnchor"
        :image-attachments="noImageAttachments"
        :user-input-questions="noQuestions"
        :user-input-answer="noAnswer"
        :user-input-submitted="notSubmitted"
        :plan-continuation="undefined"
        :node-ready="false"
        :rewind-enabled="false"
        :rollback-enabled="false"
      />
    </main>
  `
});

app.use(i18n).mount('#app');
