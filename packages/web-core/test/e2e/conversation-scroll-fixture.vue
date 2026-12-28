<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import type { ConversationTurn, Session } from '../../src/model/workbench.js';
import { createConversationScrollService } from '../../src/service/conversation-scroll-service.js';
import { createConversationStateService } from '../../src/service/conversation-state-service.js';
import { createRunService } from '../../src/service/run-service.js';
import { createWorkbenchConversationPagingService } from '../../src/service/workbench-conversation-paging-service.js';
import { createWorkspaceSessionPaneReader } from '../../src/service/workspace-session-pane-state.js';
import {
  createWorkspaceSessionPaneLoader,
  createWorkspaceSessionPaneRenderLifecycle
} from '../../src/service/workspace-session-pane-loader.js';
import { createWorkspaceSessionPaneOpening } from '../../src/service/workspace-session-pane-controller.js';
import ConversationScroll from '../../src/view/conversation/ConversationScroll.vue';
import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';

const selectedSessionId = ref<string | undefined>('previous-session');
const conversation = createConversationStateService(() => undefined);
const run = createRunService(selectedSessionId);
const turns = conversation.turns;
const scroll = createConversationScrollService(turns);
const { following, positioningInitialConversation: positioning } = scroll;
const history = ref<HTMLElement>();
const parameters = new URL(location.href).searchParams;
const timelineHistory = parameters.has('timeline-history');
const renderingHistory = parameters.has('rendering-history');
const fenceLayout = [
  '~~~mermaid',
  'flowchart TD',
  ' A[提交申请] --> B[校验资料] --> C{审核通过？}',
  ' C -->|是| D[生成订单] --> E[发送通知] --> F[归档记录] --> G[完成]',
  ' C -->|否| H[退回修改] --> B',
  '~~~',
  '~~~mermaid',
  'flowchart LR',
  ' A[草稿] --> B[发布]',
  '~~~',
  '~~~mermaid',
  'sequenceDiagram',
  ' participant A as 客户端',
  ' participant B as 接入网关',
  ' participant C as 订单服务',
  ' participant D as 库存服务',
  ' participant E as 支付服务',
  ' participant F as 消息服务',
  ' participant G as 通知中心',
  ' A->>B: 提交订单',
  ' B->>C: 创建订单',
  ' C->>D: 锁定库存',
  ' D-->>C: 锁定成功',
  ' C->>E: 发起支付',
  ' E-->>C: 支付成功',
  ' C->>F: 发布事件',
  ' F->>G: 发送通知',
  ' C-->>A: 返回订单状态',
  '~~~',
  '~~~ui/tsx',
  'export default function App(){const [n,set]=React.useState(60);return <div><strong>完成进度</strong><output style={{float:"right"}}>{n}%</output><input aria-label="Progress" type="range" style={{display:"block",width:"100%"}} value={n} onChange={e=>set(+e.target.value)}/></div>}',
  '~~~'
].join('\n');
function loadTimelineHistory(): void {
  const layout = parameters.has('fence-layout');
  conversation.projection.restoreWindow(
    Array.from({ length: layout ? 1 : 3 }, (_, index) => ({
      id: `current-${index}`,
      sessionId: selectedSessionId.value!,
      runId: null,
      status: 'SUCCEEDED',
      items: Array.from({ length: renderingHistory ? 200 : 1 }, (_, itemIndex) => ({
        id: `current-message-${index}-${itemIndex}`,
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: {
          text: layout
            ? fenceLayout
            : renderingHistory
              ? `Current message ${index}, item ${itemIndex}`
              : Array.from(
                  { length: 24 },
                  (_, line) => `Current message ${index}, line ${line}`
                ).join('\n\n')
        }
      }))
    })),
    'older'
  );
}
let sequence = 0;
let tableStarted = false;
function streamReply() {
  const text = parameters.has('stream-table')
    ? tableStarted
      ? '| `0123456789abcdef0123456789abcdef` | A | B |\n'
      : '| Name | Value | Notes |\n|---:|:---:|---|\n' +
        Array.from(
          { length: 48 },
          (_, i) => `| Row ${i} | A | Some longer explanatory text that fills the row |\n`
        ).join('')
    : 'Streaming line.\n\n';
  tableStarted = true;
  conversation.projection.mergeTextDelta('running', { itemId: 'stream', text }, ++sequence);
  conversation.projection.flushPendingTextDeltas();
}
function appendLiveRows(count = 500) {
  const current = turns.value.at(-1)!;
  const offset = current.items.length;
  const additions = Array.from({ length: count }, (_, i) => ({
    id: 'live-' + (offset + i),
    kind: 'assistant_message',
    status: 'COMPLETED',
    payload: {
      text:
        'Live message ' +
        (offset + i) +
        (parameters.has('table-history') && i % 9 === 0
          ? '\n\n| Name | Value | Notes |\n|---:|:---:|---|' +
            '\n| Row | `0123456789abcdef0123456789abcdef` | Some longer explanatory text that fills the row |'.repeat(
              48
            )
          : parameters.has('mixed-live') && i % 9 === 0
            ? parameters.has('compact-history') && i % 18 === 0
              ? ' A long paragraph that wraps across the reading column.'.repeat(102)
              : '\n\nA longer historical paragraph.'.repeat(36)
            : '')
    }
  }));
  conversation.projection.mergeLiveSegments(
    [{ ...current, items: [...current.items, ...additions] }],
    ++sequence,
    false
  );
}
// Match the workbench post-patch tail positioning for live updates.
if (parameters.has('live-history')) {
  watch(
    turns,
    () => {
      if (following.value) scroll.scrollToLatest();
    },
    { flush: 'post' }
  );
}
function trimProcessHistory() {
  const turn = turns.value.at(-1)!;
  conversation.projection.restoreWindow(
    [{ ...turn, items: turn.items.filter((item) => !item.processGroup) }],
    null
  );
}
function submitMessage() {
  scroll.scrollToLatest();
  requestAnimationFrame(() => {
    const current = turns.value.at(-1)!;
    conversation.projection.mergeLiveSegments(
      [
        {
          ...current,
          items: [
            ...current.items,
            {
              id: 'submitted',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: { text: 'Submitted message' }
            }
          ]
        }
      ],
      ++sequence,
      false
    );
  });
}
const denseSessions = new Map<string, ConversationTurn[]>();
function denseSession(sessionId: string): ConversationTurn[] {
  let windowTurns = denseSessions.get(sessionId);
  if (!windowTurns) {
    const count = Number(parameters.get('reply-count'));
    windowTurns = [
      {
        sessionId,
        id: 'dense',
        runId: null,
        status: 'SUCCEEDED',
        items: Array.from(
          {
            length: [17, 40, 41, 80].includes(count)
              ? count
              : parameters.has('long-cache')
                ? 100
                : sessionId === 'cached'
                  ? 8
                  : 16
          },
          (_, i) => ({
            id: `reply-${i}`,
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: {
              text:
                `### ${sessionId} reply ${i}\n\n` +
                'A **formatted** line.\n'.repeat(parameters.has('mixed-cache') && i < 95 ? 1 : 20)
            }
          })
        )
      }
    ];
    denseSessions.set(sessionId, windowTurns);
  }
  return windowTurns;
}
function confirmCachedTail() {
  const current = turns.value.at(-1)!;
  const last = current.items.at(-1)!;
  const edited = {
    ...last,
    payload: { text: (last.payload as { text: string }).text.replace('reply 99', 'edited 99') }
  };
  conversation.projection.applySnapshot(
    {
      turns: [{ ...current, items: [...current.items.slice(0, -1), edited] }],
      nextCursor: null,
      snapshotSequence: ++sequence
    },
    'initial'
  );
}
async function switchCachedSession() {
  const current = turns.value.at(-1)!;
  const direct = parameters.has('direct-switch');
  if (!direct) {
    conversation.projection.restoreWindow([], null);
    await nextTick();
  }
  const sessionId = current.sessionId === 'cached' ? 'previous-session' : 'cached';
  conversation.projection.restoreWindow(
    parameters.has('dense-cache')
      ? denseSession(sessionId)
      : [{ ...current, sessionId, items: direct ? current.items : current.items.slice(-8) }],
    null
  );
  void nextTick(() => scroll.scrollToLatestAfterLayout());
}
if (parameters.has('dense-cache')) {
  conversation.projection.restoreWindow(denseSession(selectedSessionId.value!), null);
} else if (parameters.has('detail-history')) {
  conversation.projection.restoreWindow(
    [
      {
        id: 'mixed',
        sessionId: selectedSessionId.value!,
        runId: null,
        status: 'SUCCEEDED',
        items: [
          {
            id: 'changes',
            kind: 'file_change',
            status: 'COMPLETED',
            payload: { changes: [{ path: 'src/main.ts', change: 'ADDED' }] }
          },
          { id: 'plan', kind: 'plan', status: 'COMPLETED', payload: { explanation: 'Plan body' } },
          ...Array.from({ length: 500 }, (_, i) => ({
            id: 'text-' + i,
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: { text: 'Reply ' + i }
          }))
        ]
      }
    ],
    null
  );
} else if (parameters.has('live-history') && !parameters.has('long-process')) {
  conversation.projection.restoreWindow(
    [
      {
        id: 'active',
        sessionId: selectedSessionId.value!,
        runId: 'running',
        status: 'RUNNING',
        items: []
      }
    ],
    null
  );
  appendLiveRows(parameters.has('compact-history') ? 65 : 500);
} else if (parameters.has('long-process')) {
  const compact = parameters.has('compact-history');
  const live = parameters.has('live-history');
  // Exercise both sides of the initial 16-item render budget: sending or
  // appending crosses it, while trimming the large process returns to it.
  const boundary = compact && !parameters.has('tail-process');
  const stepCount = live ? 2 : 500;
  const steps = Array.from({ length: stepCount }, (_, i) => ({
    id: 'step-' + i,
    kind: compact ? 'reasoning' : 'assistant_message',
    status: 'COMPLETED',
    processGroup: { id: 'large', ...(i === 0 ? { isStart: true as const } : {}) },
    payload: compact ? { sections: [{ text: 'Work step ' + i }] } : { text: 'Work step ' + i }
  }));
  const replyCount = boundary ? (live ? 14 : 16) : compact ? 48 : 150;
  const replies = Array.from({ length: replyCount }, (_, i) => ({
    id: 'reply-' + i,
    kind: 'assistant_message',
    status: 'COMPLETED',
    payload: {
      text:
        boundary && (i < 5 || (live && i === 9)) ? 'Tall reply\n\n'.repeat(16) : 'After work ' + i
    }
  }));
  conversation.projection.restoreWindow(
    [
      {
        id: 'work',
        sessionId: selectedSessionId.value!,
        runId: live ? 'running' : null,
        status: live ? 'RUNNING' : 'SUCCEEDED',
        items: parameters.has('tail-process') ? [...replies, ...steps] : [...steps, ...replies]
      }
    ],
    null
  );
} else if (timelineHistory && !renderingHistory) loadTimelineHistory();
const underflow = parameters.has('underflow');
const historyHeight = ref(underflow ? 80 : 4000);
const initialPending = ref(underflow);
const initialFailed = ref(parameters.has('initial-failed'));
const initialRequests = ref(0);
const olderPending = ref(false);
const olderError = ref('');
const contextKey = ref(0);
const loading = ref(false);
const opened = ref(false);
const olderRequests = ref(0);
const prependedTurns = ref<ConversationTurn[]>([]);
const nextCursor = ref<string | null>('older');
let finishOlderPage: (() => void) | undefined;
let failOlderPage: (() => void) | undefined;
const paging = createWorkbenchConversationPagingService({
  workspaceTarget: ref({ nodeId: 'node', workspaceId: 'workspace' }),
  selectedSessionId,
  nextCursor,
  loadingOlder: olderPending,
  capturePrependAnchor: scroll.capturePrependAnchor,
  pageSize: 3,
  recentSegmentWindowSize: 15,
  replaceRecent: () => undefined,
  mergeOlderPage: (page) => {
    if (timelineHistory) conversation.projection.mergeOlderPage(page);
    else prependedTurns.value = [...page.turns, ...prependedTurns.value];
    nextCursor.value = page.nextCursor;
  },
  recoverWindow: (page) => {
    nextCursor.value = page.nextCursor;
    return { outcome: 'exhausted' };
  },
  request: <T,>() => {
    const page = ++olderRequests.value;
    return new Promise<T>((resolve, reject) => {
      failOlderPage = () => {
        finishOlderPage = undefined;
        failOlderPage = undefined;
        reject(
          new Error(
            parameters.has('recover-exhausted') ? 'EVENT_CURSOR_INVALID' : 'History unavailable'
          )
        );
      };
      finishOlderPage = () => {
        finishOlderPage = undefined;
        failOlderPage = undefined;
        resolve({
          unit: 'SEGMENT',
          segments: Array.from({ length: 3 }, (_, index) => ({
            id: `earlier-${page}-${index}`,
            turnId: `turn-${page}`,
            sessionId: selectedSessionId.value,
            runId: null,
            index,
            status: 'SUCCEEDED',
            items: Array.from({ length: 24 }, (_, itemIndex) => ({
              id: `earlier-${page}-${index}-item-${itemIndex}`,
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: `earlier-${page}-${index}-item-${itemIndex}` }
            }))
          })),
          nextCursor: parameters.has('exhaust-history') ? null : `older-${page}`
        } as T);
      };
    });
  },
  sessionPathId: (id) => id,
  notice: () => undefined,
  errorMessage: String
});

function requestOlder(): void {
  if (parameters.has('prepend-history')) {
    void paging.loadOlderConversationTurns();
  } else if (!olderPending.value) {
    olderRequests.value++;
    olderPending.value = true;
    olderError.value = '';
  }
}

function failOlder(): void {
  if (failOlderPage) failOlderPage();
  else {
    olderPending.value = false;
    olderError.value = 'Unavailable';
  }
}

const guardedAtInterruption = ref(false);
const interruptionPhase = new URL(location.href).searchParams.get('interrupt');
const interruptionInput = new URL(location.href).searchParams.get('input');
let revision = 0;
let releaseWatch: (() => void) | undefined;
const session: Session = { id: 'cached-session', workspaceId: 'workspace', runner: 'mar-agent' };
const reader = createWorkspaceSessionPaneReader();
const request = async <T,>() => ({ session }) as T;
const sessionPathId = (id: string) => id;
const workspaceTarget = ref({ nodeId: 'node', workspaceId: 'workspace' });
const draftOpen = ref(false);
const failed = ref(false);
const cachedTurns: ConversationTurn[] = [
  {
    id: 'cached-turn',
    sessionId: session.id,
    runId: null,
    status: 'COMPLETED',
    items: [
      { id: 'reply', kind: 'assistant_message', status: 'COMPLETED', payload: { text: 'Reply' } }
    ]
  }
];
const loader = createWorkspaceSessionPaneLoader({
  hostAvailable: () => true,
  runs: run.runs,
  readSession: (nodeId, sessionId) => reader.read(nodeId, sessionId, request, sessionPathId),
  readInitialHistory: (nodeId, sessionId) =>
    reader.readInitialHistory(nodeId, sessionId, request, sessionPathId),
  replaceSession: () => undefined,
  applyComposerConfiguration: () => undefined,
  markActive: () => undefined,
  openRun: () => undefined,
  canWatch: () => true,
  beginWatch: () => new Promise<boolean>((resolve) => (releaseWatch = () => resolve(true))),
  applySnapshot: () => false,
  saveCurrent: () => undefined
});
const renderer = createWorkspaceSessionPaneRenderLifecycle({
  loading,
  failed,
  failureCause: conversation.initialFailureCause,
  positioning,
  content: { hasContent: () => turns.value.length > 0, openRun: () => undefined },
  beginInitialRender: async () => undefined,
  scrollLatest: () => {
    const currentRevision = revision;
    const pending = scroll.scrollToLatestAfterLayout(() => revision === currentRevision);
    const element = scroll.element.value!;
    history.value!.style.height = '1200px';
    void element.scrollTop;
    history.value!.style.height = '2800px';
    element.dispatchEvent(new Event('scroll'));
    if (interruptionPhase === 'during') interruptPositioning();
    return pending;
  }
});
const pane = createWorkspaceSessionPaneOpening({
  workspaceTarget,
  sessionId: selectedSessionId,
  currentRequest: () => revision,
  nextRequest: () => ++revision,
  failed,
  hasInitialSnapshot: () => true,
  hasAcceptedHistory: (id) => id === session.id,
  currentSession: () => (selectedSessionId.value === session.id ? session : undefined),
  acceptPreparedSession: () => undefined,
  loader,
  renderer,
  resetInteraction: () => undefined,
  prepareSession: () => {
    historyHeight.value = 2800;
    run.replaceRuns([]);
    conversation.projection.restoreWindow(cachedTurns, null);
    return { restored: true, activeRunId: undefined };
  },
  ports: {
    navigate: (id) => ({ switching: selectedSessionId.value !== id, session }),
    setSession: (id) => {
      selectedSessionId.value = id;
    },
    draftOpen,
    sessions: ref([session]),
    closeMobile: () => undefined,
    markRead: () => undefined
  }
});

function interruptPositioning(): void {
  const element = scroll.element.value!;
  guardedAtInterruption.value = positioning.value;
  if (interruptionInput === 'touch') {
    const touch = (clientY: number) => new Touch({ identifier: 1, target: element, clientY });
    element.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(100)], bubbles: true }));
    element.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(200)], bubbles: true }));
  } else if (interruptionInput === 'keyboard') {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
  } else if (interruptionInput === 'pointer') {
    // Headless Chromium can hide native scrollbars; supply gutter geometry for hit testing.
    const clientWidth = element.clientWidth;
    const hiddenScrollbar = element.offsetWidth === clientWidth;
    if (hiddenScrollbar)
      Object.defineProperty(element, 'clientWidth', {
        value: clientWidth - 16,
        configurable: true
      });
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        button: 0,
        clientX: element.getBoundingClientRect().right - 1,
        bubbles: true
      })
    );
    if (hiddenScrollbar) Reflect.deleteProperty(element, 'clientWidth');
  } else if (interruptionInput === 'overlay') {
    Object.defineProperty(element, 'offsetWidth', {
      value: element.clientWidth,
      configurable: true
    });
    const clientX = element.getBoundingClientRect().right - 1;
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        button: 0,
        clientX,
        clientY: 200,
        pointerType: 'mouse',
        bubbles: true
      })
    );
    element.dispatchEvent(
      new PointerEvent('pointermove', {
        buttons: 1,
        clientX,
        clientY: 100,
        pointerType: 'mouse',
        bubbles: true
      })
    );
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    Reflect.deleteProperty(element, 'offsetWidth');
  } else {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
  }
  element.scrollTop = 500;
  element.dispatchEvent(new Event('scroll'));
}

async function restore(): Promise<void> {
  const opening = pane.open(session.id);
  if (interruptionPhase === 'before') interruptPositioning();
  await opening;
  opened.value = true;
}

onMounted(async () => {
  await nextTick();
  if (parameters.has('small-overflow')) {
    const element = scroll.element.value!;
    historyHeight.value += element.clientHeight - element.scrollHeight + 7;
    await nextTick();
  }
  scroll.scrollToLatest();
});
</script>

<template>
  <main>
    <template
      v-if="underflow || parameters.has('small-overflow') || parameters.has('prepend-history')"
    >
      <button data-testid="finish-initial" @click="initialPending = false">Finish initial</button>
      <button
        data-testid="finish-older"
        @click="finishOlderPage ? finishOlderPage() : (olderPending = false)"
      >
        Finish older
      </button>
      <button data-testid="fail-older" @click="failOlder">Fail older</button>
      <button
        v-if="renderingHistory"
        data-testid="load-timeline-history"
        @click="loadTimelineHistory"
      >
        Load timeline history
      </button>
      <button
        data-testid="next-context"
        @click="
          contextKey++;
          initialPending = true;
        "
      >
        Next conversation
      </button>
    </template>
    <button data-testid="restore-cache" @click="restore">Restore cached conversation</button>
    <button
      v-if="parameters.has('compact-history')"
      data-testid="trim-process"
      @click="trimProcessHistory"
    >
      Trim process history
    </button>
    <button
      v-if="parameters.has('live-history')"
      data-testid="append-live"
      @click="appendLiveRows(parameters.has('batch') ? 15 : 500)"
    >
      Append live rows
    </button>
    <template v-if="parameters.has('live-history')">
      <button data-testid="stream-reply" @click="streamReply">Stream</button>
      <button data-testid="submit-message" @click="submitMessage">Submit</button>
      <button
        v-if="parameters.has('mixed-cache')"
        data-testid="confirm-tail"
        @click="confirmCachedTail"
      >
        Confirm
      </button>
      <button data-testid="switch-cached" @click="switchCachedSession">Switch</button>
    </template>
    <button data-testid="finish-watch" @click="releaseWatch?.()">Finish Watch</button>
    <button data-testid="grow-content" @click="historyHeight += 240">Append content</button>
    <button data-testid="shrink-content" @click="historyHeight = 800">Collapse content</button>
    <output data-testid="following">{{ following }}</output>
    <output data-testid="positioning">{{ positioning }}</output>
    <output data-testid="loading">{{ loading }}</output>
    <output data-testid="opened">{{ opened }}</output>
    <output data-testid="older-requests">{{ olderRequests }}</output>
    <output data-testid="initial-requests">{{ initialRequests }}</output>
    <output data-testid="guarded-interruption">{{ guardedAtInterruption }}</output>
    <section class="scroll-fixture" :class="{ 'with-chrome': parameters.has('fence-layout') }">
      <header
        v-if="parameters.has('fence-layout')"
        class="conversation-header"
        style="height: 48px"
      />
      <ConversationScroll
        :fade-edges="parameters.has('fence-layout')"
        :context-key="String(contextKey)"
        :has-older="!parameters.has('no-older') && nextCursor !== null"
        :loading-initial="initialPending"
        :initial-load-failed="initialFailed"
        :initial-error="
          initialFailed ? 'SESSION_HISTORY_INITIAL_FAILED: history-request-1' : undefined
        "
        :loading-older="olderPending"
        :older-error="
          parameters.has('prepend-history') ? paging.olderHistoryError.value : olderError
        "
        :has-turns="timelineHistory ? turns.length > 0 : true"
        :following="following"
        @scroll-element="scroll.setElement"
        @scroll="scroll.handleScroll(requestOlder)"
        @scroll-intent="scroll.stopFollowing"
        @load-older="requestOlder"
        @latest="scroll.jumpToLatest"
        @reload="
          initialRequests++;
          initialPending = true;
          initialFailed = false;
        "
      >
        <ConversationTimeline
          v-if="parameters.has('progressive-history') || timelineHistory"
          :turns="timelineHistory ? turns : prependedTurns"
          :workspace-root="undefined"
          :loading="false"
          :initializing="false"
          :initial-render-version="0"
          :image-attachments="() => []"
          :user-input-questions="() => []"
          :user-input-answer="() => ''"
          :user-input-submitted="() => false"
          :plan-continuation="undefined"
          :node-ready="true"
          :synchronized="true"
          :rewind-enabled="false"
          :rollback-enabled="false"
          :capture-render-anchor="scroll.captureRenderAnchor"
        />
        <template v-else>
          <section
            v-for="turn in prependedTurns"
            :key="turn.id"
            class="prepended-page"
            :data-testid="turn.id"
            style="min-height: 600px"
          >
            {{ turn.id }}
          </section>
        </template>
        <div
          v-if="!timelineHistory"
          ref="history"
          class="history"
          :style="{ height: `${historyHeight}px` }"
        >
          <p>Latest cached message</p>
        </div>
      </ConversationScroll>
      <div v-if="parameters.has('fence-layout')" class="composer-host" style="height: 48px">
        <div class="composer-working" />
      </div>
    </section>
  </main>
</template>

<style scoped>
.scroll-fixture {
  display: flex;
  height: 500px;
}
.with-chrome {
  flex-direction: column;
}
.history {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}
</style>
