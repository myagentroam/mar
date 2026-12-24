<script setup lang="ts">
import MiniAppArtifact from '../mini-apps/MiniAppArtifact.vue';
import '@myagentroam/mar-ui/disclosure.css';
import { MarCheckbox, MarCheckboxGroup } from '@myagentroam/mar-ui/checkbox';
import { MarRadio, MarRadioGroup } from '@myagentroam/mar-ui/radio';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import './conversation-detail.css';
import '../../styles/file-change-colors.css';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import type { ConversationHistoryReadingAnchor } from '../../model/workbench.js';
import ConversationQuoteMenu from './ConversationQuoteMenu.vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';
import {
  imageGenerationStatus,
  skillLoadNames,
  skillLoadStatus,
  toolPresentation,
  toolPresentationStatus
} from '../../util/tool-presentation.js';
import { composerMessagePresentation } from '../../util/composer-message.js';
import { translate } from '../../service/locale-preference-service.js';
import { vHistoryMatch } from '../../service/conversation-history-highlight-service.js';
import { liveReplyAppend } from '../../service/conversation-projection-service.js';
import { vReplyReveal } from '../../service/conversation-reply-reveal.js';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onBeforeUpdate,
  onUpdated,
  provide,
  ref,
  watch
} from 'vue';
import { createConversationDisclosure } from '../../service/conversation-disclosure-service.js';
import { createConversationRenderWindow } from '../../service/conversation-render-window-service.js';
import { entryKey, WINDOW_THRESHOLD } from '../../util/conversation-render-window.js';
import { animateContent, revealBatchLimit } from '@myagentroam/markdown-preview/reveal';
import AgentMarkdown from './AgentMarkdown.vue';
import {
  CONVERSATION_MARKDOWN_CACHE_KEY,
  createConversationMarkdownCache
} from '../../util/conversation-markdown-cache.js';
import ConversationUserMessage from './ConversationUserMessage.vue';
import ConversationImageThumbnail from './ConversationImageThumbnail.vue';
import type { ConversationImageAttachment as ImageAttachment } from '../../service/conversation-image-service.js';
import ConversationWorkProcess from './ConversationWorkProcess.vue';
import ConversationRecordIcon from './ConversationRecordIcon.vue';
import ConversationToolDetail from './tool-detail/ConversationToolDetail.vue';
import ConversationDetailPreview from './ConversationDetailPreview.vue';
import ConversationRecordCopy from './ConversationRecordCopy.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import {
  conversationWorkProcessProjection,
  conversationWorkProcessVisibleBlocks,
  conversationWorkProcessBlocks,
  conversationFileChangeResultBlocks,
  nextConversationRenderItemCount,
  visibleProcessPreview,
  type ConversationProcessBlock
} from '../../util/conversation-work-process.js';
import RunnerApprovalCard from './RunnerApprovalCard.vue';
import type { ComposerAttachmentFile, RunPerformance } from '@myagentroam/protocol';
import type { FileChangeEntry } from '../../util/conversation-presentation.js';
import {
  CONVERSATION_RENDER_BATCH_ITEMS,
  conversationPayload,
  conversationItemCount,
  conversationRollbackBoundary,
  conversationRewindTarget,
  conversationTurnHasRunId,
  initialConversationRenderItemCount,
  latestConversationItems
} from '../../util/conversation-history.js';
import {
  type ConversationDisplayItem,
  conversationApproval,
  conversationGroupPreview,
  type ConversationPreviewGroup,
  conversationFileName,
  conversationFileChangeEntries,
  conversationToolEntries,
  conversationReadFileCount,
  conversationItemDetail,
  conversationItemLabel,
  conversationItemText,
  conversationCommandSummary,
  conversationItemCopyText,
  conversationErrorCodeVisible,
  conversationErrorPresentation,
  planExplanation,
  planSteps,
  taskListItems,
  approvalDetail,
  approvalStatusLabel,
  approvalToolLabel,
  approvalReason,
  permissionStopDetail
} from '../../util/conversation-presentation.js';
import type {
  ConversationItem,
  ConversationTurn,
  RunnerCommandState
} from '../../model/workbench.js';
import { userInputOtherAnswerId } from '../../service/conversation-user-input-service.js';
import { absoluteMessageTime } from '../../util/conversation-presentation.js';
import type { AgentRun } from '../../model/workbench.js';
import {
  conversationActivityState,
  completedStepDuration,
  completedConversationDurations
} from '../../util/conversation-activity.js';
import { preciseElapsedDurationLabel } from '../../util/time-presentation.js';
import { isTerminalRunStatus } from '../../util/run-state.js';
import type { OpenSessionReference } from '../../util/session-reference.js';

interface UserInputQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly options: readonly { readonly label: string; readonly value: string }[];
  readonly allowOther: boolean;
  readonly input: 'SINGLE_SELECT' | 'MULTI_SELECT' | 'SHORT_TEXT';
}

type UserInputAnswer = string | readonly string[];

const props = defineProps<{
  readonly quoteTarget?: ComposerQuoteTarget | undefined;
  readonly openUrl?: ((url: string, alternate: boolean) => boolean) | undefined;
  // Only the ordinary Workspace panes supply history navigation for assistant replies.
  readonly navigateSession?: OpenSessionReference | undefined;
  readonly turns: readonly ConversationTurn[];
  readonly performance?: RunPerformance | undefined;
  readonly runs?: readonly Pick<AgentRun, 'id' | 'status' | 'startedAt' | 'completedAt'>[];
  readonly sharerName?: string;
  readonly workspaceRoot: string | undefined;
  readonly imageResourceUrl?: ((path: string) => string) | undefined;
  readonly loading: boolean;
  readonly initializing: boolean;
  readonly initialRenderVersion: number;
  readonly restoringEntry?: string | undefined;
  readonly historyAnchor?: ConversationHistoryReadingAnchor | undefined;
  readonly imageAttachments: (runId: string | null, payload: unknown) => readonly ImageAttachment[];
  readonly userInputQuestions: (payload: unknown) => readonly UserInputQuestion[];
  readonly userInputAnswer: (itemId: string, questionId: string) => UserInputAnswer;
  readonly userInputSubmitted: (itemId: string) => boolean;
  readonly planContinuation: RunnerCommandState | undefined;
  readonly nodeReady: boolean;
  readonly synchronized?: boolean;
  readonly retainKnownActivity?: boolean;
  readonly toolChangeEnabled?: boolean;
  readonly rewindEnabled: boolean;
  readonly hosted?: boolean;
  readonly rollbackEnabled: boolean;
  readonly captureRenderAnchor: (mode?: 'window', landingKey?: string) => () => void;
}>();

provide(CONVERSATION_MARKDOWN_CACHE_KEY, createConversationMarkdownCache());

function markdownCacheIdentity(turn: ConversationTurn, item: ConversationItem): string | undefined {
  if (!isTerminalRunStatus(turn.status) || item.status !== 'COMPLETED') return undefined;
  const run = props.runs?.find((candidate) => candidate.id === turn.runId);
  if (run && !isTerminalRunStatus(run.status)) return undefined;
  // A scalar keeps unchanged history out of Vue updates when another item streams.
  return JSON.stringify([turn.sessionId, turn.id, item.id]);
}

const emit = defineEmits<{
  openFileChange: [entry: FileChangeEntry];
  initialRendered: [version: number];
  openImage: [attachment: ImageAttachment];
  imageUnavailable: [source: string];
  openFile: [
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    attachment?: ComposerAttachmentFile,
    heading?: string
  ];
  setAnswer: [itemId: string, questionId: string, value: UserInputAnswer];
  submitInput: [turn: ConversationTurn, item: ConversationItem];
  implementPlan: [item: ConversationItem];
  copy: [text: string, onSuccess: () => void];
  rewind: [turn: ConversationTurn, item: ConversationItem];
  rollback: [turn: ConversationTurn, item: ConversationItem];
  decideApproval: [runId: string, approvalId: string, decision: 'APPROVED' | 'REJECTED'];
}>();

const timelineElement = ref<HTMLElement>();
let focusedRecord: HTMLElement | undefined;
let previousMotionSession = props.turns[0]?.sessionId;
let previousMotionVersion = props.initialRenderVersion;
let previousMotionReady = (props.synchronized ?? props.nodeReady) && !props.initializing;
// Cached windows retain their payload identities. A new reading surface must not replay
// a recent delta from before mount, session change or reconnection.
let replyLiveSince = performance.now();
let enteringKeys: Set<string> | undefined;
onBeforeUpdate(() => {
  if (typeof document === 'undefined') return;
  const continuingWindow =
    previousMotionReady &&
    previousMotionSession === props.turns[0]?.sessionId &&
    previousMotionVersion === props.initialRenderVersion;
  if (!continuingWindow) replyLiveSince = performance.now();
  const keys = entryKeys.value;
  enteringKeys = undefined;
  if (
    // A cache restore can replace an empty pane in a separate Vue flush.
    // Those rows are already history, not newly arriving messages.
    previousMotionSession !== undefined &&
    continuingWindow &&
    keys.at(-1) !== previousKeys.at(-1) &&
    !props.initializing &&
    !progressiveRenderPending &&
    synchronized.value &&
    !document.hidden &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    // Compare logical entries, not the mounted slice. A virtual scroll and a
    // live append can share one patch without making recycled rows look new.
    const known = new Set(previousKeys);
    const start = keys.findLastIndex((key) => known.has(key)) + 1;
    if (start > 0 || known.size === 0) enteringKeys = new Set(keys.slice(start));
  }
  previousMotionSession = props.turns[0]?.sessionId;
  previousKeys = keys;
  previousMotionVersion = props.initialRenderVersion;
  previousMotionReady = synchronized.value && !props.initializing && !progressiveRenderPending;
  const active = document.activeElement;
  focusedRecord =
    active && active instanceof HTMLElement && timelineElement.value?.contains(active)
      ? active
      : undefined;
});
onUpdated(() => {
  // Moving a keyed group can detach its focused disclosure from the document.
  if (focusedRecord?.isConnected && document.activeElement === document.body)
    focusedRecord.focus({ preventScroll: true });
  focusedRecord = undefined;
  if (enteringKeys && timelineElement.value) {
    let order = 1;
    for (const element of timelineElement.value.querySelectorAll<HTMLElement>('[data-entry-key]')) {
      if (!enteringKeys.has(element.dataset.entryKey!)) continue;
      if (
        enteringKeys.size <= revealBatchLimit &&
        element.closest('.process-content') &&
        element.matches('.command_execution,.tool_call,.file_change,.reasoning')
      ) {
        animateContent(element, 'mar-process-entry', order++);
      }
      element.dataset.contentReveal = 'on';
    }
  }
  enteringKeys = undefined;
});
const renderedItemCount = ref(0);
let renderFrame: number | undefined;
let progressiveRenderPending = false;
let renderGeneration = 0;
let preparedInitialRenderVersion = 0;
let renderedSessionId: string | undefined;

const renderedTurns = computed(() => latestConversationItems(props.turns, renderedItemCount.value));
function isHistoryHit(turn: ConversationTurn, itemId: string): boolean {
  return props.historyAnchor?.segmentId === turn.id && props.historyAnchor.itemId === itemId;
}
const runDurations = computed(() => {
  const labels = new Map<string, string>();
  for (const [turnId, duration] of completedConversationDurations(props.turns)) {
    labels.set(
      turnId,
      translate('conversationActivity.total', { value: preciseElapsedDurationLabel(duration) })
    );
  }
  return labels;
});
const processMetadata = computed(
  () =>
    conversationWorkProcessProjection(
      props.turns,
      [],
      props.runs,
      new Set(runDurations.value.keys())
    ).metadataBlocks
);

const copiedMessage = ref<string>();
const copyResetTimers = new Map<string, ReturnType<typeof setTimeout>>();

function copyItem(turn: ConversationTurn, item: ConversationItem): void {
  const key = `${turn.id}:${item.id}`;
  emit('copy', conversationItemCopyText(item.kind, item.payload), () => {
    const previous = copyResetTimers.get(key);
    if (previous !== undefined) clearTimeout(previous);
    copiedMessage.value = key;
    copyResetTimers.set(
      key,
      setTimeout(() => {
        if (copiedMessage.value === key) copiedMessage.value = undefined;
        copyResetTimers.delete(key);
      }, 500)
    );
  });
}

function cancelProgressiveRender(): void {
  renderGeneration += 1;
  progressiveRenderPending = false;
  if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
  renderFrame = undefined;
}

function scheduleProgressiveRender(switching = false): void {
  cancelProgressiveRender();
  const generation = renderGeneration;
  const total = conversationItemCount(props.turns);
  if (renderedItemCount.value >= total) return;
  if (typeof requestAnimationFrame === 'undefined') {
    renderedItemCount.value = total;
    return;
  }
  progressiveRenderPending = true;
  // The first rAF is still part of the input frame. Leave it to the visible
  // slice on a cached switch; subsequent batches already start on a new frame.
  renderFrame = switching
    ? requestAnimationFrame(() => {
        renderFrame = requestAnimationFrame(fill);
      })
    : requestAnimationFrame(fill);
  async function fill() {
    if (generation !== renderGeneration) return;
    renderFrame = undefined;
    const restoreAnchor = props.captureRenderAnchor();
    // The virtual window bounds DOM work; do not re-project a long history for each small batch.
    renderedItemCount.value =
      total > WINDOW_THRESHOLD && timelineElement.value?.closest('.conversation-scroll')
        ? total
        : nextConversationRenderItemCount(
            props.turns,
            renderedItemCount.value,
            processMetadata.value,
            disclosure.isOpen,
            CONVERSATION_RENDER_BATCH_ITEMS
          );
    await nextTick();
    if (generation !== renderGeneration) return;
    restoreAnchor();
    scheduleProgressiveRender();
  }
}

async function prepareInitialRender(version: number, turns: readonly ConversationTurn[]) {
  cancelProgressiveRender();
  preparedInitialRenderVersion = version;
  renderedItemCount.value = initialConversationRenderItemCount(turns);
  const generation = renderGeneration;
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  if (generation !== renderGeneration || props.initialRenderVersion !== version) return;
  emit('initialRendered', version);
  if (!props.initializing) scheduleProgressiveRender();
}

watch(
  [() => props.initialRenderVersion, () => props.turns, () => props.historyAnchor],
  ([version, turns, historyAnchor], previous) => {
    const total = conversationItemCount(turns);
    const sessionId = turns[0]?.sessionId;
    if (historyAnchor !== undefined || props.restoringEntry !== undefined) {
      // Resolve saved readers and search hits before the virtual window chooses its first rows.
      cancelProgressiveRender();
      renderedSessionId = sessionId;
      renderedItemCount.value = total;
      return;
    }
    const switching = sessionId !== renderedSessionId;
    if (switching) {
      cancelProgressiveRender();
      renderedSessionId = sessionId;
      renderedItemCount.value = initialConversationRenderItemCount(turns);
    }
    if (version > 0 && version !== preparedInitialRenderVersion) {
      void prepareInitialRender(version, turns);
      return;
    }
    if (props.initializing) {
      if (progressiveRenderPending) cancelProgressiveRender();
      renderedItemCount.value = initialConversationRenderItemCount(turns);
      return;
    }
    if (switching) {
      scheduleProgressiveRender(true);
      return;
    }
    const previousFirstTurn = previous?.[1]?.[0];
    if (
      progressiveRenderPending &&
      previousFirstTurn !== undefined &&
      turns.findIndex((turn) => turn.id === previousFirstTurn.id) > 0
    ) {
      // A completed older page must not wait behind the initial render window.
      cancelProgressiveRender();
    }
    if (!progressiveRenderPending) renderedItemCount.value = total;
  },
  { immediate: true }
);

watch(
  () => props.initializing,
  (initializing) => {
    if (initializing && progressiveRenderPending) cancelProgressiveRender();
    if (!initializing && preparedInitialRenderVersion === props.initialRenderVersion)
      scheduleProgressiveRender();
  }
);

onBeforeUnmount(() => {
  cancelProgressiveRender();
  for (const timer of copyResetTimers.values()) clearTimeout(timer);
});

function userInputCheckboxAnswer(itemId: string, questionId: string): readonly string[] {
  const answer = props.userInputAnswer(itemId, questionId);
  return Array.isArray(answer) ? answer : [];
}

function userInputTextAnswer(itemId: string, questionId: string): string {
  const answer = props.userInputAnswer(itemId, questionId);
  return typeof answer === 'string' ? answer : '';
}

const latestPlanItemId = computed(
  () =>
    props.turns
      .flatMap((turn) => turn.items)
      .filter((item) => item.kind === 'plan')
      .at(-1)?.id
);

function commandRows(items: readonly ConversationItem[]) {
  return items.map((commandItem) => ({
    commandItem,
    preview: conversationCommandSummary(commandItem.payload)
  }));
}

function updateReasoningDisclosure(id: string, event: Event): void {
  reasoningDisclosure[id] = (event.currentTarget as HTMLDetailsElement).open;
}

function updateGroupedItemDisclosure(id: string, event: Event): void {
  groupedItemDisclosure[id] = (event.currentTarget as HTMLDetailsElement).open;
}

const disclosureMotions = new Map<
  HTMLDetailsElement,
  { open: boolean; animation: Animation | undefined }
>();

onBeforeUnmount(() => {
  for (const motion of disclosureMotions.values()) motion.animation?.cancel();
  disclosureMotions.clear();
});

async function animateDisclosure(event: MouseEvent): Promise<void> {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const summary = event.target.closest('summary');
  const details = summary?.parentElement;
  if (
    !summary ||
    !(details instanceof HTMLDetailsElement) ||
    !details.closest('.conversation-item') ||
    event.target.closest('a, button, input, select, textarea')
  )
    return;
  const previous = disclosureMotions.get(details);
  const motion = {
    open: !(previous?.open ?? details.open),
    animation: undefined as Animation | undefined
  };
  const startHeight = details.getBoundingClientRect().height;
  previous?.animation?.cancel();
  delete details.dataset.disclosureClosing;
  if (
    matchMedia('(prefers-reduced-motion: reduce)').matches ||
    !CSS.supports('selector(::details-content)')
  ) {
    if (previous) {
      event.preventDefault();
      details.open = motion.open;
      disclosureMotions.delete(details);
    }
    return;
  }
  event.preventDefault();
  disclosureMotions.set(details, motion);
  if (!motion.open) details.dataset.disclosureClosing = '';
  if (!details.open) {
    await new Promise<void>((resolve) => {
      details.addEventListener('toggle', () => resolve(), { once: true });
      details.open = true;
    });
    await nextTick();
  }
  if (disclosureMotions.get(details) !== motion) return;
  if (!details.isConnected) {
    disclosureMotions.delete(details);
    return;
  }
  const style = getComputedStyle(details);
  const duration = style.getPropertyValue('--mar-motion-duration-fast').trim();
  const summaryEnd = summary.getBoundingClientRect().bottom - details.getBoundingClientRect().top;
  const collapsedHeight =
    summaryEnd +
    Number.parseFloat(style.paddingBottom) +
    Number.parseFloat(style.borderBottomWidth);
  const bodyOffset = `${summaryEnd - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.borderTopWidth)}px`;
  const endHeight = motion.open ? details.getBoundingClientRect().height : collapsedHeight;
  motion.animation = details.animate(
    {
      height: [`${startHeight}px`, `${endHeight}px`],
      '--mar-disclosure-body-offset': [bodyOffset, bodyOffset],
      '--mar-disclosure-body-overflow': ['clip', 'clip'],
      boxSizing: ['border-box', 'border-box']
    },
    {
      duration: Number.parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1000),
      easing: 'ease',
      fill: 'both'
    }
  );
  motion.animation.onfinish = () => {
    if (disclosureMotions.get(details) !== motion) return;
    details.open = motion.open;
    delete details.dataset.disclosureClosing;
    motion.animation?.cancel();
    disclosureMotions.delete(details);
  };
}

function rollbackTarget(turn: ConversationTurn, item: ConversationItem): boolean {
  return (
    item.kind === 'user_message' &&
    item.status === 'COMPLETED' &&
    ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(turn.status)
  );
}
function assistantBranchLabel(turn: ConversationTurn, item: ConversationItem) {
  return translate(
    conversationRewindTarget(turn, item)?.position === 'afterMessage'
      ? 'generated.conversationTimeline.createSessionBranchAfterMessage'
      : 'generated.conversationTimeline.createSessionBranchAfterTurn'
  );
}
function turnActive(turn: ConversationTurn): boolean {
  const run = props.runs?.find((entry) => entry.id === turn.runId);
  return run
    ? !isTerminalRunStatus(run.status)
    : ['PREPARING', 'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL'].includes(turn.status);
}

function replyReveal(turn: ConversationTurn, item: ConversationItem) {
  const append = liveReplyAppend(item);
  const final = item.status === 'COMPLETED' || (append !== undefined && !turnActive(turn));
  return {
    final,
    entering: enteringKeys?.has(`${turn.sessionId}:${item.id}`) ?? false,
    text: conversationItemText(item.kind, item.payload),
    append:
      append && append.at > replyLiveSince && synchronized.value && !props.initializing && !final
        ? append
        : undefined
  };
}

function groupPreview(block: ConversationProcessBlock, group: ConversationPreviewGroup) {
  const expanded =
    group.type === 'reasoning_group'
      ? reasoningDisclosure[group.id]
      : groupedItemDisclosure[group.type === 'file_change_group' ? group.id : `group:${group.id}`];
  return expanded
    ? ''
    : conversationGroupPreview(group, visibleProcessPreview(block, synchronized.value));
}

function hasConversationDetail(item: ConversationItem): boolean {
  return conversationItemDetail(item.kind, item.payload).length > 0;
}

function hasPlanContent(item: ConversationItem): boolean {
  return (
    planExplanation(item.payload).length > 0 ||
    planSteps(item.payload).length > 0 ||
    (item.id === latestPlanItemId.value && props.planContinuation !== undefined)
  );
}

function errorCard(item: ConversationItem) {
  return conversationErrorPresentation(item.payload);
}

function messageTimestamp(item: ConversationItem, turn?: ConversationTurn): number | undefined {
  for (const value of [item.startedAt, item.completedAt, turn?.startedAt, turn?.completedAt])
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return undefined;
}

function messageTimeLabel(timestamp: number): string {
  return absoluteMessageTime(timestamp);
}

function messageTimeTitle(timestamp: number): string {
  return absoluteMessageTime(timestamp);
}

function collaborationSource(payload: unknown): string | undefined {
  const origin = composerMessagePresentation(payload).sessionOrigin;
  if (!origin?.sessionId) return undefined;
  const relation =
    origin.relation === 'parent' || origin.relation === 'child' ? origin.relation : 'other';
  return translate(`presentation.agentCollaborationSource.${relation}`);
}

function userMessageProps(turn: ConversationTurn, item: ConversationItem) {
  return {
    payload: item.payload,
    sessionId: turn.sessionId,
    historyMatch: historyMatch(turn, item.id),
    sharerName: props.sharerName,
    images: props.imageAttachments(turn.runId, item.payload),
    imageResourceUrl: props.imageResourceUrl,
    openUrl: props.openUrl,
    copied: copiedMessage.value === `${turn.id}:${item.id}`,
    loading: props.loading
  };
}

function historyMatch(turn: ConversationTurn, itemId: string): string | undefined {
  return isHistoryHit(turn, itemId) ? props.historyAnchor?.match : undefined;
}

function userMessageActions(turn: ConversationTurn, item: ConversationItem) {
  return {
    openFile: (
      path: string,
      line: number | undefined,
      column: number | undefined,
      external: boolean,
      attachment?: ComposerAttachmentFile
    ) => emit('openFile', path, line, column, external, attachment),
    openImage: (attachment: ImageAttachment) => emit('openImage', attachment),
    imageUnavailable: (source: string) => emit('imageUnavailable', source),
    copy: () => copyItem(turn, item)
  };
}

const processBlocks = computed(() => {
  const footers = new Set(runDurations.value.keys());
  // The partial first paint needs full process metadata. Once the complete data
  // window is projected, derive blocks and process facts together in one pass.
  const blocks =
    renderedItemCount.value >= conversationItemCount(props.turns)
      ? conversationWorkProcessBlocks(renderedTurns.value, props.runs, footers)
      : conversationWorkProcessVisibleBlocks(renderedTurns.value, processMetadata.value, footers);
  return conversationFileChangeResultBlocks(props.turns, blocks, props.runs);
});
// Use the full projection: pinned rows can be adjacent in the DOM but far apart in history.
const turnStarts = computed(() => {
  const starts = new Set<string>();
  let previous: ConversationTurn | undefined;
  for (const block of processBlocks.value) {
    const turn = block.entries[0]?.turn;
    if (
      turn &&
      (!previous ||
        turn.sessionId !== previous.sessionId ||
        (turn.turnId ?? turn.id) !== (previous.turnId ?? previous.id))
    )
      starts.add(block.id);
    previous = block.entries.at(-1)?.turn;
  }
  return starts;
});
const synchronized = computed(() => props.synchronized ?? (props.nodeReady && !props.initializing));
// Live observations have one presentation target, never every historical segment of a Run.
const performanceBlockId = computed(
  () =>
    processBlocks.value
      .filter((block) => block.groupId && block.runId === props.performance?.runId)
      .at(-1)?.id
);

// The most recent process can already be sealed while the Run streams a reply.
const responseSince = computed(() => {
  const performance = props.performance;
  if (!synchronized.value || performance?.lastVisibleResponseAt === undefined) return;
  const run = props.runs?.find((candidate) => candidate.id === performance.runId);
  if (run?.status !== 'RUNNING' || conversationActivityState(run, props.turns) !== 'running')
    return;
  return performance.lastVisibleResponseAt ?? run.startedAt ?? undefined;
});

const entryKeys = computed(() =>
  processBlocks.value.flatMap((block) => block.entries.map(entryKey))
);
let previousKeys = entryKeys.value;
const disclosure = createConversationDisclosure(
  processBlocks,
  synchronized,
  () => props.historyAnchor
);
const { reasoningDisclosure, groupedItemDisclosure, hit: hitEntry } = disclosure;
const {
  mounted: mountedBlocks,
  windowed,
  trackStyle
} = createConversationRenderWindow({
  root: timelineElement,
  itemCount: renderedItemCount,
  totalCount: computed(() => conversationItemCount(props.turns)),
  blocks: processBlocks,
  expanded: (block) => disclosure.isOpen(block.id) === true,
  hit: () => hitEntry.value?.key,
  restoringEntry: () => props.restoringEntry,
  capture: (landingKey) => props.captureRenderAnchor('window', landingKey)
});

// Process disclosure survives viewport eviction, not removal from the data window.
function processBindings(block: ConversationProcessBlock) {
  if (!block.groupId) return;
  const showPerformance = block.id === performanceBlockId.value;
  const historyHit = block === hitEntry.value?.block;
  return {
    block,
    entering:
      block.active && !!block.entries[0] && enteringKeys?.has(entryKey(block.entries[0])) === true,
    captureRenderAnchor: props.captureRenderAnchor,
    manualOpen: disclosure.isOpen(block.id),
    'onUpdate:manualOpen': (open: boolean) => disclosure.toggle(block.id, open),
    onBodyFocus: (inside: boolean) => disclosure.focusBody(block, inside),
    synchronized: synchronized.value,
    retainKnownActivity: props.retainKnownActivity ?? false,
    performance: showPerformance ? props.performance : undefined,
    responseSince: showPerformance ? responseSince.value : undefined,
    historyHitId: historyHit ? props.historyAnchor?.itemId : undefined
  };
}

function stepDuration(item: ConversationItem): string | undefined {
  const duration = completedStepDuration(item);
  return duration === undefined
    ? undefined
    : translate('conversationActivity.step', { value: preciseElapsedDurationLabel(duration) });
}
</script>

<template>
  <div
    v-if="renderedTurns.length"
    ref="timelineElement"
    class="conversation-timeline"
    data-content-reveal="off"
    :data-windowed="windowed || undefined"
    :style="trackStyle"
    :data-seeking="trackStyle?.height ? true : undefined"
    :class="{ 'is-initializing': initializing }"
    :aria-hidden="initializing"
    :inert="initializing"
    tabindex="-1"
    @click="animateDisclosure"
  >
    <ConversationQuoteMenu
      :root="timelineElement"
      :target="props.quoteTarget"
      :context-key="props.turns[0]?.sessionId"
      @copy="emit('copy', $event, () => {})"
    />
    <div class="conversation-window">
      <component
        v-for="{ block, entries, style } in mountedBlocks"
        :style="style"
        :data-window-block="'block:' + block.id"
        :is="block.groupId ? ConversationWorkProcess : 'section'"
        :key="block.id"
        v-bind="processBindings(block)"
        class="conversation-turn"
        :class="{
          'starts-turn': turnStarts.has(block.id),
          'is-flush': block.footerTurnId || block.id === processBlocks[0]?.id
        }"
      >
        <article
          v-for="{ turn, displayItem, style: entryStyle } in entries"
          :style="entryStyle"
          :key="`${turn.sessionId}:${displayItem.id}`"
          :data-entry-key="`${turn.sessionId}:${displayItem.id}`"
          :data-history-segment="
            displayItem.type === 'item' && isHistoryHit(turn, displayItem.item.id)
              ? historyAnchor?.segmentId
              : undefined
          "
          :data-history-item="
            displayItem.type === 'item' && isHistoryHit(turn, displayItem.item.id)
              ? historyAnchor?.itemId
              : undefined
          "
          :tabindex="
            displayItem.type === 'item' && isHistoryHit(turn, displayItem.item.id) ? -1 : undefined
          "
          :class="[
            'conversation-item',
            {
              'is-pending-approval':
                displayItem.type === 'item' &&
                conversationApproval(displayItem.item)?.status === 'PENDING'
            },
            displayItem.type === 'item'
              ? displayItem.item.kind
              : displayItem.type === 'reasoning_group'
                ? 'reasoning reasoning-group'
                : displayItem.type === 'image_generation'
                  ? 'tool_call image-generation'
                  : displayItem.type === 'subagent_group'
                    ? 'tool_call subagent-group'
                    : displayItem.type === 'skill_group'
                      ? 'tool_call'
                      : displayItem.type === 'tool_group' || displayItem.type === 'read_group'
                        ? 'tool_call tool-group'
                        : displayItem.type === 'command_group'
                          ? 'command_execution command-group'
                          : 'file_change file-change-group'
          ]"
        >
          <template v-if="displayItem.type === 'item' && displayItem.item.permissionStop">
            <RunnerApprovalCard
              class="permission-stop-card"
              :title="
                translate(
                  displayItem.item.permissionStop.action === 'ask'
                    ? 'permissionStop.ask'
                    : 'permissionStop.deny'
                )
              "
              :decidable="false"
              :disabled="true"
            >
              <span>{{ displayItem.item.permissionStop.source.toolName }}</span>
              <p>{{ displayItem.item.permissionStop.reason }}</p>
              <details
                class="permission-call-details"
                :open="groupedItemDisclosure[displayItem.id] !== false"
                @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
              >
                <summary class="mar-disclosure-summary">
                  <MarIcon class="mar-disclosure-icon" name="chevron-right" />{{
                    permissionStopDetail(displayItem.item).label
                  }}
                </summary>
                <pre class="approval-detail">{{ permissionStopDetail(displayItem.item).text }}</pre>
                <span v-if="conversationPayload(displayItem.item.payload)?.truncated === true">
                  {{ translate('presentation.truncated') }}
                </span>
              </details>
              <p v-if="displayItem.item.permissionStop.action === 'ask'">
                {{ translate('permissionStop.continue') }}
              </p>
            </RunnerApprovalCard>
          </template>
          <template v-else-if="displayItem.type === 'reasoning_group'">
            <details
              v-if="displayItem.text"
              :open="reasoningDisclosure[displayItem.id]"
              @toggle="updateReasoningDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="reasoning" class="conversation-record-icon" />
                <strong>{{ conversationItemLabel('reasoning') }}</strong>
                <span
                  v-if="displayItem.preview && groupPreview(block, displayItem)"
                  class="reasoning-subtitle"
                  >{{ displayItem.preview.text }}</span
                >
              </summary>
              <div v-if="reasoningDisclosure[displayItem.id]" class="mar-conversation-detail-body">
                <ConversationDetailPreview>
                  <p class="mar-conversation-detail-text">{{ displayItem.text }}</p>
                </ConversationDetailPreview>
              </div>
            </details>
          </template>
          <template v-else-if="displayItem.type === 'image_generation'">
            <details
              v-if="hasConversationDetail(displayItem.item)"
              :open="groupedItemDisclosure[displayItem.id] === true"
              @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="image_generation" class="conversation-record-icon" />
                <strong>{{ translate('presentation.imageGeneration') }}</strong>
                <span class="conversation-record-meta">{{
                  imageGenerationStatus(displayItem.item.status, 'short')
                }}</span>
              </summary>
              <div class="mar-conversation-detail-body conversation-content-detail">
                <p>{{ conversationItemDetail(displayItem.item.kind, displayItem.item.payload) }}</p>
              </div>
            </details>
            <div v-else class="conversation-record-heading">
              <ConversationRecordIcon kind="image_generation" class="conversation-record-icon" />
              <strong>{{ translate('presentation.imageGeneration') }}</strong>
              <span class="conversation-record-meta">{{
                imageGenerationStatus(displayItem.item.status, 'short')
              }}</span>
            </div>
            <div
              v-if="props.imageAttachments(turn.runId, displayItem.item.payload).length"
              class="conversation-user-image-attachments"
            >
              <template
                v-for="(attachment, index) in props.imageAttachments(
                  turn.runId,
                  displayItem.item.payload
                )"
                :key="index"
              >
                <ConversationImageThumbnail
                  v-if="attachment.previewUrl"
                  :source="attachment.previewUrl"
                  :direct="attachment.direct"
                  :name="attachment.name"
                  :aria-label="
                    translate('generated.conversationTimeline.enlarge2', {
                      value0: attachment.name
                    })
                  "
                  @click="emit('openImage', attachment)"
                  @unavailable="emit('imageUnavailable', $event)"
                />
                <span v-else class="conversation-user-image-placeholder"
                  >{{ translate('nodeMessages.imageGenerated') }}: {{ attachment.name }}</span
                >
              </template>
            </div>
          </template>
          <template v-else-if="displayItem.type === 'subagent_group'">
            <details
              class="conversation-record-group"
              :open="groupedItemDisclosure[`group:${displayItem.id}`] === true"
              @toggle="updateGroupedItemDisclosure(`group:${displayItem.id}`, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <MarIcon name="agent-collaboration" class="conversation-record-icon" />
                <strong>{{ translate('generated.conversationPresentation.subagent') }}</strong>
                <span
                  class="conversation-group-preview"
                  v-text="groupPreview(block, displayItem)"
                />
                <span class="conversation-group-meta">{{
                  translate('presentation.agentCollaborationCount', {
                    count: displayItem.items.length
                  })
                }}</span>
              </summary>
              <template v-if="groupedItemDisclosure[`group:${displayItem.id}`]">
                <details
                  v-for="item in displayItem.items"
                  :key="item.id"
                  :data-history-segment="isHistoryHit(turn, item.id) ? turn.id : undefined"
                  :data-history-item="isHistoryHit(turn, item.id) ? item.id : undefined"
                  :tabindex="isHistoryHit(turn, item.id) ? -1 : undefined"
                  :class="
                    item.kind === 'user_message'
                      ? 'agent-collaboration-message'
                      : 'conversation-tool-detail'
                  "
                  :open="groupedItemDisclosure[item.id] === true"
                  @toggle="updateGroupedItemDisclosure(item.id, $event)"
                >
                  <summary class="mar-disclosure-summary">
                    <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                    <template v-if="item.kind === 'user_message'">
                      <span class="collaboration-preview">
                        <span class="collaboration-action">{{
                          translate('presentation.agentCollaborationMessage')
                        }}</span>
                        <span class="collaboration-text">{{
                          conversationItemText(item.kind, item.payload)
                        }}</span>
                      </span>
                      <span
                        class="conversation-record-meta collaboration-source"
                        v-text="collaborationSource(item.payload)"
                      />
                    </template>
                    <template v-else>
                      <span class="conversation-tool-preview">{{
                        conversationItemText(item.kind, item.payload, item.status)
                      }}</span>
                      <span class="conversation-record-meta">{{
                        toolPresentationStatus(item.status)
                      }}</span>
                    </template>
                  </summary>
                  <div
                    v-if="groupedItemDisclosure[item.id] && item.kind === 'user_message'"
                    class="mar-conversation-detail-body collaboration-message-content"
                  >
                    <ConversationUserMessage
                      collaboration-detail
                      v-bind="userMessageProps(turn, item)"
                      :timestamp="messageTimestamp(item)"
                      v-on="userMessageActions(turn, item)"
                    />
                  </div>
                  <ConversationToolDetail
                    v-else-if="groupedItemDisclosure[item.id]"
                    :item="item"
                    @copy="(text, done) => emit('copy', text, done)"
                  />
                </details>
              </template>
            </details>
          </template>
          <template
            v-else-if="displayItem.type === 'tool_group' || displayItem.type === 'read_group'"
          >
            <details
              class="conversation-record-group"
              :data-tool-presentation="
                displayItem.type === 'read_group' ? 'READ' : displayItem.webKind
              "
              :open="groupedItemDisclosure[`group:${displayItem.id}`] === true"
              @toggle="updateGroupedItemDisclosure(`group:${displayItem.id}`, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon
                  :kind="
                    displayItem.type === 'read_group'
                      ? 'READ'
                      : (displayItem.webKind ?? 'tool_call')
                  "
                  class="conversation-record-icon"
                />
                <strong>{{
                  displayItem.type === 'read_group'
                    ? translate('toolPresentation.title.READ')
                    : displayItem.webKind
                      ? translate(`toolPresentation.title.${displayItem.webKind}`)
                      : conversationItemLabel('tool_call')
                }}</strong>
                <span
                  class="conversation-group-preview"
                  v-text="groupPreview(block, displayItem)"
                />
                <span
                  v-if="
                    displayItem.type !== 'read_group' ||
                    conversationReadFileCount(displayItem.items)
                  "
                  class="conversation-group-meta"
                >
                  <span>{{
                    displayItem.type === 'read_group'
                      ? translate('toolPresentation.files', {
                          count: conversationReadFileCount(displayItem.items)
                        })
                      : translate('toolPresentation.calls', { count: displayItem.items.length })
                  }}</span>
                </span>
              </summary>
              <details
                v-for="entry in groupedItemDisclosure[`group:${displayItem.id}`]
                  ? conversationToolEntries(displayItem.items)
                  : []"
                :key="entry.id"
                class="conversation-tool-detail"
                :data-read-path="entry.path"
                :open="groupedItemDisclosure[entry.id] === true"
                @toggle="updateGroupedItemDisclosure(entry.id, $event)"
              >
                <summary class="mar-disclosure-summary">
                  <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                  <!-- Keep the path and ranges in one text flow so ellipsis consumes the ranges first. -->
                  <span class="conversation-tool-preview">
                    <span class="conversation-read-path">{{
                      entry.path ||
                      conversationItemText(
                        entry.item.kind,
                        entry.item.payload,
                        entry.item.status
                      ) ||
                      conversationItemLabel(entry.item.kind, entry.item.payload)
                    }}</span>
                    <span v-if="entry.range" class="conversation-read-range">
                      · {{ entry.range }}</span
                    >
                  </span>
                  <span class="conversation-record-meta">{{
                    toolPresentationStatus(entry.item.status)
                  }}</span>
                </summary>
                <template v-if="groupedItemDisclosure[entry.id]">
                  <ConversationToolDetail
                    :item="entry.item"
                    :read-path="entry.path"
                    @copy="(text, done) => emit('copy', text, done)"
                  />
                </template>
              </details>
            </details>
          </template>
          <template v-else-if="displayItem.type === 'command_group'">
            <details
              class="conversation-record-group"
              :open="groupedItemDisclosure[`group:${displayItem.id}`] === true"
              @toggle="updateGroupedItemDisclosure(`group:${displayItem.id}`, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="command_execution" class="conversation-record-icon" />
                <strong>{{ conversationItemLabel('command_execution') }}</strong>
                <span
                  class="conversation-group-preview"
                  v-text="groupPreview(block, displayItem)"
                />
                <span class="conversation-group-meta">
                  <span>{{
                    translate('toolPresentation.calls', { count: displayItem.items.length })
                  }}</span>
                </span>
              </summary>
              <details
                v-for="{ commandItem, preview } in groupedItemDisclosure[`group:${displayItem.id}`]
                  ? commandRows(displayItem.items)
                  : []"
                :key="commandItem.id"
                class="conversation-command-detail"
                :open="groupedItemDisclosure[commandItem.id] === true"
                @toggle="updateGroupedItemDisclosure(commandItem.id, $event)"
              >
                <summary class="mar-disclosure-summary">
                  <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                  <span
                    class="conversation-command-preview"
                    :class="{ 'is-monospace': preview.monospace }"
                    v-text="preview.text || conversationItemLabel(commandItem.kind)"
                  />
                  <span
                    v-if="toolPresentationStatus(commandItem.status) || stepDuration(commandItem)"
                    class="conversation-command-meta conversation-record-meta"
                  >
                    <span class="conversation-command-status">{{
                      toolPresentationStatus(commandItem.status)
                    }}</span>
                    <span v-if="stepDuration(commandItem)" class="conversation-step-duration">{{
                      stepDuration(commandItem)
                    }}</span>
                  </span>
                </summary>
                <ConversationToolDetail
                  v-if="groupedItemDisclosure[commandItem.id]"
                  :item="commandItem"
                  @copy="(text, done) => emit('copy', text, done)"
                />
              </details>
            </details>
          </template>
          <template v-else-if="displayItem.type === 'file_change_group'">
            <details
              v-if="conversationFileChangeEntries(displayItem.items).length > 0"
              class="conversation-file-change-details"
              :open="groupedItemDisclosure[displayItem.id] === true"
              @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="file_change" class="conversation-record-icon" />
                <strong>{{ conversationItemLabel('file_change') }}</strong>
                <span
                  class="conversation-group-preview"
                  v-text="groupPreview(block, displayItem)"
                />
                <span class="conversation-group-meta"
                  >{{ conversationFileChangeEntries(displayItem.items).length }}
                  {{ translate('generated.conversationTimeline.files') }}</span
                >
              </summary>
              <div
                v-if="groupedItemDisclosure[displayItem.id]"
                class="mar-conversation-detail-body conversation-content-detail"
              >
                <ul class="conversation-file-change-list mar-conversation-detail-list">
                  <li
                    v-for="(entry, index) in conversationFileChangeEntries(displayItem.items)"
                    :key="entry.sourceId ?? `${index}:${entry.status}:${entry.path}`"
                    class="mar-conversation-list-row"
                  >
                    <span
                      v-if="entry.status"
                      class="conversation-file-change-status mar-conversation-list-marker mar-file-change-status"
                      :data-file-change="entry.change"
                      >{{ entry.status }}</span
                    >
                    <button
                      v-tooltip="
                        translate(
                          entry.diff?.status === 'available' && toolChangeEnabled
                            ? 'presentation.viewThisChange'
                            : 'presentation.openCurrentFile',
                          {
                            value0: entry.path
                          }
                        )
                      "
                      class="conversation-file-change-button"
                      type="button"
                      :aria-label="
                        translate(
                          entry.diff?.status === 'available' && toolChangeEnabled
                            ? 'presentation.viewThisChange'
                            : 'presentation.openCurrentFile',
                          {
                            value0: entry.path
                          }
                        )
                      "
                      @click.stop="
                        entry.diff?.status === 'available' && entry.changeId && toolChangeEnabled
                          ? emit('openFileChange', entry)
                          : emit(
                              'openFile',
                              entry.path,
                              undefined,
                              undefined,
                              $event.ctrlKey || $event.metaKey
                            )
                      "
                    >
                      <FileTypeIcon
                        class="conversation-file-change-icon"
                        :name="conversationFileName(entry.path)"
                      />
                      <span class="conversation-file-change-name">{{
                        conversationFileName(entry.path)
                      }}</span>
                      <span class="conversation-file-change-path">{{ entry.path }}</span>
                    </button>
                    <span
                      v-tooltip="{
                        content: translate(`presentation.diffUnavailable.${entry.diff.reason}`),
                        touch: true
                      }"
                      v-if="entry.diff?.status === 'unavailable'"
                      class="conversation-file-change-note"
                      >{{ translate('presentation.diffUnavailableLabel') }}</span
                    >
                    <span class="conversation-file-change-stats">
                      <span
                        v-if="entry.additions !== undefined"
                        class="change-additions"
                        :aria-label="
                          translate('presentation.addedLines', { count: entry.additions })
                        "
                        >+{{ entry.additions }}</span
                      >
                      <span
                        v-if="entry.deletions !== undefined"
                        class="change-deletions"
                        :aria-label="
                          translate('presentation.deletedLines', { count: entry.deletions })
                        "
                        >-{{ entry.deletions }}</span
                      >
                    </span>
                  </li>
                </ul>
              </div>
            </details>
            <div v-else class="conversation-record-heading">
              <ConversationRecordIcon kind="file_change" class="conversation-record-icon" />
              <strong>{{ conversationItemLabel('file_change') }}</strong>
            </div>
          </template>
          <MiniAppArtifact
            v-else-if="displayItem.type === 'item' && displayItem.miniApp"
            :artifact="displayItem.miniApp"
          />
          <div
            v-else-if="displayItem.type === 'item' && displayItem.notification"
            class="sent-notification"
          >
            <header>
              <MarTag
                :type="
                  displayItem.notification.label === 'urgent'
                    ? 'danger'
                    : displayItem.notification.label
                      ? 'warning'
                      : 'info'
                "
                effect="light"
              >
                {{
                  displayItem.notification.label === 'urgent'
                    ? translate('workbenchNotificationCenter.notificationLabel.urgent')
                    : displayItem.notification.label === 'review_requested'
                      ? translate('workbenchNotificationCenter.notificationLabel.reviewRequested')
                      : translate('workbenchNotificationCenter.notificationLabel.notice')
                }}
              </MarTag>
              <strong v-if="displayItem.notification.title">{{
                displayItem.notification.title
              }}</strong>
            </header>
            <p>{{ displayItem.notification.message }}</p>
          </div>
          <template
            v-else-if="
              displayItem.type === 'skill_group' ||
              (displayItem.type === 'item' &&
                displayItem.item.kind === 'tool_call' &&
                toolPresentation(displayItem.item.payload))
            "
          >
            <details
              class="conversation-tool-presentation"
              :data-tool-presentation="
                displayItem.type === 'skill_group'
                  ? 'SKILL'
                  : toolPresentation(displayItem.item.payload)?.kind
              "
              :open="groupedItemDisclosure[`tool:${displayItem.id}`] === true"
              @toggle="updateGroupedItemDisclosure(`tool:${displayItem.id}`, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon
                  :kind="
                    displayItem.type === 'skill_group'
                      ? 'SKILL'
                      : (toolPresentation(displayItem.item.payload)?.kind ?? 'tool_call')
                  "
                  class="conversation-record-icon"
                />
                <strong>{{
                  displayItem.type === 'skill_group'
                    ? translate('toolPresentation.title.SKILL')
                    : conversationItemLabel(displayItem.item.kind, displayItem.item.payload)
                }}</strong>
                <span class="conversation-record-preview">{{
                  displayItem.type === 'skill_group'
                    ? skillLoadNames(displayItem.items)
                    : conversationItemText(
                        displayItem.item.kind,
                        displayItem.item.payload,
                        displayItem.item.status
                      )
                }}</span>
                <span class="conversation-record-meta">{{
                  displayItem.type === 'skill_group'
                    ? skillLoadStatus(displayItem.items)
                    : toolPresentationStatus(displayItem.item.status)
                }}</span>
              </summary>
              <ConversationToolDetail
                v-if="groupedItemDisclosure[`tool:${displayItem.id}`]"
                :item="
                  displayItem.type === 'skill_group' ? displayItem.items[0]! : displayItem.item
                "
                :skill-items="displayItem.type === 'skill_group' ? displayItem.items : undefined"
                @copy="(text, done) => emit('copy', text, done)"
              />
            </details>
          </template>
          <template v-else-if="displayItem.item.kind === 'user_message'">
            <ConversationUserMessage
              v-bind="userMessageProps(turn, displayItem.item)"
              v-on="userMessageActions(turn, displayItem.item)"
              :timestamp="messageTimestamp(displayItem.item, turn)"
              :can-rewind="
                props.rewindEnabled &&
                conversationRewindTarget(turn, displayItem.item) !== undefined
              "
              :can-rollback="
                props.rollbackEnabled &&
                conversationRollbackBoundary(turn) !== undefined &&
                rollbackTarget(turn, displayItem.item)
              "
              @rewind="emit('rewind', turn, displayItem.item)"
              @rollback="emit('rollback', turn, displayItem.item)"
            />
          </template>
          <template v-else-if="displayItem.item.kind === 'assistant_message'">
            <div
              v-history-match="historyMatch(turn, displayItem.item.id)"
              v-reply-reveal="replyReveal(turn, displayItem.item)"
              :data-history-match-body="historyMatch(turn, displayItem.item.id) ? '' : undefined"
              :data-quote-message-id="displayItem.item.id"
              :data-quote-timestamp="
                messageTimestamp(displayItem.item, turn) !== undefined
                  ? new Date(messageTimestamp(displayItem.item, turn)!).toISOString()
                  : undefined
              "
              :data-quote-streaming="
                displayItem.item.status === 'IN_PROGRESS' || displayItem.item.status === 'PENDING'
              "
            >
              <AgentMarkdown
                data-reply
                :content="conversationItemText(displayItem.item.kind, displayItem.item.payload)"
                preview-fences
                :interactive-fences="
                  conversationPayload(displayItem.item.payload)?.phase !== 'commentary'
                "
                :streaming-fences="
                  displayItem.item.status === 'IN_PROGRESS' || displayItem.item.status === 'PENDING'
                "
                :open-url="openUrl"
                :navigate-session="navigateSession"
                :cache-identity="markdownCacheIdentity(turn, displayItem.item)"
                v-bind="workspaceRoot === undefined ? {} : { workspaceRoot }"
                :image-resource-url="imageResourceUrl"
                @open-image="emit('openImage', $event)"
                @open-file="
                  (path, line, column, external, heading) =>
                    emit('openFile', path, line, column, external, undefined, heading)
                "
              />
            </div>
            <div
              v-if="
                messageTimestamp(displayItem.item, turn) !== undefined ||
                conversationItemText(displayItem.item.kind, displayItem.item.payload) ||
                (props.rewindEnabled && conversationRewindTarget(turn, displayItem.item))
              "
              class="conversation-message-actions"
            >
              <time
                v-tooltip="messageTimeTitle(messageTimestamp(displayItem.item, turn)!)"
                v-if="messageTimestamp(displayItem.item, turn) !== undefined"
                class="conversation-message-time"
                :datetime="new Date(messageTimestamp(displayItem.item, turn)!).toISOString()"
                >{{ messageTimeLabel(messageTimestamp(displayItem.item, turn)!) }}</time
              >
              <button
                v-tooltip="
                  translate(
                    copiedMessage === `${turn.id}:${displayItem.item.id}`
                      ? 'generated.conversationTimeline.copiedMessage'
                      : 'generated.conversationTimeline.copyMessage4'
                  )
                "
                v-if="conversationItemText(displayItem.item.kind, displayItem.item.payload)"
                class="conversation-message-action mar-icon-button mar-icon-action"
                type="button"
                :aria-label="
                  copiedMessage === `${turn.id}:${displayItem.item.id}`
                    ? translate('generated.conversationTimeline.copiedMessage')
                    : translate('generated.conversationTimeline.copyMessage3', {
                        value0: conversationItemLabel(displayItem.item.kind)
                      })
                "
                @click.stop="copyItem(turn, displayItem.item)"
              >
                <MarIcon
                  name="check"
                  v-if="copiedMessage === `${turn.id}:${displayItem.item.id}`"
                />
                <MarIcon name="copy" v-else />
              </button>
              <button
                v-tooltip="assistantBranchLabel(turn, displayItem.item)"
                v-if="
                  props.rewindEnabled &&
                  conversationRewindTarget(turn, displayItem.item) !== undefined
                "
                class="conversation-message-action mar-icon-button mar-icon-action"
                type="button"
                :aria-label="assistantBranchLabel(turn, displayItem.item)"
                @click.stop="emit('rewind', turn, displayItem.item)"
              >
                <MarIcon name="branch" />
              </button>
            </div>
          </template>
          <template v-else-if="displayItem.item.kind === 'user_input_request'">
            <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
            <section class="user-input-card">
              <div
                v-for="question in props.userInputQuestions(displayItem.item.payload)"
                :key="question.id"
                class="user-input-question"
              >
                <span>{{ question.prompt }}</span>
                <MarCheckboxGroup
                  v-if="question.input === 'MULTI_SELECT' && question.options.length"
                  :disabled="
                    loading ||
                    displayItem.item.status !== 'PENDING' ||
                    props.userInputSubmitted(displayItem.item.id)
                  "
                  :model-value="userInputCheckboxAnswer(displayItem.item.id, question.id)"
                  @update:model-value="
                    emit(
                      'setAnswer',
                      displayItem.item.id,
                      question.id,
                      Array.isArray($event) ? $event.map(String) : []
                    )
                  "
                >
                  <MarCheckbox
                    v-for="option in question.options"
                    :key="option.value"
                    :value="option.value"
                    >{{ option.label }}</MarCheckbox
                  >
                </MarCheckboxGroup>
                <MarRadioGroup
                  v-else-if="question.options.length"
                  :disabled="
                    loading ||
                    displayItem.item.status !== 'PENDING' ||
                    props.userInputSubmitted(displayItem.item.id)
                  "
                  :model-value="props.userInputAnswer(displayItem.item.id, question.id)"
                  @update:model-value="
                    emit('setAnswer', displayItem.item.id, question.id, String($event))
                  "
                >
                  <MarRadio
                    v-for="option in question.options"
                    :key="option.value"
                    :value="option.value"
                    >{{ option.label }}</MarRadio
                  >
                </MarRadioGroup>
                <MarInput
                  v-if="
                    question.options.length === 0 ||
                    (question.allowOther && question.input !== 'MULTI_SELECT')
                  "
                  :model-value="userInputTextAnswer(displayItem.item.id, question.id)"
                  :disabled="
                    loading ||
                    displayItem.item.status !== 'PENDING' ||
                    props.userInputSubmitted(displayItem.item.id)
                  "
                  :placeholder="
                    question.allowOther
                      ? translate('generated.conversationTimeline.orEnterAnotherAnswer')
                      : translate('generated.conversationTimeline.enterAnAnswer')
                  "
                  @update:model-value="emit('setAnswer', displayItem.item.id, question.id, $event)"
                />
                <MarInput
                  v-if="question.allowOther && question.input === 'MULTI_SELECT'"
                  :model-value="
                    userInputTextAnswer(displayItem.item.id, userInputOtherAnswerId(question.id))
                  "
                  :disabled="
                    loading ||
                    displayItem.item.status !== 'PENDING' ||
                    props.userInputSubmitted(displayItem.item.id)
                  "
                  :placeholder="translate('generated.conversationTimeline.orEnterAnotherAnswer2')"
                  @update:model-value="
                    emit(
                      'setAnswer',
                      displayItem.item.id,
                      userInputOtherAnswerId(question.id),
                      $event
                    )
                  "
                />
              </div>
              <div class="conversation-card-actions">
                <MarButton
                  type="primary"
                  :disabled="
                    loading ||
                    displayItem.item.status !== 'PENDING' ||
                    !conversationTurnHasRunId(turn) ||
                    props.userInputSubmitted(displayItem.item.id)
                  "
                  @click="emit('submitInput', turn, displayItem.item)"
                  >{{ translate('generated.conversationTimeline.submitAnswers') }}</MarButton
                >
              </div>
            </section>
          </template>
          <template v-else-if="displayItem.item.kind === 'approval_request'">
            <RunnerApprovalCard
              v-if="conversationApproval(displayItem.item)"
              :title="approvalToolLabel(conversationApproval(displayItem.item)!)"
              :status-label="approvalStatusLabel(conversationApproval(displayItem.item)!.status)"
              :decidable="
                turnActive(turn) &&
                conversationApproval(displayItem.item)!.status === 'PENDING' &&
                nodeReady
              "
              :disabled="loading || !conversationTurnHasRunId(turn)"
              @decide="
                emit(
                  'decideApproval',
                  turn.runId!,
                  conversationApproval(displayItem.item)!.id,
                  $event
                )
              "
            >
              <p v-if="approvalReason(conversationApproval(displayItem.item)!)">
                {{ approvalReason(conversationApproval(displayItem.item)!) }}
              </p>
              <details
                class="permission-call-details"
                :open="groupedItemDisclosure[displayItem.id] !== false"
                @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
              >
                <summary class="mar-disclosure-summary">
                  <MarIcon class="mar-disclosure-icon" name="chevron-right" />{{
                    approvalDetail(conversationApproval(displayItem.item)!).label
                  }}
                </summary>
                <pre class="approval-detail">{{
                  approvalDetail(conversationApproval(displayItem.item)!).text
                }}</pre>
              </details>
              <span
                v-if="conversationApproval(displayItem.item)!.expiresAt > 0"
                class="approval-expiry"
              >
                {{ translate('generated.conversationApprovals.expires') }}
                {{ managementDateTime(conversationApproval(displayItem.item)!.expiresAt) }}
              </span>
            </RunnerApprovalCard>
          </template>
          <template v-else-if="displayItem.item.kind === 'todo_list'">
            <details
              v-if="taskListItems(displayItem.item.payload).length"
              class="task-list"
              :open="groupedItemDisclosure[displayItem.id] !== false"
              @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading task-list-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="todo_list" class="conversation-record-icon" />
                <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
                <span class="conversation-group-meta">{{
                  conversationItemText(displayItem.item.kind, displayItem.item.payload)
                }}</span>
              </summary>
              <div
                v-if="groupedItemDisclosure[displayItem.id] !== false"
                class="mar-conversation-detail-body conversation-content-detail conversation-list-detail"
              >
                <div class="conversation-list-heading">
                  {{ translate('presentation.taskListHeading') }}
                </div>
                <ConversationRecordCopy
                  :key="displayItem.item.id"
                  :record="displayItem.item"
                  @copy="(text, done) => emit('copy', text, done)"
                />
                <ul
                  class="task-list-items mar-conversation-detail-list mar-conversation-detail-list--status-end"
                >
                  <li
                    v-for="(task, index) in taskListItems(displayItem.item.payload)"
                    :key="index"
                    class="mar-conversation-list-row"
                  >
                    <span
                      class="task-list-status mar-conversation-list-marker"
                      :class="`task-list-status--${task.tone}`"
                    >
                      {{ task.status }}
                    </span>
                    <div
                      class="task-list-content mar-conversation-list-content mar-conversation-list-leading"
                    >
                      <span class="mar-conversation-list-bullet" aria-hidden="true" />
                      <AgentMarkdown
                        :content="task.text"
                        v-bind="workspaceRoot === undefined ? {} : { workspaceRoot }"
                        :image-resource-url="imageResourceUrl"
                        @open-image="emit('openImage', $event)"
                        @open-file="
                          (path, line, column, external, heading) =>
                            emit('openFile', path, line, column, external, undefined, heading)
                        "
                      />
                    </div>
                  </li>
                </ul>
              </div>
            </details>
            <div v-else class="conversation-record-heading">
              <ConversationRecordIcon kind="todo_list" class="conversation-record-icon" />
              <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
            </div>
          </template>
          <template v-else-if="displayItem.item.kind === 'error'">
            <section class="conversation-error-card">
              <div class="conversation-error-heading">
                <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
                <span
                  v-if="errorCard(displayItem.item).httpStatus !== null"
                  class="conversation-error-http-status"
                >
                  {{
                    translate('generated.conversationPresentation.httpStatus', {
                      value0: errorCard(displayItem.item).httpStatus ?? ''
                    })
                  }}
                </span>
                <span
                  v-if="conversationErrorCodeVisible(errorCard(displayItem.item))"
                  class="conversation-error-code"
                >
                  {{ errorCard(displayItem.item).code }}
                </span>
              </div>
              <p v-if="errorCard(displayItem.item).message" class="conversation-error-message">
                {{ errorCard(displayItem.item).message }}
              </p>
            </section>
          </template>
          <template v-else-if="displayItem.item.kind === 'plan'">
            <details
              v-if="hasPlanContent(displayItem.item)"
              :open="groupedItemDisclosure[displayItem.id] !== false"
              @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon kind="plan" class="conversation-record-icon" />
                <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
                <span
                  v-if="planSteps(displayItem.item.payload).length"
                  class="conversation-record-meta"
                  >{{ planSteps(displayItem.item.payload).length }}
                  {{ translate('generated.conversationTimeline.planItems') }}</span
                >
              </summary>
              <div class="mar-conversation-detail-body conversation-content-detail">
                <AgentMarkdown
                  v-if="planExplanation(displayItem.item.payload)"
                  :content="planExplanation(displayItem.item.payload)"
                  v-bind="workspaceRoot === undefined ? {} : { workspaceRoot }"
                  :image-resource-url="imageResourceUrl"
                  @open-image="emit('openImage', $event)"
                  @open-file="
                    (path, line, column, external, heading) =>
                      emit('openFile', path, line, column, external, undefined, heading)
                  "
                />
                <ol v-if="planSteps(displayItem.item.payload).length" class="plan-step-list">
                  <li v-for="(step, index) in planSteps(displayItem.item.payload)" :key="index">
                    <span v-if="step.status" class="plan-step-status">{{ step.status }}</span>
                    <AgentMarkdown
                      :content="step.text"
                      v-bind="workspaceRoot === undefined ? {} : { workspaceRoot }"
                      :image-resource-url="imageResourceUrl"
                      @open-image="emit('openImage', $event)"
                      @open-file="
                        (path, line, column, external, heading) =>
                          emit('openFile', path, line, column, external, undefined, heading)
                      "
                    />
                  </li>
                </ol>
                <div
                  v-if="displayItem.item.id === latestPlanItemId && planContinuation"
                  class="conversation-card-actions"
                >
                  <MarButton
                    type="primary"
                    :disabled="loading"
                    @click="emit('implementPlan', displayItem.item)"
                    >{{ planContinuation.continuation?.label }}</MarButton
                  >
                </div>
              </div>
            </details>
            <div v-else class="conversation-record-heading">
              <ConversationRecordIcon kind="plan" class="conversation-record-icon" />
              <strong>{{ conversationItemLabel(displayItem.item.kind) }}</strong>
            </div>
          </template>
          <template v-else>
            <div
              v-if="
                displayItem.item.kind === 'context_compaction' &&
                conversationPayload(displayItem.item.payload)?.mode
              "
              class="conversation-item-heading"
            >
              <ConversationRecordIcon kind="context_compaction" class="conversation-record-icon" />
              <strong>{{
                conversationItemText(
                  displayItem.item.kind,
                  displayItem.item.payload,
                  displayItem.item.status
                )
              }}</strong>
            </div>
            <details
              v-else-if="hasConversationDetail(displayItem.item)"
              :open="groupedItemDisclosure[displayItem.id] === true"
              @toggle="updateGroupedItemDisclosure(displayItem.id, $event)"
            >
              <summary class="mar-disclosure-summary conversation-record-heading">
                <MarIcon class="mar-disclosure-icon" name="chevron-right" />
                <ConversationRecordIcon
                  v-if="displayItem.item.kind === 'context_compaction'"
                  kind="context_compaction"
                  class="conversation-record-icon"
                />
                <strong>{{
                  conversationItemLabel(displayItem.item.kind, displayItem.item.payload)
                }}</strong>
                <span>{{
                  conversationItemText(
                    displayItem.item.kind,
                    displayItem.item.payload,
                    displayItem.item.status
                  )
                }}</span>
              </summary>
              <ConversationToolDetail
                v-if="displayItem.item.kind === 'tool_call'"
                :item="displayItem.item"
                @copy="(text, done) => emit('copy', text, done)"
              />
              <div
                v-else-if="displayItem.item.kind === 'reasoning'"
                class="mar-conversation-detail-body"
              >
                <p class="mar-conversation-detail-text">
                  {{ conversationItemDetail(displayItem.item.kind, displayItem.item.payload) }}
                </p>
              </div>
              <div
                v-else-if="conversationItemDetail(displayItem.item.kind, displayItem.item.payload)"
                class="mar-conversation-detail-body conversation-content-detail"
              >
                <p>
                  {{ conversationItemDetail(displayItem.item.kind, displayItem.item.payload) }}
                </p>
              </div>
            </details>
            <div v-else class="conversation-item-heading">
              <ConversationRecordIcon
                v-if="displayItem.item.kind === 'context_compaction'"
                kind="context_compaction"
                class="conversation-record-icon"
              />
              <strong>
                {{ conversationItemLabel(displayItem.item.kind, displayItem.item.payload) }}
              </strong>
              <span>{{
                conversationItemText(
                  displayItem.item.kind,
                  displayItem.item.payload,
                  displayItem.item.status
                )
              }}</span>
            </div>
            <div
              v-if="props.imageAttachments(turn.runId, displayItem.item.payload).length"
              class="conversation-user-image-attachments"
            >
              <template
                v-for="(attachment, index) in props.imageAttachments(
                  turn.runId,
                  displayItem.item.payload
                )"
                :key="index"
              >
                <ConversationImageThumbnail
                  v-if="attachment.previewUrl"
                  :source="attachment.previewUrl"
                  :direct="attachment.direct"
                  :name="attachment.name"
                  :aria-label="
                    translate('generated.conversationTimeline.enlarge2', {
                      value0: attachment.name
                    })
                  "
                  @click="emit('openImage', attachment)"
                  @unavailable="emit('imageUnavailable', $event)"
                />
                <span v-else class="conversation-user-image-placeholder"
                  >{{ translate('generated.conversationTimeline.imageAttachment2') }}:
                  {{ attachment.name }}</span
                >
              </template>
            </div>
          </template>
        </article>
        <p v-if="block.forkMarker" class="conversation-fork-marker">
          {{
            translate(props.hosted ? 'conversations.forkMarker' : 'conversations.sessionForkMarker')
          }}
        </p>
        <p v-if="block.footerTurnId" class="conversation-run-duration">
          {{ runDurations.get(block.footerTurnId) }}
        </p>
      </component>
    </div>
  </div>
</template>

<style scoped>
/* Only active text parents need highlight styles, not the entire restored timeline. */
:global([style*='--mar-edge-ink:']::highlight(mar-reply-tail)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-tail-ink), transparent);
}

/* Paint the text range without changing the line box or the message's keyboard focus. */
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-1), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge2)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-2), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge3)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-3), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge4)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-4), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge5)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-5), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge6)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-6), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge7)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-7), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge8)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-8), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge9)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-9), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge10)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-10), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge11)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-11), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge12)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-12), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge13)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-13), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge14)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-14), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge15)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-15), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge16)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-16), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge17)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-17), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge18)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-18), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge19)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-19), transparent);
}
:global([style*='--mar-edge-ink:']::highlight(mar-reply-edge20)) {
  color: color-mix(in srgb, var(--mar-edge-ink) var(--mar-ink-20), transparent);
}
:global(::highlight(mar-history-match)) {
  color: var(--mar-color-warning-text);
  background-color: var(--mar-color-warning-bg);
}

.conversation-run-duration,
.conversation-step-duration {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.permission-stop-card {
  display: grid;
  gap: 0.5rem;
  overflow-wrap: anywhere;
}

.plan-step-list {
  display: grid;
  gap: 0.5rem;
  margin: 0.6rem 0;
  padding-left: 1.25rem;
}

.plan-step-list > li {
  min-width: 0;
  overflow-wrap: anywhere;
}

.plan-step-list > li::marker {
  color: var(--mar-text-secondary);
}

.plan-step-status {
  display: inline-block;
  margin-bottom: 0.2rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 500;
}

.task-list-heading {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.task-list-content :deep(.agent-markdown) {
  font-size: inherit;
  line-height: inherit;
}

.task-list-content :deep(.agent-markdown > p) {
  margin: 0;
}

.conversation-timeline {
  --conversation-block-gap: 8px;
  --conversation-turn-gap: 12px;
  --conversation-record-gap: 4px;
  --conversation-item-inset: 12px;
  display: grid;
  /* Cap the shared reading column once; non-user rows stretch within their own level. */
  grid-template-columns: minmax(0, 1fr);
  inline-size: 100%;
  max-inline-size: var(--mar-conversation-column-max);
  margin-inline: auto;
  min-width: 0;
  gap: 0;
}

/* Keep normal rows in the timeline grid. During native thumb tracking, the
   compositor can move several screens before Vue patches the next slice. Clamp
   the painted slice to the track until its replacement has been committed. */
.conversation-window {
  display: contents;
}
.conversation-timeline[data-seeking] {
  display: block;
}
.conversation-timeline[data-seeking] .conversation-window {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0;
  position: sticky;
  top: var(--window-edge);
  bottom: var(--window-edge);
}
.conversation-timeline[data-seeking]::before {
  display: block;
  content: '';
  height: var(--before);
}

.conversation-timeline.is-initializing {
  visibility: hidden;
}

.conversation-turn {
  display: grid;
  min-width: 0;
}

/* Keep the grid gap at zero for virtual spacers. Separation belongs to
   the measured block, never to a margin that a window offset would replace. */
.conversation-turn:not(.is-group) {
  gap: var(--conversation-block-gap);
}

.conversation-turn:not(.is-flush) {
  padding-block-start: var(--conversation-block-gap);
}

.conversation-turn.starts-turn:not(.is-flush) {
  padding-block-start: var(--conversation-turn-gap);
}

.conversation-fork-marker {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  margin: 0.5rem 0;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
  text-align: center;
}
.conversation-fork-marker::before,
.conversation-fork-marker::after {
  content: '';
  flex: 0 1 3rem;
  border-top: 1px solid var(--mar-border-medium);
}
.conversation-run-duration {
  margin: 0 var(--conversation-item-inset);
}

.conversation-item {
  position: relative;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--mar-conversation-border);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-conversation-surface);
  color: var(--mar-text-primary);
  padding: 12px 14px;
  box-shadow: none;
  font-size: var(--mar-font-size-body);
}

.conversation-item.user_message {
  inline-size: fit-content;
  /* Scale with the reading column, not the viewport: 70% at 800px, 90% at 360px. */
  max-inline-size: clamp(70%, min(40% + 240px, 70% + 72px), 100% - 24px);
  justify-self: end;
  padding-bottom: 8px;
}

.conversation-item.assistant_message {
  border: 0;
  background: transparent;
  padding: 0 var(--conversation-item-inset);
}

.conversation-item:where(:not(.user_message):not(.assistant_message)) {
  border: 0;
  background: transparent;
  padding: 4px var(--conversation-item-inset);
}

.conversation-item:where(.approval_request, .user_input_request, .error) {
  padding-block: 8px;
  border: 1px solid var(--mar-conversation-process-border);
  background: var(--mar-conversation-process);
}

.conversation-item > details[open] {
  display: flow-root;
  border-radius: var(--mar-radius-surface);
  background: var(--mar-conversation-process);
}

.conversation-item:where(
    .reasoning,
    .reasoning-group,
    .tool_call,
    .tool-group,
    .subagent-group,
    .command-group,
    .file-change-group
  )
  > details[open],
.conversation-item > details.conversation-tool-presentation[open],
.conversation-item > details[open]:has(> .conversation-content-detail) {
  background: transparent;
}

.conversation-item.error {
  border-left-color: var(--mar-control-color-danger);
  background: color-mix(
    in srgb,
    var(--mar-control-color-danger) 6%,
    var(--mar-conversation-surface)
  );
}

.sent-notification {
  width: fit-content;
  max-width: min(100%, 36rem);
  box-sizing: border-box;
  background: color-mix(in srgb, var(--mar-text-primary) 6%, var(--mar-conversation-process));
  border-radius: var(--mar-radius-surface);
  padding: 0.625rem 0.875rem;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.sent-notification header {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}
.sent-notification .mar-ui-tag[data-type='info'] {
  border: 0;
  background: color-mix(in srgb, currentColor 11%, transparent);
  color: var(--mar-text-secondary);
}
.sent-notification p {
  margin: 0.375rem 0 0;
  white-space: pre-wrap;
}

.conversation-item.is-pending-approval {
  border-left-color: var(--mar-color-warning-accent);
}

.conversation-item:is(.error, .is-pending-approval) {
  border-start-start-radius: var(--mar-radius-control);
  border-end-start-radius: var(--mar-radius-control);
}

.conversation-item:has(> details.conversation-tool-presentation),
.conversation-item:has(> details.task-list),
.conversation-item.plan:has(> details),
.conversation-item:where(
  .reasoning-group,
  .tool-group,
  .subagent-group,
  .command-group,
  .file-change-group:has(> details)
) {
  padding: 0;
}

.conversation-item:has(> details.conversation-tool-presentation) > details > summary,
.conversation-item:has(> details.task-list) > details > summary,
.conversation-item.plan > details > summary,
.conversation-item:where(
    .reasoning-group,
    .tool-group,
    .subagent-group,
    .command-group,
    .file-change-group
  )
  > details
  > summary,
.conversation-reasoning-status {
  padding: 4px var(--conversation-item-inset);
  box-sizing: border-box;
}

/* Keep invalidation local to the owned detail, not unrelated workbench subtrees. */
.conversation-item
  > details.conversation-tool-presentation
  > :not(summary):not(.mar-conversation-detail-body),
.conversation-item:where(
    .reasoning-group,
    .tool-group,
    .subagent-group,
    .command-group,
    .file-change-group
  )
  > details
  > :not(summary):not(details):not(.mar-conversation-detail-body) {
  margin: 0 var(--conversation-item-inset) 8px;
}

.conversation-item > details > summary > span,
.conversation-reasoning-status > span,
:deep(.conversation-item-heading) > span,
.task-list-heading > span {
  color: var(--mar-text-secondary);
}

.conversation-item.reasoning-group > details > summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-item.reasoning-group > details,
.conversation-item.tool-group > details,
.conversation-item.subagent-group > details,
.conversation-item.command-group > details,
.conversation-item.file-change-group {
  min-width: 0;
}

.subagent-call-error {
  color: var(--mar-color-danger-text);
}

.conversation-reasoning-status {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

:deep(.conversation-item-heading) {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.conversation-error-card {
  display: grid;
  gap: 0.45rem;
}

.conversation-error-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.conversation-error-http-status,
.conversation-error-code {
  border: 1px solid color-mix(in srgb, var(--mar-control-color-danger) 52%, transparent);
  border-radius: var(--mar-radius-marker);
  background: color-mix(in srgb, var(--mar-control-color-danger) 12%, transparent);
  padding: 0 0.3rem;
  color: var(--mar-control-color-danger);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  line-height: 1.3;
}

.conversation-error-code {
  max-width: 100%;
  border-color: var(--mar-border-medium);
  background: var(--mar-fill-soft);
  color: var(--mar-text-secondary);
  font-family: var(--mar-font-mono);
  overflow-wrap: anywhere;
}

.conversation-error-message {
  margin: 0;
  color: var(--mar-text-primary);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.conversation-tool-list,
.conversation-command-list {
  display: grid;
  gap: 0.45rem;
  margin: 0.45rem 0 0 0.65rem;
  border-left: 2px solid var(--mar-conversation-process-border);
  padding-left: 0.7rem;
}

.conversation-tool-detail,
.conversation-command-detail {
  border-top: 1px solid var(--mar-conversation-process-border);
  padding-top: 0.45rem;
}

.conversation-record-icon {
  display: block;
  width: 1.125rem;
  height: 1.125rem;
  color: var(--mar-text-secondary);
}

.conversation-item summary.conversation-record-heading > .mar-disclosure-icon,
.conversation-item summary.conversation-record-heading > .conversation-record-icon,
.conversation-item summary.conversation-record-heading > strong,
.conversation-item
  summary.conversation-record-heading
  > span:where(:not(.conversation-record-meta)) {
  margin-inline: 0;
}

.context_compaction > .conversation-item-heading {
  align-items: center;
  line-height: 20px;
}

/* Non-interactive records align with disclosure titles without a false toggle. */
.conversation-item > div.conversation-record-heading {
  padding-inline-start: calc(1em + 0.5rem);
  line-height: 20px;
}

.conversation-item.context_compaction > .conversation-item-heading > strong,
.conversation-item.context_compaction summary.conversation-record-heading > strong {
  font-weight: 400;
}

.conversation-item > .conversation-item-heading > strong,
.conversation-item .conversation-record-heading > strong {
  font-weight: 500;
}

.conversation-item > details[open] > summary.conversation-record-heading > strong {
  color: var(--mar-text-primary);
}

.conversation-group-meta,
.conversation-record-meta {
  display: flex;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}

.conversation-group-meta {
  gap: 0.25rem 0.5rem;
  min-width: 0;
  justify-self: end;
  white-space: nowrap;
}

.conversation-group-preview:empty {
  display: none;
}

.conversation-record-heading > .reasoning-subtitle,
.conversation-record-heading > .conversation-group-preview,
.conversation-record-heading > .conversation-record-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-record-group > .conversation-tool-detail,
.conversation-record-group > .conversation-command-detail {
  border-top: 0;
  padding: 0;
}

details.conversation-record-group[open] > details:last-child {
  margin-bottom: var(--conversation-record-gap);
}

.conversation-record-group > summary {
  padding: 4px var(--conversation-item-inset);
}

.conversation-item details.conversation-record-group > details {
  margin: var(--conversation-record-gap) 0 0 0.5rem;
}

.conversation-record-group > summary > span + span {
  margin-inline-start: 0.4em;
}

.conversation-record-group > details > summary {
  padding: 4px var(--conversation-item-inset);
}

.conversation-item .mar-conversation-detail-body {
  margin: 0.5rem var(--conversation-item-inset);
  margin-inline-start: calc(
    var(--conversation-item-inset) + var(--conversation-detail-start, calc(1em + 0.5rem)) - 0.75rem
  );
}

.conversation-item .conversation-content-detail {
  font-size: inherit;
}

.conversation-content-detail > :first-child {
  margin-top: 0;
}

.conversation-content-detail > :last-child {
  margin-bottom: 0;
}

.conversation-item .mar-conversation-detail-body .mar-conversation-detail-text {
  margin: 0;
  font-size: inherit;
  line-height: inherit;
}

.conversation-item.reasoning-group,
.conversation-item:has(> .conversation-tool-presentation) {
  /* Match grouped leaf details; the type icon is not another nesting level. */
  --conversation-detail-start: calc(1em + 1rem);
}

.conversation-record-group > details > summary > .mar-disclosure-icon {
  margin-inline: 0;
  color: var(--mar-text-secondary);
}

.conversation-record-group > details > summary > span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.conversation-record-meta {
  gap: 0 0.5rem;
}

.conversation-command-meta > span {
  margin-inline: 0;
}

.conversation-command-preview.is-monospace {
  font-family: var(--mar-font-mono);
}

.conversation-read-range {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}

.conversation-item .conversation-command-output,
.conversation-item .conversation-record-detail {
  margin: 0.5rem 0 0 0.5rem;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.conversation-item .conversation-command-output {
  padding: 0.625rem 0.75rem;
  background: var(--mar-conversation-code);
  border-radius: var(--mar-radius-control);
  font-family: var(--mar-font-mono);
}

.conversation-file-change-list {
  grid-template-columns: 1.125rem minmax(0, 1fr) max-content max-content;
}

.conversation-file-change-list > li {
  row-gap: 0.0625rem;
}

.conversation-file-change-status {
  grid-column: 3;
  grid-row: 1 / 3;
  align-self: center;
  justify-self: end;
}

.conversation-file-change-stats {
  grid-column: 4;
  grid-row: 1 / 3;
  align-self: center;
  display: inline-flex;
  flex: 0 0 auto;
  gap: 0.4rem;
  margin-left: auto;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.change-additions {
  color: var(--mar-color-success-text);
}
.change-deletions {
  color: var(--mar-color-danger-text);
}
.conversation-file-change-note {
  grid-column: 2 / -1;
  grid-row: 3;
  color: var(--mar-text-secondary);
  font-size: inherit;
}

.task-list-status.task-list-status--in-progress {
  --mar-task-status-fg: var(--mar-color-warning-text);
}

.task-list-status.task-list-status--done {
  --mar-task-status-fg: var(--mar-color-success-text);
}

.task-list-status:is(.task-list-status--in-progress, .task-list-status--done),
.conversation-file-change-status:is(
  [data-file-change='ADDED'],
  [data-file-change='MODIFIED'],
  [data-file-change='TYPE_CHANGED'],
  [data-file-change='DELETED']
) {
  --mar-detail-marker-fg: var(--mar-task-status-fg, var(--mar-file-change-fg));
  border-color: color-mix(in srgb, var(--mar-detail-marker-fg) 32%, transparent);
  background: color-mix(in srgb, var(--mar-detail-marker-fg) 8%, transparent);
  color: var(--mar-detail-marker-fg);
}

.conversation-file-change-status:is([data-file-change='RENAMED'], [data-file-change='COPIED']) {
  border-color: var(--mar-border-medium);
  background: var(--mar-fill-soft);
  color: var(--mar-text-primary);
}

.conversation-file-change-button {
  grid-column: 1 / 3;
  grid-row: 1 / 3;
  display: grid;
  grid-template-columns: subgrid;
  grid-template-rows: subgrid;
  align-items: start;
  min-width: 0;
  max-width: 100%;
  border: 0;
  border-radius: 4px;
  background: transparent;
  padding: 0;
  color: var(--mar-text-primary);
  cursor: pointer;
  font: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  word-break: normal;
}

.conversation-file-change-icon {
  grid-column: 1;
  grid-row: 1 / 3;
  align-self: center;
  font-size: 1.125rem;
}

.conversation-file-change-name {
  grid-column: 2;
  grid-row: 1;
  color: var(--mar-text-secondary);
}

.conversation-file-change-path {
  grid-column: 2;
  grid-row: 2;
  color: var(--mar-text-muted);
}

.conversation-file-change-name,
.conversation-file-change-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (hover: hover) and (pointer: fine) {
  .conversation-file-change-button:hover .conversation-file-change-name {
    color: var(--mar-text-primary);
  }
}

.user-input-card {
  display: grid;
  gap: 0.65rem;
  margin-top: 0.5rem;
}

.user-input-question {
  display: grid;
  gap: 0.35rem;
  color: var(--mar-text-primary);
}

.conversation-card-actions {
  display: grid;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

.conversation-item strong,
.conversation-item :deep(.conversation-item-heading > strong) {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}

.conversation-item .collaboration-message-content :deep(.conversation-message) {
  font-size: inherit;
  line-height: inherit;
}

.conversation-item .collaboration-message-content :deep(.conversation-item-heading > strong) {
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
}

:deep(.conversation-item-heading) {
  min-height: 1.2rem;
}

:deep(.conversation-message-actions) {
  display: flex;
  min-height: 24px;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin-top: var(--conversation-record-gap);
}

:deep(.conversation-message-time) {
  margin-inline-end: 4px;
  color: var(--mar-text-muted);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.assistant_message .conversation-message-time {
  color: var(--mar-reply-meta);
}

:deep(.conversation-message-action) {
  display: inline-flex;
  flex: none;
  width: var(--mar-utility-control-size);
  height: var(--mar-utility-control-size);
  align-items: center;
  justify-content: center;
  border-radius: var(--mar-radius-control);
  padding: 0;
}

/* Footer actions stay visually secondary to the message; their touch targets stay larger. */
:deep(.conversation-message-action > .mar-icon) {
  font-size: var(--mar-font-size-body);
}

@media (prefers-reduced-motion: reduce) {
  :deep(.conversation-message-action) {
    transition: none;
  }
}

.conversation-item p,
.conversation-item summary {
  margin: 0.25rem 0 0;
  white-space: pre-wrap;
  font-size: var(--mar-font-size-body);
  line-height: 1.65;
  word-break: break-word;
}

:deep(.conversation-user-image-attachments) {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.conversation-user-image-attachments {
  margin-top: 0.55rem;
}

:deep(.conversation-user-image-placeholder) {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  border: 1px dashed var(--mar-border-medium);
  border-radius: 6px;
  padding: 0.3rem 0.5rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.conversation-item details {
  margin-top: 0;
  /* A nested disclosure owns its own clipping, not its parent's animation values. */
  --mar-disclosure-body-offset: initial;
  --mar-disclosure-body-overflow: visible;
}

.conversation-item details::details-content {
  /* Keep the summary outside the clipping region throughout the height animation. */
  max-height: calc(100% - var(--mar-disclosure-body-offset));
  overflow: var(--mar-disclosure-body-overflow);
}

.conversation-item summary {
  margin: 0;
  cursor: pointer;
  color: var(--mar-text-primary);
  line-height: 20px;
  list-style: none;
  border-radius: var(--mar-radius-control);
}

.conversation-item > .conversation-record-heading,
.conversation-item details > summary {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  white-space: nowrap;
}

.conversation-item details > summary > .mar-disclosure-icon,
.conversation-item details > summary > .conversation-record-icon {
  flex: none;
  margin-inline: 0;
}

.conversation-item details > summary > strong {
  max-width: 45%;
}

.conversation-item > .conversation-record-heading > strong,
.conversation-item details > summary > strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-inline: 0;
}

/* Let the preview yield space to the trailing status, duration and count. */
.conversation-item
  details
  > summary
  > span:not(.conversation-record-meta):not(.conversation-group-meta) {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-item > .conversation-record-heading > .conversation-record-meta,
.conversation-item summary > .conversation-record-meta,
.conversation-item summary.conversation-record-heading > .conversation-group-meta {
  flex: none;
  margin-inline-start: auto;
  white-space: nowrap;
}

.collaboration-preview {
  display: flex;
  gap: 0.5rem;
}

.collaboration-action {
  flex: none;
}

.collaboration-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.conversation-item summary > .collaboration-source:empty {
  display: none;
}

@media (hover: hover) and (pointer: fine) {
  .conversation-item summary:hover {
    background-color: var(--mar-fill-row-hover);
  }
}

.conversation-item summary:active {
  background-color: var(--mar-fill-row-hover);
}

.conversation-command-status,
.conversation-step-duration {
  margin-inline-start: 0.5rem;
}

.conversation-item summary:focus-visible {
  outline-offset: -2px;
}

.conversation-item summary strong {
  margin-right: 0.4rem;
}

@media (max-width: 767px) {
  .conversation-timeline {
    --conversation-item-inset: 8px;
  }

  :deep(.conversation-message-action) {
    width: 36px;
    height: 36px;
  }
}
</style>

<style scoped>
.approval-item-card p {
  margin: 0;
  line-height: 1.55;
}

.permission-call-details {
  min-width: 0;
}

.permission-call-details > summary,
.approval-expiry {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.permission-call-details > summary {
  cursor: pointer;
}

.approval-detail {
  margin: 0.35rem 0 0;
  max-height: 9rem;
  overflow: auto;
  border: 1px solid var(--mar-conversation-process-border);
  border-radius: var(--mar-radius-control);
  background: var(--mar-conversation-code);
  padding: 0.45rem 0.55rem;
  color: var(--mar-text-primary);
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-control);
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>

<style scoped>
:global(.user-input-question .mar-ui-radio-group) {
  display: grid;
  gap: 0.25rem;
  align-items: start;
}

:global(.conversation-card-actions .mar-ui-button) {
  width: 100%;
  margin: 0;
}
</style>
