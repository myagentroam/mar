<script setup lang="ts">
import '../conversation-detail.css';
import { translate } from '../../../service/locale-preference-service.js';
import { computed } from 'vue';
import type { ConversationItem } from '../../../model/workbench.js';
import { conversationPayload } from '../../../util/conversation-history.js';
import { toolPresentation, toolPresentationStatus } from '../../../util/tool-presentation.js';
const props = defineProps<{ item: ConversationItem; merged: boolean }>();
const payload = computed(() => conversationPayload(props.item.payload) ?? {});
const skillDetail = computed(() => {
  const value = toolPresentation(payload.value);
  return value?.kind === 'SKILL' ? value : undefined;
});
const status = computed(() =>
  props.merged && props.item.status !== 'COMPLETED' ? toolPresentationStatus(props.item.status) : ''
);
</script>

<template>
  <div v-if="skillDetail" class="tool-content skill-detail">
    <p v-if="skillDetail.name || status" class="tool-detail-heading tool-detail-meta">
      {{ [skillDetail.name, status].filter(Boolean).join(' · ') }}
    </p>
    <p v-if="skillDetail.description" class="mar-conversation-detail-text">
      {{ skillDetail.description }}
    </p>
    <p
      v-if="typeof payload.errorCode === 'string' && payload.errorCode"
      class="mar-conversation-detail-text tool-content-section"
    >
      {{ translate('toolPresentation.detail.error') }}: {{ payload.errorCode }}
    </p>
    <p
      v-if="typeof payload.errorMessage === 'string' && payload.errorMessage"
      class="mar-conversation-detail-text"
    >
      {{ payload.errorMessage }}
    </p>
    <p v-if="item.permissionStop?.reason" class="mar-conversation-detail-text tool-content-section">
      {{ translate('toolPresentation.detail.permission') }}: {{ item.permissionStop?.reason }}
    </p>
  </div>
</template>

<style scoped>
.skill-detail + .skill-detail {
  margin-top: 0.75rem;
}
.tool-content p {
  margin: 0;
}
.tool-content > .tool-detail-heading:not(:last-child) {
  margin-bottom: 0.375rem;
}
.tool-content > .tool-content-section:not(:first-child) {
  margin-top: 0.5rem;
}
</style>
