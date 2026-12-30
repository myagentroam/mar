<script setup lang="ts">
import { ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import MarIcon from '../../../mar-ui/icons/MarIcon.vue';
import ConversationHeader from '../../src/view/conversation/ConversationHeader.vue';
import SessionPerformanceInfo from '../../src/view/conversation/SessionPerformanceInfo.vue';
import ComposerQueue from '../../src/view/composer/ComposerQueue.vue';
import ConversationComposer from '../../src/view/composer/ConversationComposer.vue';
import ComposerAttachments from '../../src/view/composer/ComposerAttachments.vue';
import { createComposerQueueService } from '../../src/service/composer-queue-service.js';
import ComposerCommandPicker from '../../src/view/composer/ComposerCommandPicker.vue';
import ComposerReferencePicker from '../../src/view/composer/ComposerReferencePicker.vue';
import WorkspaceSessionList from '../../src/view/workspace/WorkspaceSessionList.vue';
import type {
  ComposerAttachment,
  RunnerCommand,
  RunnerCommandState,
  Session,
  WorkspaceQueueItem
} from '../../src/model/workbench.js';

const disabled = ref(false);
const asideExpanded = ref(false);
const events = ref<string[]>([]);
const record = (event: string) => events.value.push(event);
const session: Session = {
  id: 'session-1234567890-long-context',
  workspaceId: 'workspace',
  runner: 'mar-agent',
  externalSessionId: 'native-session'
};
const queuePaused = new URLSearchParams(location.search).has('queue-paused');
const queueItemCount = Number(new URLSearchParams(location.search).get('queue-count') ?? 1);
const composerLayout = new URLSearchParams(location.search).has('composer-layout');
const mobileViewport = window.matchMedia('(max-width: 767px)').matches;
const composerInput = ref('');
const upload = new URLSearchParams(location.search).get('upload');
const uploading = upload === 'direct';
const attachmentFile = uploading
  ? new File(['Image contents'], 'project-report-very-long-file-name.svg', {
      type: 'image/svg+xml'
    })
  : new File(
      [upload === 'completed' ? new Uint8Array(1024 ** 2 - 10) : 'Report contents'],
      'report.txt',
      { type: 'text/plain' }
    );
const attachments: ComposerAttachment[] = [
  {
    id: 'report',
    nodeId: 'node',
    workspaceId: 'workspace',
    file: attachmentFile,
    status: uploading ? 'UPLOADING' : upload === 'failed' ? 'FAILED' : 'COMPLETED',
    ...(uploading ? { transport: 'ice' as const } : {}),
    ...(upload === 'failed' ? { error: 'UPLOAD_REJECTED_' + 'X'.repeat(60) } : {}),
    receivedBytes: uploading ? 7 : attachmentFile.size,
    previewUrl: uploading ? 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>' : null
  }
];
const selectedSkills = ref([
  {
    name: 'find-skills',
    source: 'WORKSPACE' as const,
    skillFilePath: '/workspace/.agents/skills/find-skills/SKILL.md',
    available: true
  }
]);
const items = ref<WorkspaceQueueItem[]>(
  Array.from({ length: queueItemCount }, (_, index) => ({
    queueItemId: index === 0 ? 'queue-one' : `queue-${index + 1}`,
    sessionId: session.id,
    workspaceId: 'workspace',
    runner: 'mar-agent',
    clientMessageId: `message-${index + 1}`,
    sessionTitle: 'Review',
    content: 'Review the pending change',
    createdAt: index + 1
  }))
);
const queueEditor = createComposerQueueService();
const { editingQueueItemId, editingContent } = queueEditor;
Object.assign(window, {
  utilityQueue: {
    items: () => items.value,
    replace: (snapshot: WorkspaceQueueItem[]) => {
      items.value = snapshot;
    }
  }
});
const goal = ref<RunnerCommandState | undefined>(
  new URLSearchParams(location.search).has('work-item-editing')
    ? {
        commandId: 'goal',
        active: true,
        label: 'Goal',
        detail: null,
        closable: true,
        closeInput: null,
        goal: {
          id: 'goal-one',
          objective: 'Review the pending goal',
          revision: 1,
          status: 'active',
          turns: 2
        }
      }
    : undefined
);
function editQueueItem(item: WorkspaceQueueItem) {
  record('edit');
  queueEditor.startEditing(item);
}
function saveQueueItem(id: string) {
  const content = queueEditor.serializeEditedContent(editingContent.value);
  items.value = items.value.map((item) => (item.queueItemId === id ? { ...item, content } : item));
  queueEditor.finishEditing();
}
function saveGoal(objective: string) {
  goal.value = { ...goal.value!, goal: { ...goal.value!.goal!, objective } };
}
const candidateKind = new URLSearchParams(location.search).get('candidates') ?? 'commands';
const secondCommand = candidateKind === 'long-commands' ? 'long-command-'.repeat(8) : 'second';
const commands: RunnerCommand[] = ['first', secondCommand].map((id) => ({
  id,
  runner: 'mar-agent',
  label: id,
  description: `${id} command description`,
  inputHint: '',
  source: 'MAR_RUNTIME',
  interaction: 'RUNNER_TEXT',
  available: true,
  reasonCode: null
}));
const skills = commands.map((command) => ({
  name: command.id,
  description: command.description,
  localStatus: 'READY',
  source: 'WORKSPACE' as const,
  skillFilePath: `/workspace/.agents/skills/${command.id}/SKILL.md`
}));
const quickPrompts = commands.map((command) => ({
  id: command.id,
  phrase: command.id,
  prompt: command.description,
  updatedAt: 1
}));
const entries = [
  { name: 'first.ts', path: '/workspace/first.ts', kind: 'FILE' as const },
  { name: 'second.ts', path: '/workspace/second.ts', kind: 'FILE' as const }
];
const request = async <T,>(): Promise<T> => ({}) as T;
</script>

<template>
  <main class="utility-fixture">
    <button data-testid="disable" @click="disabled = !disabled">Toggle disabled</button>
    <output data-testid="events">{{ events.join('|') }}</output>
    <section>
      <button
        class="mar-icon-button mar-icon-action"
        data-testid="native"
        aria-label="Native icon action"
        :disabled="disabled"
        @click="record('native')"
      >
        <MarIcon name="copy" />
      </button>
      <MarButton class="mar-text-action" data-testid="mar-text-action" link :disabled="disabled"
        >Utility</MarButton
      >
      <MarButton
        class="mar-icon-action"
        data-testid="mar-icon-action"
        text
        :disabled="disabled"
        aria-label="MAR icon action"
        icon="copy"
      />
      <button
        class="mar-icon-button mar-icon-action"
        data-testid="aria-disabled-icon"
        aria-disabled="true"
        aria-label="Unavailable icon action"
      >
        <MarIcon name="copy" />
      </button>
      <SessionPerformanceInfo
        data-testid="performance-icon"
        :performance="{ runId: 'run', latencyMs: 420, tokensPerSecond: 42 }"
      />
    </section>
    <WorkspaceSessionList
      active
      :sessions="[]"
      :selected-session-id="undefined"
      :mobile-viewport="false"
      :can-load-more="false"
      :loading-more="false"
      watch-status="ready"
      :node-ready="!disabled"
      :loading="false"
      workspace-kind="DIRECTORY"
      workspace-kind-label="Workspace"
      :workspace-branch="undefined"
      :title="() => 'Session'"
      :runner-icon="() => ''"
      :activity="() => 'IDLE'"
      :activity-label="() => 'Idle'"
      :activity-date-time="() => undefined"
      :activity-title="() => undefined"
      :relative-activity="() => ''"
      node-id="node"
      workspace-id="workspace"
      :skill-supported="false"
      :mcp-supported="false"
      :cleanup-sessions-supported="true"
      :search-supported="true"
      search-query=""
      :searching="false"
      :refreshing="false"
      :workspace-manageable="true"
      :request="request"
      :unread-kind="() => undefined"
      @refresh="record('refresh')"
    />
    <ConversationHeader
      :session="session"
      runner="mar-agent"
      :files-ready="true"
      :terminal-ready="true"
      :content-search-ready="false"
      aside-controls="fixture-utility-aside"
      :aside-expanded="asideExpanded"
      :runner-icon="() => ''"
      :session-title="() => 'Review'"
      @open-surface="
        (surface) => {
          record(`surface:${surface}`);
          if (surface === 'inspector') asideExpanded = !asideExpanded;
        }
      "
    />
    <aside id="fixture-utility-aside" v-show="asideExpanded">Workspace tools</aside>
    <ConversationComposer
      v-if="composerLayout"
      v-model:input="composerInput"
      placeholder="Message"
      :working="true"
      working-label="Running"
      elapsed-label="21s"
      :readonly="false"
      :drop-target="false"
      :mobile-viewport="mobileViewport"
      :command-states="[]"
      :loading="disabled"
      :skill-tokens="selectedSkills"
      @remove-skill="selectedSkills = selectedSkills.filter((skill) => skill.name !== $event)"
    >
      <template #queue>
        <ComposerQueue
          :items="items"
          :paused="queuePaused"
          :loading="disabled"
          :editing-queue-item-id="editingQueueItemId"
          :editing-content="editingContent"
          :goal="goal"
          @edit="editQueueItem"
          @cancel-edit="queueEditor.finishEditing"
          @update-content="editingContent = $event"
          @save="saveQueueItem"
          @save-goal="saveGoal"
        />
      </template>
      <template #attachments>
        <ComposerAttachments :attachments="attachments" />
      </template>
    </ConversationComposer>
    <ComposerQueue
      v-else
      :image-resource-url="(path) => '/api/queue-image?path=' + encodeURIComponent(path)"
      :open-attachment="(file) => record('preview:' + file.name)"
      :items="items"
      :paused="queuePaused"
      :loading="disabled"
      :editing-queue-item-id="editingQueueItemId"
      :editing-content="editingContent"
      :goal="goal"
      @drag-start="(id) => record(`drag:${id}`)"
      @reorder="(id) => record(`reorder:${id}`)"
      @edit="editQueueItem"
      @cancel-edit="queueEditor.finishEditing"
      @update-content="editingContent = $event"
      @save="saveQueueItem"
      @save-goal="saveGoal"
      @execute="record('execute')"
      @delete-item="record('delete')"
    />
    <!-- Keep controlled selection stable to distinguish hover from active during parent updates. -->
    <section class="picker-host" data-testid="commands">
      <ComposerCommandPicker
        :open="true"
        :commands="
          candidateKind === 'commands' || candidateKind === 'long-commands' ? commands : []
        "
        :skills="candidateKind === 'skills' ? skills : []"
        :quick-prompts="candidateKind === 'quick-prompts' ? quickPrompts : []"
        :quick-prompts-loading="false"
        :quick-prompts-failed="false"
        :picker-kind="candidateKind === 'quick-prompts' ? 'quick-prompt' : 'runner'"
        :skills-enabled="candidateKind === 'skills'"
        :skills-loading="false"
        :skills-failed="false"
        :active-index="0"
        :loading="false"
        :failed="false"
        @activate="record(`command-active:${$event}`)"
        @select="record(`command:${$event.id}`)"
      />
    </section>
    <section class="picker-host" data-testid="files">
      <ComposerReferencePicker
        :open="true"
        :candidates="entries.map((entry) => ({ type: 'file', key: `file:${entry.path}`, entry }))"
        :active-index="0"
        :loading="false"
        query="file"
        @activate="record(`file-active:${$event}`)"
        @select="record(`file:${$event.type === 'file' ? $event.entry.name : ''}`)"
      />
    </section>
  </main>
</template>

<style scoped>
.utility-fixture {
  display: grid;
  gap: 16px;
  padding: 16px;
  max-width: 720px;
}
.utility-fixture > * {
  min-width: 0;
}
.picker-host {
  position: relative;
}
.picker-host :deep(.command-picker) {
  position: static;
}
</style>
