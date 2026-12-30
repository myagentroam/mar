<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  shallowRef,
  useId,
  useTemplateRef,
  watch
} from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { readOverflowText } from '@myagentroam/mar-ui/tooltip';
import type { SessionCollaborationEdge } from '@myagentroam/protocol';
import type { RunnerProfile } from '../../model/workbench.js';
import { effortPresentation } from '../../util/workbench-presentation.js';
import type { CollaborationMessagePreview } from '../../service/collaboration-message-preview.js';
import type {
  NavigationSession,
  NavigationSnapshot
} from '../../service/session-navigation-projection.js';
import type { CollaborationViewMode } from '../../util/collaboration-view.js';
import { currentLocale, translate } from '../../service/locale-preference-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import AgentMarkdown from '../conversation/AgentMarkdown.vue';
import WorkspaceCollaborationCanvas from './WorkspaceCollaborationCanvas.vue';

/** Owns per-open canvas and inspector selection and the cancellable message preview. Workspace Watch owns graph and board data. */
const props = defineProps<{
  anchor: string;
  title: string;
  profiles: readonly Pick<RunnerProfile, 'runner' | 'models'>[];
  snapshot: NavigationSnapshot | undefined;
  status: 'idle' | 'loading' | 'ready' | 'failed';
  canRetry: boolean;
  readMessage: (sessionId: string, signal: AbortSignal) => Promise<CollaborationMessagePreview>;
}>();
const emit = defineEmits<{
  close: [];
  retry: [];
  board: [sessionId: string | undefined];
  open: [sessionId: string, destination: 'main' | 'aside'];
}>();
// Start with running sessions on every open, independently of network size or activity.
const viewMode = shallowRef<CollaborationViewMode>('running');
const currentGraph = shallowRef<{
  readonly sessions: readonly NavigationSession[];
  readonly sharing: NonNullable<NavigationSnapshot['collaboration']>['sharing'];
  readonly omittedFollowedBoards: NonNullable<NavigationSnapshot['collaboration']>['sharing'];
  readonly truncated: boolean;
}>();
type InspectorMode = 'message' | 'board';
const inspectorMode = shallowRef<InspectorMode>('message');
const inspectorOptions = computed(
  () =>
    [
      { value: 'message', label: translate('collaboration.recentMessage') },
      { value: 'board', label: translate('collaboration.whiteboard') }
    ] as const
);
const messageSessionId = shallowRef(props.anchor);
const boardEdge = shallowRef<SessionCollaborationEdge>();
const showOwnBoard = shallowRef(false);
const selectedEdge = computed(() =>
  inspectorMode.value === 'board' ? boardEdge.value : undefined
);
const selectedSession = computed(() =>
  selectedEdge.value === undefined ? messageSessionId.value : undefined
);
const refreshMessage = shallowRef(0);

function selectSession(id: string) {
  if (messageSessionId.value === id && inspectorMode.value === 'message') refreshMessage.value++;
  messageSessionId.value = id;
  boardEdge.value = undefined;
  showOwnBoard.value = false;
  inspectorMode.value = 'message';
}

function selectBoardEdge(edge: SessionCollaborationEdge) {
  // A sharing edge identifies a board, not a new conversation preview target.
  boardEdge.value = edge;
  inspectorMode.value = 'board';
}
const followedBoard = computed(() => {
  const graph = currentGraph.value;
  const sessionId = selectedSession.value;
  if (graph && sessionId !== undefined) {
    return (
      graph.sharing.find((edge) => edge.followerSessionId === sessionId) ??
      graph.omittedFollowedBoards.find((edge) => edge.followerSessionId === sessionId)
    )?.ownerSessionId;
  }
});
const boardId = computed(
  () =>
    selectedEdge.value?.ownerSessionId ??
    (showOwnBoard.value ? undefined : followedBoard.value) ??
    selectedSession.value ??
    props.anchor
);
const anchorTitle = useTemplateRef<HTMLElement>('anchorTitle');
const boardHeading = useTemplateRef<HTMLElement>('boardHeading');
const boardHeadingLabel = useTemplateRef<HTMLElement>('boardHeadingLabel');
const boardKindId = useId();
const boardSwitch = useTemplateRef<InstanceType<typeof MarButton>>('boardSwitch');
const mobileHistory = createMobileLayerHistoryService({
  isOpen: () => true,
  close: () => emit('close')
});
onMounted(mobileHistory.start);
onBeforeUnmount(mobileHistory.dispose);
watch(
  () => props.snapshot,
  (snapshot) => {
    if (!snapshot) return;
    const tree = snapshot.tree;
    const graph = snapshot.collaboration;
    if (!tree || !graph || tree.anchorSessionId !== props.anchor) {
      currentGraph.value = undefined;
      return;
    }
    const sessions = [
      graph.anchor,
      ...(tree.parent ? [tree.parent] : []),
      ...tree.nodes,
      ...graph.peers
    ];
    currentGraph.value = {
      sessions: [...new Map(sessions.map((session) => [session.id, session])).values()],
      sharing: graph.sharing,
      omittedFollowedBoards: graph.omittedFollowedBoards ?? [],
      truncated: graph.truncated
    };
  },
  { immediate: true }
);
// Workspace Watch reads one board at a time, only while the board view is open.
watch(
  () => (inspectorMode.value === 'board' ? boardId.value : undefined),
  (id) => emit('board', id),
  { immediate: true }
);
watch(followedBoard, async (ownerId) => {
  const button = boardSwitch.value?.ref;
  if (ownerId !== undefined || !button || button.ownerDocument.activeElement !== button) return;
  // A live detach can remove the focused switch. Restore focus after the board title updates.
  await nextTick();
  if (button.ownerDocument.activeElement === button.ownerDocument.body) {
    boardHeading.value?.focus({ preventScroll: true });
  }
});

const names = computed(
  () => new Map(currentGraph.value?.sessions.map((session) => [session.id, session]))
);
const messageSession = computed(() => names.value.get(messageSessionId.value));
const messageModel = computed(() => {
  const session = messageSession.value;
  if (!session?.modelId) return;
  const profile = props.profiles.find(({ runner }) => runner === session.runner);
  const label = profile?.models.find(({ id }) => id === session.modelId)?.label || session.modelId;
  return session.effort ? `${label} ${effortPresentation(session.effort)}` : label;
});
const messageTarget = computed(() =>
  inspectorMode.value === 'message' && props.status === 'ready'
    ? messageSession.value?.id
    : undefined
);
const message = shallowRef<CollaborationMessagePreview | { kind: 'failed' }>();
const messageHeading = useTemplateRef<HTMLElement>('messageHeading');
const messageRetry = useTemplateRef<InstanceType<typeof MarButton>>('messageRetry');

function retryMessage() {
  const button = messageRetry.value?.ref;
  // Move focus before the retry removes the active button; do not refocus on response.
  if (button && button.ownerDocument.activeElement === button) {
    messageHeading.value?.focus({ preventScroll: true });
  }
  refreshMessage.value++;
}

watch(
  [messageTarget, refreshMessage],
  async ([sessionId], _previous, onCleanup) => {
    message.value = undefined;
    if (sessionId === undefined) return;
    const abort = new AbortController();
    onCleanup(() => abort.abort());
    try {
      const result = await props.readMessage(sessionId, abort.signal);
      if (!abort.signal.aborted) message.value = result;
    } catch {
      if (!abort.signal.aborted) message.value = { kind: 'failed' };
    }
  },
  { immediate: true }
);

const boardOwner = computed(() => names.value.get(boardId.value));
const boardUnsupported = computed(
  () => boardOwner.value !== undefined && boardOwner.value.runner !== 'mar-agent'
);
const board = computed(() => {
  if (!boardId.value || props.status !== 'ready') return undefined;
  const result = props.snapshot?.collaboration?.board;
  return result?.sessionId === boardId.value ? result : result === null ? null : undefined;
});
const boardTitle = computed(() => board.value?.title ?? boardOwner.value?.title);
const boardKind = computed(() => {
  const edge = selectedEdge.value;
  if (!edge) {
    return !showOwnBoard.value && followedBoard.value ? 'followedBoard' : 'ownBoard';
  }
  // A previously selected edge can keep its board open after sharing ends.
  const graph = currentGraph.value;
  const active = [graph?.sharing, graph?.omittedFollowedBoards].some((edges) =>
    edges?.some(
      ({ ownerSessionId, followerSessionId }) =>
        ownerSessionId === edge.ownerSessionId && followerSessionId === edge.followerSessionId
    )
  );
  return active ? 'followedBoard' : undefined;
});
const switchBoardLabel = computed(() =>
  translate(showOwnBoard.value ? 'collaboration.showFollowedBoard' : 'collaboration.showOwnBoard')
);
const boardHistory = computed(() => {
  const details = new Map(
    props.snapshot?.collaboration?.boardChangeDetails?.map((change) => [change.revision, change])
  );
  return (
    board.value?.recentChanges.map((change) => ({
      ...change,
      detail: details.get(change.revision)
    })) ?? []
  );
});
const operationLabels = {
  add: 'collaboration.changeAdd',
  update: 'collaboration.changeUpdate',
  del: 'collaboration.changeDelete',
  clear: 'collaboration.changeClear'
} as const;

function switchBoard() {
  if (selectedEdge.value !== undefined || followedBoard.value === undefined) return;
  showOwnBoard.value = !showOwnBoard.value;
}

function readClippedBoardTitle() {
  const label = boardHeadingLabel.value;
  if (label && label.clientHeight > 0 && label.scrollHeight > label.clientHeight) {
    return label.textContent?.trim() || undefined;
  }
}

function time(at: number) {
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: 'short',
    timeStyle: 'short'
  }).format(at);
}
</script>

<template>
  <MarDialog
    v-if="anchor"
    :model-value="true"
    :title="translate('collaboration.title')"
    width="min(1080px, calc(100vw - 32px))"
    align-center
    append-to-body
    @update:model-value="(open) => !open && emit('close')"
  >
    <template #header="{ titleId, titleClass }">
      <div class="collaboration-heading">
        <h2 :id="titleId" :class="titleClass">{{ translate('collaboration.title') }}</h2>
        <p ref="anchorTitle" v-tooltip="() => readOverflowText(anchorTitle)" class="clip-title">
          {{ title }}
        </p>
      </div>
    </template>
    <div
      v-if="!currentGraph"
      class="collaboration-placeholder"
      :aria-busy="status !== 'failed' && status !== 'ready'"
    >
      <div v-if="status === 'failed'" class="collaboration-feedback" role="status">
        {{ translate('collaboration.unavailable') }}
        <MarButton v-if="canRetry" link @click="emit('retry')">{{
          translate('sessionGroups.retry')
        }}</MarButton>
      </div>
      <span v-else-if="status === 'ready'">{{ translate('collaboration.missing') }}</span>
      <span v-else role="status" :aria-label="translate('collaboration.loading')">
        <MarBusyIndicator class="mar-read-loading-indicator" aria-hidden="true" />
      </span>
    </div>
    <template v-else>
      <div
        v-if="status === 'failed' || currentGraph.truncated"
        class="collaboration-feedback"
        role="status"
      >
        {{
          translate(status === 'failed' ? 'collaboration.unavailable' : 'collaboration.truncated')
        }}
        <MarButton v-if="canRetry" link @click="emit('retry')">{{
          translate('sessionGroups.retry')
        }}</MarButton>
      </div>
      <div class="collaboration-body">
        <WorkspaceCollaborationCanvas
          v-model="viewMode"
          :anchor="anchor"
          :selected="selectedSession"
          :selected-edge="selectedEdge"
          :sessions="currentGraph.sessions"
          :sharing="currentGraph.sharing"
          :truncated="currentGraph.truncated"
          :show-activity="status !== 'failed'"
          :can-open-session="status === 'ready'"
          @select="selectSession"
          @board="selectBoardEdge"
          @open="
            (sessionId, destination) => status === 'ready' && emit('open', sessionId, destination)
          "
        />
        <div class="collaboration-inspector">
          <div class="inspector-toolbar">
            <MarSegmented
              v-model="inspectorMode"
              :label="translate('collaboration.inspectorMode')"
              :options="inspectorOptions"
              block
            />
          </div>
          <section
            v-if="inspectorMode === 'message'"
            :key="messageSessionId"
            class="inspector-content"
            :aria-label="translate('collaboration.recentMessage')"
          >
            <div class="message-heading">
              <h3 v-if="messageSession" ref="messageHeading" class="message-title" tabindex="-1">
                {{ messageSession.title }}
              </h3>
              <MarTag v-if="messageModel" class="message-model" type="info" effect="plain">{{
                messageModel
              }}</MarTag>
              <small v-if="message?.kind === 'message' && message.at !== undefined">
                {{ time(message.at) }}
              </small>
            </div>
            <AgentMarkdown
              v-if="message?.kind === 'message'"
              :content="message.text"
              read-only-preview
            />
            <div v-else class="inspector-state">
              <div
                v-if="message?.kind === 'failed' || status === 'failed'"
                class="collaboration-feedback"
                role="status"
              >
                {{ translate('collaboration.messageUnavailable') }}
                <MarButton v-if="messageTarget" ref="messageRetry" link @click="retryMessage">{{
                  translate('sessionGroups.retry')
                }}</MarButton>
              </div>
              <p v-else-if="message?.kind === 'empty'" role="status">
                {{ translate('collaboration.emptyMessage') }}
              </p>
              <p v-else-if="message?.kind === 'window-exhausted'" role="status">
                {{ translate('collaboration.messageOutsideWindow') }}
              </p>
              <p v-else-if="status === 'ready' && !messageSession" role="status">
                {{ translate('collaboration.missing') }}
              </p>
              <span v-else role="status" :aria-label="translate('collaboration.messageLoading')">
                <MarBusyIndicator class="mar-read-loading-indicator" aria-hidden="true" />
              </span>
            </div>
          </section>
          <section
            v-else
            class="inspector-content"
            :aria-label="translate('collaboration.whiteboard')"
          >
            <div class="board-heading">
              <h3
                v-if="boardTitle"
                ref="boardHeading"
                v-tooltip="readClippedBoardTitle"
                class="board-title"
                :aria-describedby="boardKind ? boardKindId : undefined"
                tabindex="0"
              >
                <span class="board-title-icon" aria-hidden="true"
                  ><MarIcon name="collection"
                /></span>
                <span ref="boardHeadingLabel" class="board-title-label">{{ boardTitle }}</span>
              </h3>
              <MarTag
                v-if="boardKind"
                :id="boardKindId"
                class="board-kind"
                :class="{ 'board-kind--followed': boardKind === 'followedBoard' }"
                type="info"
                effect="plain"
              >
                {{ translate(`collaboration.${boardKind}`) }}
              </MarTag>
              <MarButton
                v-if="followedBoard"
                ref="boardSwitch"
                v-tooltip="switchBoardLabel"
                class="board-switch mar-icon-action"
                icon="swap"
                text
                :aria-label="switchBoardLabel"
                @click="switchBoard"
              />
            </div>
            <div v-if="!board || boardUnsupported" class="inspector-state">
              <p v-if="boardUnsupported" role="status">
                {{ translate('collaboration.noBoard') }}
              </p>
              <p v-else-if="status === 'failed' || board === null" role="status">
                {{ translate('collaboration.boardUnavailable') }}
              </p>
              <span v-else role="status" :aria-label="translate('collaboration.boardLoading')">
                <MarBusyIndicator class="mar-read-loading-indicator" aria-hidden="true" />
              </span>
            </div>
            <template v-else>
              <ul v-if="board.entries.length" class="board-entries">
                <li v-for="entry in board.entries" :key="entry.id">{{ entry.content }}</li>
              </ul>
              <p v-else :class="{ 'inspector-state': !boardHistory.length }">
                {{ translate('collaboration.emptyBoard') }}
              </p>
              <section v-if="boardHistory.length" class="board-changes">
                <h4>{{ translate('collaboration.recentChanges') }}</h4>
                <ul>
                  <li v-for="change in boardHistory" :key="change.revision">
                    <small
                      >{{ time(change.at)
                      }}<template v-if="change.actorTitle">
                        · {{ change.actorTitle }}</template
                      ></small
                    >
                    <template v-if="change.detail">
                      <ul class="board-change-operations">
                        <li v-for="(operation, index) in change.detail.operations" :key="index">
                          <div class="board-change-kind">
                            {{ translate(operationLabels[operation.op]) }}
                            <small v-if="'id' in operation">· {{ operation.id }}</small>
                          </div>
                          <template v-if="'content' in operation">
                            <div v-if="operation.content">{{ operation.content }}</div>
                            <small v-if="operation.content === null">{{
                              translate('collaboration.changeEntryNotRetained')
                            }}</small>
                            <small v-if="operation.contentTruncated">{{
                              translate('collaboration.changeContentTruncated')
                            }}</small>
                          </template>
                        </li>
                      </ul>
                      <small v-if="change.detail.omittedOperations">
                        {{
                          translate('collaboration.changeOperationsOmitted', {
                            count: change.detail.omittedOperations
                          })
                        }}
                      </small>
                    </template>
                    <div v-else>{{ change.summary }}</div>
                  </li>
                </ul>
              </section>
            </template>
          </section>
        </div>
      </div>
    </template>
  </MarDialog>
</template>

<style scoped>
.collaboration-heading {
  min-width: 0;
}
.collaboration-heading h2 {
  font-weight: 400;
}
.collaboration-heading p {
  margin: 0.25rem 0 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.clip-title {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.collaboration-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(16rem, 28%);
  min-height: min(32rem, 66dvh);
  border: 1px solid var(--mar-border-subtle);
  border-radius: var(--mar-radius-surface);
  overflow: clip;
}
.collaboration-inspector {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-height: min(32rem, 66dvh);
  border-inline-start: 1px solid var(--mar-border-subtle);
}
.inspector-toolbar {
  padding: 0.5rem 0.75rem;
}
.inspector-content {
  min-block-size: 0;
  min-inline-size: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 1rem;
  overflow-wrap: anywhere;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
}
.inspector-content > :not(.inspector-state) {
  flex-shrink: 0;
}
.message-heading {
  margin-block-end: 0.75rem;
}
.message-model {
  display: flex;
  inline-size: fit-content;
  margin-block: 0.25rem;
}
.message-heading:empty {
  display: none;
}
.message-title {
  margin: 0;
  font-size: var(--mar-font-size-body);
  font-weight: 400;
}
.inspector-state {
  display: grid;
  flex: 1 0 auto;
  place-items: center;
  text-align: center;
}
.inspector-state > * {
  margin: 0;
}
.inspector-state .collaboration-feedback {
  justify-content: center;
  margin-block-end: 0;
}
.board-heading {
  display: flex;
  align-items: start;
  gap: 0.375rem;
  margin: 0 0 0.375rem;
}
.board-heading .board-title {
  display: flex;
  align-items: start;
  gap: 0.375rem;
  min-width: 0;
  margin: 0;
  font-size: var(--mar-font-size-body);
  font-weight: 400;
  line-height: 1.5;
}
.board-switch {
  flex: none;
  margin-inline-start: auto;
}
.board-kind.board-kind--followed {
  /* Use the collaboration accent, not the green reserved for running sessions. */
  --mar-ui-tag-text-color: var(--mar-color-accent);
  --mar-ui-tag-border-color: color-mix(
    in srgb,
    var(--mar-color-accent) 28%,
    var(--mar-color-accent-bg)
  );
  background: var(--mar-color-accent-bg);
}
.board-title-icon {
  flex: none;
  display: grid;
  place-items: center;
  block-size: 1lh;
  color: var(--mar-text-secondary);
}
.board-title-label {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  /* Legacy clamping preserves scroll height for the overflow-only tooltip. */
  -webkit-line-clamp: 2;
  min-inline-size: 0;
  overflow: clip;
}
.collaboration-inspector small {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.collaboration-inspector p {
  font-size: var(--mar-font-size-body);
}
.collaboration-placeholder {
  min-height: 14rem;
  display: grid;
  place-items: center;
  color: var(--mar-text-secondary);
}
.collaboration-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.375rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.collaboration-inspector ul {
  list-style: none;
  margin: 0 0 0.875rem;
  padding: 0;
}
.board-entries li,
.board-changes > ul > li {
  padding: 0.625rem 0;
  border-bottom: 1px solid var(--mar-border-subtle);
  white-space: pre-wrap;
}
.collaboration-inspector .board-change-operations {
  display: grid;
  gap: 0.5rem;
  margin: 0.375rem 0 0;
}
.board-change-kind {
  font-weight: 500;
}
.board-change-kind small {
  font-weight: 400;
}
.board-changes h4 {
  margin: 0;
  font-size: var(--mar-font-size-body);
  font-weight: 400;
}
@media (max-width: 767px) {
  .collaboration-body {
    grid-template-columns: minmax(0, 1fr);
  }
  .collaboration-body > :first-child {
    min-height: min(25rem, 49dvh);
  }
  .collaboration-inspector {
    min-height: 0;
    max-height: none;
    border-inline-start: 0;
    border-top: 1px solid var(--mar-border-subtle);
  }
  .inspector-content {
    overflow: visible;
  }
  .inspector-state {
    /* The stacked inspector has no canvas height to fill. */
    min-block-size: 5rem;
  }
}
</style>
