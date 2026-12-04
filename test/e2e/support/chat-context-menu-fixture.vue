<script setup lang="ts">
import { ref } from 'vue';
import type { ComposerQuoteDraft, ConversationTurn } from '@myagentroam/protocol';
import type { ComposerQuoteTarget } from '../../../packages/web-core/src/model/composer-quote.js';
import type { MessageFeedback } from '../../../packages/web-core/src/model/message-feedback.js';
import { copyConversationMessage } from '../../../packages/web-core/src/service/workbench-conversation-copy-service.js';
import ConversationTimeline from '../../../packages/web-core/src/view/conversation/ConversationTimeline.vue';

const now = 1_700_000_000_000;
function turn(
  id: string,
  kind: 'assistant_message' | 'user_message' | 'reasoning',
  text: string
): ConversationTurn {
  return {
    id,
    sessionId: 'context-menu-session',
    runId: null,
    userItemId: null,
    status: 'SUCCEEDED',
    model: null,
    effort: null,
    access: null,
    startedAt: now,
    completedAt: now + 1000,
    items: [
      {
        id: `${id}-message`,
        kind,
        status: 'COMPLETED',
        payload:
          kind === 'reasoning'
            ? { representation: 'summary', sections: [{ index: 0, text }] }
            : { text },
        startedAt: now,
        completedAt: now + 1000
      }
    ]
  };
}

const copied = ref('');
const copyFailure = ref('');
const failClipboardWrites = ref(false);
const quotes = ref<ComposerQuoteDraft[]>([]);
const captureCalls = ref(0);
const quoteTargetEnabled = ref(true);
const quoteTargetLocked = ref(false);
const turns: ConversationTurn[] = [
  turn('user-turn', 'user_message', 'User message text is only available for copying.'),
  turn('reasoning-turn', 'reasoning', 'Process record text can also be copied.'),
  turn('assistant-turn', 'assistant_message', 'Assistant reply text can be copied or quoted.')
];
const quoteTarget: ComposerQuoteTarget = {
  capture() {
    captureCalls.value += 1;
    if (quoteTargetLocked.value) return undefined;
    return (quote) => {
      quotes.value = [...quotes.value, quote];
      return true;
    };
  }
};
const copyFeedback: MessageFeedback = (message, type) => {
  if (type === 'error') copyFailure.value = message;
};
async function copyMessage(text: string): Promise<void> {
  if (!failClipboardWrites.value) {
    copied.value = text;
    return;
  }
  await copyConversationMessage(text, () => (copied.value = text), copyFeedback);
}

Object.assign(window, {
  chatContextFixture: {
    copied: () => copied.value,
    copyFailure: () => copyFailure.value,
    quotes: () => quotes.value,
    captureCalls: () => captureCalls.value,
    failClipboardWrites: () => {
      failClipboardWrites.value = true;
    },
    lockQuoteTarget: () => {
      quoteTargetLocked.value = true;
    },
    removeQuoteTarget: () => {
      quoteTargetEnabled.value = false;
    }
  }
});
</script>

<template>
  <main>
    <ConversationTimeline
      :turns="turns"
      :workspace-root="undefined"
      :loading="false"
      :initializing="false"
      :initial-render-version="1"
      :image-attachments="() => []"
      :user-input-questions="() => []"
      :user-input-answer="() => ({})"
      :user-input-submitted="() => false"
      :plan-continuation="undefined"
      :node-ready="true"
      :rewind-enabled="false"
      :rollback-enabled="false"
      :capture-render-anchor="() => () => {}"
      :quote-target="quoteTargetEnabled ? quoteTarget : undefined"
      @copy="copyMessage"
    />
    <output v-if="copyFailure" role="alert">{{ copyFailure }}</output>
  </main>
</template>

<style scoped>
main {
  box-sizing: border-box;
  width: 100vw;
  height: 100dvh;
  overflow: auto;
  padding: 1rem;
}
</style>
