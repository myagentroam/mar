<script setup lang="ts">
import { showMessage } from '../../service/message-feedback-service.js';

import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ConversationEntryService } from '../../service/conversation-entry-service.js';
import type { createConversationWorkspaceService } from '../../service/conversation-workspace-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import ConversationMessageComposer from './ConversationMessageComposer.vue';

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly workspace: ReturnType<typeof createConversationWorkspaceService>;
  readonly mobileViewport: boolean;
  readonly connected?: boolean;
  readonly entry: ConversationEntryService;
  readonly projectName?: string | undefined;
}>();
const emit = defineEmits<{
  started: [];
}>();

const service = props.entry;
const templatesLoading = ref(false);
const templateReadFailed = ref(false);
let loadSequence = 0;

async function load(): Promise<void> {
  if (templatesLoading.value) return;
  const sequence = ++loadSequence;
  const templateId = service.selectedTemplateId.value;
  templatesLoading.value = true;
  templateReadFailed.value = false;
  try {
    await service.loadTemplates();
  } catch (error) {
    if (sequence !== loadSequence) return;
    if (service.templates.value.length > 0) showMessage(errorMessage(error), 'error', error);
    else templateReadFailed.value = true;
    return;
  } finally {
    if (sequence === loadSequence) templatesLoading.value = false;
  }
  if (
    sequence === loadSequence &&
    templateId !== undefined &&
    service.selectedTemplateId.value === templateId
  )
    void service.loadModelOptions();
}

function refreshTemplatesOnOpen(visible: boolean): void {
  if (visible) void load();
}

function refreshModelsOnOpen(visible: boolean): void {
  if (visible) void service.loadModelOptions();
}

function loadModelsForSelection(): void {
  if (
    service.selectedTemplateId.value !== undefined &&
    !service.modelOptionsLoaded.value &&
    service.modelOptionsReadState.value === 'idle'
  )
    void service.loadModelOptions();
}

watch(service.selectedTemplateId, loadModelsForSelection);
onMounted(() => {
  if (service.templates.value.length === 0) void load();
  else loadModelsForSelection();
});
onBeforeUnmount(() => {
  loadSequence++;
});
</script>

<template>
  <section class="conversation-entry-page">
    <div class="conversation-create-panel">
      <div class="conversation-create-heading">
        <h2>{{ translate('conversations.emptyTitle') }}</h2>
        <p>{{ translate('conversations.chooseTemplateHint') }}</p>
      </div>
      <ConversationMessageComposer
        :connected="connected"
        :workspace="workspace"
        :mobile-viewport="mobileViewport"
        :readonly="false"
        draft
        :entry="service"
        :draft-project-name="projectName"
        :reload-templates="refreshTemplatesOnOpen"
        :reload-models="refreshModelsOnOpen"
        :draft-templates-loading="templatesLoading"
        :draft-templates-failed="templateReadFailed"
        :draft-models-loading="service.modelOptionsReadState.value === 'loading'"
        :draft-models-failed="service.modelOptionsReadState.value === 'failed'"
        @started="emit('started')"
      />
    </div>
  </section>
</template>

<style scoped>
.conversation-entry-page {
  box-sizing: border-box;
  display: grid;
  width: 100%;
  min-height: 100%;
  min-width: 0;
  flex: 1 1 auto;
  place-items: center;
  padding: 24px;
}

.conversation-create-panel {
  box-sizing: border-box;
  display: grid;
  width: min(45rem, 100%);
  min-width: 0;
  gap: 1rem;
}

.conversation-create-heading {
  display: grid;
  justify-items: center;
  gap: 0.75rem;
  text-align: center;
}

.conversation-create-heading h2 {
  margin: 0;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-page-title);
  font-weight: 600;
  line-height: 1.4;
}

.conversation-create-heading p {
  max-width: 32rem;
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  overflow-wrap: anywhere;
}

@media (max-width: 767px) {
  .conversation-entry-page {
    place-items: stretch;
    padding: 0;
  }

  .conversation-create-panel {
    display: flex;
    flex-direction: column;
    width: 100%;
    min-height: 0;
  }

  .conversation-create-heading {
    min-block-size: 0;
    margin-block-start: auto;
    overflow: auto;
    padding-inline: 1rem;
  }
}

/* Keep two lines of guidance scrollable above the three-line editor on short screens. */
@media (max-width: 767px) and (max-height: 280px) {
  .conversation-create-panel {
    gap: 0;
  }

  .conversation-create-heading {
    padding-inline: 4px;
  }

  .conversation-create-heading p {
    line-height: 1.35;
  }
}
</style>
