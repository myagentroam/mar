<script setup lang="ts">
import {
  composerSecretClient,
  type SecretTarget
} from '../../src/service/composer-secret-service.js';
import { createConversationDraftService } from '../../src/service/conversation-draft-service.js';
import { ref, shallowRef } from 'vue';
import type { ConversationActivity } from '@myagentroam/protocol';
import ConversationMessageComposer from '../../src/view/conversation/ConversationMessageComposer.vue';
import { conversationSubmissionContext } from '../../src/service/conversation-workspace-service.js';

const intents = ref<string[]>([]);
const composer = ref<InstanceType<typeof ConversationMessageComposer>>();
const quoteSelection = new URL(location.href).searchParams.has('quote-selection');
const idleComposer = new URL(location.href).searchParams.has('idle-composer');
const desktopComposer = new URL(location.href).searchParams.has('desktop-composer');
const snapshot = shallowRef({
  nodeAppVersion: '0.11.31',
  conversation: {
    id: 'conversation-a',
    nodeId: 'node-a',
    sessionId: 'session-a',
    modelId: 'model-a',
    templateId: 'template-a',
    templateName: 'Mobile template',
    status: 'ACTIVE',
    activity: {
      status: idleComposer ? 'IDLE' : 'RUNNING',
      version: 1,
      updatedAt: 1
    } satisfies ConversationActivity
  },
  run:
    idleComposer || new URL(location.href).searchParams.has('starting')
      ? undefined
      : { id: 'run-a', status: 'RUNNING', startedAt: Date.now() },
  queue: { version: 0, paused: false, items: [] as { queueItemId: string; content: string }[] },
  models: [{ id: 'model-a', name: 'Default model' }]
});
const workspace = {
  secretClient: (target: SecretTarget) =>
    composerSecretClient(async () => {
      throw new Error('Unexpected secret request');
    }, target),
  composerDraft: createConversationDraftService(),
  snapshot,
  selectedNodeId: ref('node-a'),
  selectedConversationId: ref('conversation-a'),
  selectedWatchId: () => 'conversation-a',
  turns: ref([]),
  templateChanging: ref(false),
  watchReady: ref(true),
  messageSubmitting: ref(false),
  messageSubmissionContext: ref(conversationSubmissionContext('node-a', 'conversation-a')),
  sendMessage: async (message: { deliveryIntent?: string; prompt: string }) => {
    intents.value.push(message.deliveryIntent ?? 'SEND');
    // Watch may publish the original queue before the send acknowledgment arrives.
    if (!idleComposer && message.deliveryIntent === 'SEND') {
      snapshot.value = {
        ...snapshot.value,
        queue: {
          version: 1,
          paused: false,
          items: [{ queueItemId: 'item-a', content: message.prompt }]
        }
      };
    }
    if (new URL(location.href).searchParams.has('switch-on-send')) {
      workspace.selectedConversationId.value = 'conversation-b';
      snapshot.value = {
        ...snapshot.value,
        queue: { version: 0, paused: false, items: [] },
        conversation: { ...snapshot.value.conversation, id: 'conversation-b' }
      };
    }
    if (!idleComposer && message.deliveryIntent === 'SEND') return { queueItemId: 'item-a' };
  },
  interrupt: async () => {
    intents.value.push('STOP');
  }
};
</script>

<template>
  <section class="hosted-gesture-fixture">
    <h1>Hosted conversation</h1>
    <output aria-label="Submitted intents">{{ intents.join(',') }}</output>
    <button
      v-if="quoteSelection"
      @click="
        composer?.quoteTarget.capture()?.({
          type: 'quote',
          source: 'assistant',
          messageId: 'reply',
          label: 'Reply excerpt',
          text: 'Hosted saved snapshot.'
        })
      "
    >
      Add saved quote
    </button>
    <ConversationMessageComposer
      ref="composer"
      :workspace="workspace as never"
      :connected="true"
      :mobile-viewport="!desktopComposer"
      :readonly="false"
    />
  </section>
</template>

<style scoped>
.hosted-gesture-fixture {
  display: flex;
  flex-direction: column;
  height: 100dvh;
}
.hosted-gesture-fixture :deep(.composer-host) {
  margin-top: auto;
}
</style>
