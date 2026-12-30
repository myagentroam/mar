<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, proxyRefs, ref } from 'vue';
import { I18nT } from 'vue-i18n';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import '../session/runner-brand-icon.css';
import type { ComposerAttachment, WorkspaceQueueItem } from '../../model/workbench.js';
import type { NavigationSummary } from '../../service/session-navigation-projection.js';
import type { WorkspaceSessionPaneView } from '../../service/workspace-session-pane-controller.js';
import { runnerBrandIcon } from '../../util/runner-brand-icon.js';
import { translate } from '../../service/locale-preference-service.js';
import { runnerLabel } from '../../util/workbench-presentation.js';
import { userInputQuestions } from '../../util/conversation-presentation.js';
import { sessionTitle } from '../../util/session-presentation.js';
import { errorCode } from '../../util/api-error.js';
import { errorMessage } from '../../util/error-presentation.js';
import WorkspaceCollaborationButton from '../workspace/WorkspaceCollaborationButton.vue';
import ConversationHeader from '../conversation/ConversationHeader.vue';
import ConversationWindow, {
  type WindowComposer,
  type WindowHistory,
  type WindowTimeline
} from '../conversation/ConversationWindow.vue';
import ComposerQueue from '../composer/ComposerQueue.vue';
import ComposerToolbar from '../composer/ComposerToolbar.vue';
import ComposerAttachments from '../composer/ComposerAttachments.vue';
import ComposerCommandPicker from '../composer/ComposerCommandPicker.vue';
import ComposerReferencePicker from '../composer/ComposerReferencePicker.vue';
import type { WorkbenchBrowserLink } from '../../service/browser-link-routing.js';
import type { OpenSessionReference } from '../../util/session-reference.js';

const props = defineProps<{
  pane: 'main' | 'aside';
  connection: 'ready' | 'offline' | 'reconnecting';
  controller: WorkspaceSessionPaneView;
  openBrowserLink?: (link: WorkbenchBrowserLink, alternate: boolean) => boolean;
  isCurrentWorkspace: (scope: WorkbenchBrowserLink['source'] | undefined) => boolean;
  navigateSession?: OpenSessionReference;
  collaborationEnabled?: boolean;
  asideReady?: boolean;
  asideControls?: string;
  asideExpanded?: boolean;
  asideDisabled?: boolean;
  currentHistorySearchReady?: boolean | undefined;
  collaborationOpenSessionId?: string | undefined;
  collaborationSummaries?: readonly NavigationSummary[] | undefined;
  collaborationStatus?: 'idle' | 'loading' | 'ready' | 'failed';
}>();
const paused = computed(() => props.connection !== 'ready');
const state = props.controller.state;
const workspaceTarget = state.workspaceTarget;
function openUrl(url: string, alternate: boolean): boolean {
  const source = workspaceTarget.value;
  return (
    source !== undefined &&
    (props.openBrowserLink?.({ kind: 'url', source, url }, alternate) ?? false)
  );
}
const openFile: WorkspaceSessionPaneView['openAgentFile'] = (
  path,
  line,
  column,
  alternate,
  attachment,
  heading
) => {
  // Links and deliveries already carry file paths, not URL syntax.
  if (paused.value || !props.isCurrentWorkspace(workspaceTarget.value)) return;
  props.controller.openAgentFile(path, line, column, alternate, attachment, heading);
};
const presentation = proxyRefs(props.controller.presentation);
const configuration = proxyRefs(props.controller.configuration);
const runner = proxyRefs(props.controller.runner);
const interactions = props.controller.interactions;
const references = proxyRefs(props.controller.references);
const queueView = props.controller.currentSessionQueue;
const submitting = props.controller.submitting;
const canInterrupt = props.controller.canInterrupt;
const performance = props.controller.performance.current;
const olderHistoryError = props.controller.conversationWindow.paging.olderHistoryError;
const anchoredHistory = props.controller.anchoredHistory;
const readingHistory = anchoredHistory.reading;
const displayedTurns = computed(
  () => anchoredHistory.turns.value ?? presentation.displayedConversationTurns
);
function loadOlderHistory() {
  return readingHistory.value
    ? anchoredHistory.loadOlder()
    : props.controller.conversationWindow.paging.loadOlderConversationTurns();
}
function jumpToLatest() {
  if (readingHistory.value) void anchoredHistory.latest();
  else state.scroll.jumpToLatest();
}
const connected = computed(
  () => props.connection !== 'reconnecting' && props.controller.status.connected()
);
const initialLoadFailed = computed(
  () => !paused.value && !readingHistory.value && state.conversation.initialLoadFailed.value
);
const loadingContent = computed(
  () => !paused.value && !readingHistory.value && props.controller.status.initialContentLoading()
);
const sessionContextKey = props.controller.sessionContextKey;
const attachmentBindings = computed(props.controller.attachmentInput.bindings);
const emit = defineEmits<{
  openCollaboration: [sessionId: string, title: string];
  openSurface: [surface: 'sessions' | 'inspector' | 'terminal'];
  openHistorySearch: [];
  previewAttachment: [attachment: ComposerAttachment];
  reload: [];
}>();
function showCollaboration(id: string): void {
  const session = configuration.selectedSession;
  if (session && session.id === id) emit('openCollaboration', id, sessionTitle(session));
}
const conversationWindow = ref<InstanceType<typeof ConversationWindow>>();
const composer = computed(() => conversationWindow.value?.editor);
const composerToolbar = ref<{ openModelMenu(): boolean }>();
const hasDraftAgent = computed(() =>
  props.controller.runnerOptions.value.some((option) => option.value === configuration.runner)
);
const DraftAgentIcon = () =>
  h('img', {
    class: 'mar-runner-brand-icon',
    'data-runner': configuration.runner,
    src: runnerBrandIcon(configuration.runner),
    alt: ''
  });

let unregisterComposerShortcut: (() => void) | undefined;
let unregisterComposerActions: (() => void) | undefined;
onMounted(() => {
  unregisterComposerShortcut = state.registerShortcuts(
    () => composer.value?.$el,
    () => composerToolbar.value?.openModelMenu() === true
  );
  unregisterComposerActions = props.controller.interactions.registerShortcuts(
    () => composer.value?.editorElement
  );
});

function selectComposerModelEffort(value: string): void {
  props.controller.selectModelEffort(value);
  composer.value?.focus();
}

state.setInputFocus((cursor) => composer.value?.focusAt(cursor));
state.setRangeEditor((start, end, text) => composer.value?.replaceRange(start, end, text) ?? false);
onBeforeUnmount(() => {
  unregisterComposerShortcut?.();
  unregisterComposerActions?.();
  state.setInputFocus(() => undefined);
  state.setRangeEditor(() => false);
});
const history = computed<WindowHistory>(() => ({
  contextKey: sessionContextKey.value,
  historyPruned: state.conversation.historyPruned.value,
  pagingBlocked: paused.value,
  hasOlder: readingHistory.value
    ? anchoredHistory.hasOlder.value
    : state.conversation.nextCursor.value !== null,
  readingHistory: readingHistory.value,
  hasNewer: anchoredHistory.hasNewer.value,
  loadingNewer: anchoredHistory.loadingNewer.value,
  newerError: anchoredHistory.newerError.value,
  initialLoadFailed: initialLoadFailed.value,
  initialNodeOffline: errorCode(state.conversation.initialFailureCause.value) === 'NODE_OFFLINE',
  allowPagingOnReadError: true,
  initialError: initialLoadFailed.value
    ? errorMessage(state.conversation.initialFailureCause.value)
    : undefined,
  loadingOlder: readingHistory.value
    ? anchoredHistory.loadingOlder.value
    : state.conversation.loadingOlder.value,
  olderError: readingHistory.value ? anchoredHistory.olderError.value : olderHistoryError.value,
  hasTurns:
    (readingHistory.value ? displayedTurns.value : state.conversation.turns.value).length > 0,
  following: state.scroll.following.value,
  emptyPrompt: presentation.composerDraftOpen ? 'workspace' : undefined,
  onScrollElement: state.scroll.setElement,
  onScroll: interactions.onComposerScroll,
  onScrollIntent: state.scroll.stopFollowing,
  onLoadOlder: loadOlderHistory,
  onLoadNewer: anchoredHistory.loadNewer,
  onLatest: jumpToLatest,
  onReload: () => emit('reload')
}));
const timeline = computed<WindowTimeline>(() => {
  const { controller } = props;
  return {
    quoteTarget: controller.quoteTarget,
    runs: controller.conversationRuns.value,
    turns: displayedTurns.value,
    // Presentation filters items into new arrays. Geometry follows the cached
    // source window, not the lifetime of those display projections.
    windowIdentity: anchoredHistory.turns.value ?? state.conversation.turns.value,
    historyAnchor: anchoredHistory.anchor.value,
    restoringEntry: anchoredHistory.restoringEntry.value,
    performance: performance.value,
    initialRenderVersion: state.conversation.initialRenderVersion.value,
    captureRenderAnchor: state.scroll.captureRenderAnchor,
    workspaceRoot: controller.selectedWorkspace.value?.path,
    openUrl: props.openBrowserLink ? openUrl : undefined,
    navigateSession: props.navigateSession,
    imageResourceUrl: controller.imageResourceUrl.value,
    loading: paused.value || controller.loading.value || submitting.value,
    imageAttachments: controller.images.attachments,
    userInputQuestions,
    userInputAnswer: controller.userInput.answer,
    userInputSubmitted: controller.userInput.submitted,
    planContinuation:
      paused.value || readingHistory.value ? undefined : controller.activePlanContinuation.value,
    nodeReady: !paused.value && !readingHistory.value && presentation.nodeReady,
    toolChangeEnabled: !paused.value && presentation.nodeReady,
    rewindEnabled: !paused.value && !readingHistory.value && presentation.rewindConversationEnabled,
    rollbackEnabled:
      !paused.value && !readingHistory.value && presentation.rollbackConversationEnabled,
    onInitialRendered: state.conversation.confirmInitialRender,
    onOpenImage: controller.images.open,
    onImageUnavailable: controller.images.markUnavailable,
    onOpenFile: openFile,
    onOpenFileChange: controller.openFileChange,
    onSetAnswer: controller.userInput.setAnswer,
    onSubmitInput: controller.userInput.submit,
    onImplementPlan: controller.plan.implementPlan,
    onCopy: controller.copyMessage,
    onRewind: controller.rewindConversation,
    onRollback: controller.rollbackConversation,
    onDecideApproval: controller.approvals.decideApproval
  };
});
const composerBindings = computed<WindowComposer | undefined>(() => {
  if (!presentation.composerSessionOpen) return;
  const { controller } = props;
  return {
    input: state.draft.input.value,
    'onUpdate:input': (value) => (state.draft.input.value = value),
    placeholder: paused.value
      ? ''
      : runner.selectedCommand
        ? translate('generated.workbenchSurface.run', { value0: runner.selectedCommand.id })
        : controller.nodeManifest.value === undefined && controller.status.manifestLoading.value
          ? translate('generated.workspaceInspector.loading')
          : translate('generated.workbenchSurface.typeForCommandsToReferenceWorkspaceFiles', {
              value0: runnerLabel(configuration.activeRunner)
            }),
    working: !loadingContent.value && presentation.composerWorking,
    workingLabel: presentation.composerWorkingLabel,
    workingBusy: connected.value && presentation.composerWorkingBusy,
    elapsedLabel: connected.value ? presentation.workingElapsedLabel : '',
    readonly: paused.value || presentation.composerInputDisabled,
    dropTarget: state.draggingAttachments.value,
    mobileViewport: controller.mobileViewport.value,
    commandStates: runner.activeCommandStates,
    loading: controller.loading.value,
    submitting: submitting.value,
    skillTokens: state.draft.skillTokens.value,
    fileReferences: state.draft.references.value,
    secretClient: controller.secretClient.value,
    secretContext: sessionContextKey.value,
    'onUpdate:fileReferences': (next) => {
      state.draft.references.value = next;
    },
    completion: controller.completion.value,
    completionBlocked:
      runner.commandPickerOpen ||
      references.open ||
      runner.selectedCommand !== undefined ||
      presentation.composerAttachmentsPending,
    onSubmit: controller.sendMessage,
    onInput: interactions.onComposerInput,
    onKeydown: interactions.onComposerKeydown,
    onCursor: interactions.onComposerCursor,
    onDismissPickers: interactions.dismissPickers,
    ...attachmentBindings.value,
    onCloseCommand: controller.closeCommandState,
    onRemoveSkill: state.skillTokens.remove,
    onRemoveReference: controller.references.remove
  };
});
</script>

<template>
  <section
    class="conversation-panel"
    :aria-label="translate('generated.workbenchSurface.agentConversation')"
  >
    <template v-if="presentation.sessionPaneOpen">
      <ConversationHeader
        v-if="presentation.composerSessionOpen"
        :offline="paused"
        :pane="pane"
        :session="configuration.selectedSession"
        :runner="configuration.activeRunner"
        :files-ready="controller.filesReady.value"
        :terminal-ready="controller.terminalReady.value"
        :aside-ready="asideReady"
        :aside-controls="asideControls"
        :aside-expanded="asideExpanded"
        :aside-disabled="asideDisabled"
        :current-history-search-ready="currentHistorySearchReady"
        :runner-icon="runnerBrandIcon"
        :session-title="sessionTitle"
        :content-search-ready="controller.filesReady.value"
        @open-surface="emit('openSurface', $event)"
        @open-history-search="emit('openHistorySearch')"
        @open-collaboration="showCollaboration"
      >
        <template v-if="$slots['session-menu']" #session-menu="menu">
          <slot name="session-menu" v-bind="menu" />
        </template>
        <template #collaboration="{ sessionId }">
          <WorkspaceCollaborationButton
            v-if="workspaceTarget && collaborationEnabled"
            :key="sessionId"
            :session-id="sessionId"
            :open="collaborationOpenSessionId === sessionId"
            :summary="collaborationSummaries?.find((item) => item.anchorSessionId === sessionId)"
            :status="collaborationStatus ?? 'idle'"
            @show="showCollaboration"
          />
        </template>
      </ConversationHeader>
      <ConversationWindow
        ref="conversationWindow"
        :history="history"
        :timeline="timeline"
        :composer="composerBindings"
        :disconnected="!connected"
        :node-offline="connection === 'offline'"
        :pending="loadingContent"
      >
        <template v-if="presentation.canUseComposer && hasDraftAgent" #empty-description>
          <I18nT
            class="draft-session-description"
            tag="div"
            keypath="conversationEmpty.workspace.createWithAgent"
            scope="global"
          >
            <template #agent>
              <MarDropdown
                class="draft-agent-dropdown"
                :placement="controller.mobileViewport.value ? 'top' : 'bottom'"
                :disabled="
                  controller.runnerProfilesLoading.value || presentation.sessionControlsBusy
                "
                @command="
                  $event !== configuration.runner && controller.composer.selectRunner($event)
                "
              >
                <MarButton
                  text
                  class="draft-agent-trigger mar-icon-action"
                  :icon="DraftAgentIcon"
                  :loading="controller.runnerProfilesLoading.value"
                  :aria-label="
                    translate('conversationEmpty.workspace.changeAgent', {
                      agent: configuration.runnerLabel
                    })
                  "
                >
                  <span class="draft-agent-label">
                    <span>{{ configuration.runnerLabel }}</span>
                    <MarIcon name="chevron-down" />
                  </span>
                </MarButton>
                <template #dropdown>
                  <MarDropdownMenu :aria-label="translate('common.runner')">
                    <MarDropdownItem
                      v-for="option in controller.runnerOptions.value"
                      :key="option.value"
                      :command="option.value"
                      :aria-current="option.value === configuration.runner ? 'true' : undefined"
                    >
                      <img
                        class="mar-runner-brand-icon"
                        :data-runner="option.value"
                        :src="runnerBrandIcon(option.value)"
                        alt=""
                      />
                      <span>{{ option.label }}</span>
                    </MarDropdownItem>
                  </MarDropdownMenu>
                </template>
              </MarDropdown>
            </template>
          </I18nT>
        </template>
        <template #queue>
          <ComposerQueue
            :image-resource-url="controller.imageResourceUrl.value"
            :open-attachment="(file) => openFile(file.path, undefined, undefined, false, file)"
            :items="queueView.items"
            :paused="queueView.paused"
            :loading="paused || controller.loading.value || submitting"
            :editing-queue-item-id="state.queue.editingQueueItemId.value"
            :editing-content="state.queue.editingContent.value"
            :goal="controller.activeGoal.value"
            @drag-start="state.queue.draggingQueueItemId.value = $event"
            @reorder="controller.queueActions.reorder"
            @edit="state.queue.startEditing($event)"
            @cancel-edit="state.queue.finishEditing()"
            @update-content="state.queue.editingContent.value = $event"
            @save="controller.queueActions.save"
            @execute="
              (item, editedContent) =>
                controller.queueActions.execute(item as WorkspaceQueueItem, editedContent)
            "
            @delete-item="controller.queueActions.remove"
            @save-goal="controller.editGoal"
            @clear-goal="controller.clearGoal"
          />
        </template>
        <template #toolbar>
          <ComposerToolbar
            :submitting="submitting"
            v-if="presentation.canUseComposer"
            :inert="paused"
            ref="composerToolbar"
            model-shortcut
            :draft-session-open="false"
            :runner="configuration.runner"
            :runner-options="controller.runnerOptions.value"
            :runner-loading="controller.runnerProfilesLoading.value"
            :runner-disabled="!controller.draftOpen.value || controller.loading.value || submitting"
            :runner-label="configuration.runnerLabel"
            :model-effort-selection="configuration.modelEffortSelection"
            :model-effort-label="configuration.modelEffortLabel"
            :selected-model="configuration.modelId"
            :selected-effort="configuration.effort"
            :models="configuration.models"
            :efforts="configuration.efforts"
            :access="configuration.access"
            :access-label="configuration.accessLabel"
            :access-options="configuration.accessOptions"
            :configuration-disabled="presentation.composerConfigurationDisabled"
            :access-disabled="presentation.composerAccessDisabled"
            :fast-enabled="runner.codexFastEnabled"
            :context-usage="state.conversation.contextUsage.value"
            :context-usage-label="presentation.contextUsageLabel"
            :can-compact-context="presentation.canCompactContext"
            :mobile-viewport="controller.mobileViewport.value"
            :active-run="presentation.activeComposerRun"
            :context-key="sessionContextKey"
            :interrupt-visible="presentation.interruptVisible"
            :can-interrupt="canInterrupt"
            :input-has-content="
              state.draft.input.value.trim().length > 0 ||
              state.draft.skillTokens.value.length > 0 ||
              state.draft.references.value.length > 0 ||
              state.attachments.attachments.value.length > 0
            "
            :has-selected-command="runner.selectedCommand !== undefined"
            :loading="controller.composerSendBlocked.value"
            :attachments-pending="presentation.composerAttachmentsPending"
            :effort-label="controller.effortLabel"
            @files="attachmentBindings.onAttachText"
            @update-model-effort="selectComposerModelEffort"
            @update-access="controller.selectAccess"
            @compact="controller.context.compactCurrentContext"
            @stop="controller.runControl.stopActiveRun"
            @send="controller.sendMessage()"
            @steer="controller.sendMessage('REPLACE_CURRENT')"
          />
        </template>
        <template #attachments>
          <ComposerAttachments
            :remove-disabled="paused"
            :attachments="state.attachments.attachments.value"
            @preview="emit('previewAttachment', $event)"
            @remove-attachment="state.attachments.remove"
          />
        </template>
        <template v-if="!paused" #picker>
          <ComposerCommandPicker
            :open="runner.commandPickerOpen"
            :commands="runner.pickerKind === 'runner' ? runner.visibleCommands : []"
            :skills="runner.pickerKind === 'runner' ? runner.visibleSkills : []"
            :quick-prompts="runner.pickerKind === 'quick-prompt' ? runner.visibleQuickPrompts : []"
            :quick-prompts-loading="controller.status.promptsLoading.value"
            :quick-prompts-failed="controller.status.promptsFailed.value"
            :picker-kind="runner.pickerKind"
            :skills-enabled="true"
            :skills-loading="controller.status.skillsLoading.value"
            :skills-failed="controller.status.skillsFailed.value"
            :active-index="runner.activeCommandIndex"
            :loading="controller.runnerProfilesLoading.value"
            :failed="controller.runnerProfilesFailed.value"
            @activate="runner.activeCommandIndex = $event"
            @select="controller.selectCommand"
            @select-skill="controller.selectSkill"
            @select-quick-prompt="controller.selectQuickPrompt"
          />
          <ComposerReferencePicker
            :open="references.open"
            :candidates="references.candidates"
            :active-index="references.activeIndex"
            :loading="references.loading"
            :query="references.match?.query ?? ''"
            :session-enabled="true"
            :session-ready="references.sessionAvailable()"
            :file-ready="controller.filesReady.value"
            :session-only="references.match?.sessionOnly ?? false"
            :session-loading="references.sessionLoading"
            :file-error="references.fileError"
            :capacity-exceeded="references.capacityExceeded"
            :session-error="references.sessionError"
            :file-more="references.fileMore"
            :session-more="references.sessionMore"
            @activate="references.activeIndex = $event"
            @select="interactions.selectReference"
          />
        </template>
      </ConversationWindow>
    </template>
  </section>
</template>

<style scoped>
.conversation-panel {
  position: relative;
  display: flex;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  background: var(--mar-conversation-canvas);
}

@media (max-width: 767px) {
  .conversation-panel:has(> :deep(.is-workspace-welcome)) {
    overflow: auto;
    overscroll-behavior: contain;
  }
}

.draft-session-description {
  max-width: 100%;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
}

.draft-agent-dropdown {
  max-width: 100%;
}

.draft-agent-trigger.mar-icon-action {
  /* Center the row within the touch target while keeping the label's inline baseline. */
  display: inline-grid;
  grid-auto-flow: column;
  align-content: center;
  align-items: baseline;
  padding-inline: 0.35rem;
  color: var(--mar-text-primary);
  font: inherit;
}

.draft-agent-trigger :deep(.mar-ui-button__icon) {
  align-self: center;
}

.draft-agent-label {
  display: inline-flex;
  align-items: baseline;
  gap: 0.375rem;
}

.draft-agent-label :deep(.mar-icon) {
  align-self: center;
  color: var(--mar-text-secondary);
}

@media (max-width: 767px) {
  .draft-agent-trigger {
    min-block-size: 36px;
  }
}
</style>
