import * as renderWindow from '../../src/service/conversation-render-window-service.js';
import InteractiveTimeline from '../../src/view/conversation/ConversationTimeline.vue?unit-render';
// The interactive entry needs the same Markdown stub as the SSR timeline fixture.
vi.mock(
  '../../src/view/conversation/AgentMarkdown.vue?unit-render',
  () => import('../../src/view/conversation/AgentMarkdown.vue')
);
// Exercise disclosure without CSS transition scheduling on the in-memory renderer.
vi.mock('vue', async (original) => {
  const vue = await original<typeof import('vue')>();
  return {
    ...vue,
    Transition: vue.defineComponent({
      inheritAttrs: false,
      setup:
        (_, { slots }) =>
        () =>
          slots.default?.()
    })
  };
});
import InteractiveWorkProcess from '../../src/view/conversation/ConversationWorkProcess.vue?unit-render';
import { renderComponent, trigger } from './support/component-renderer.js';
import {
  render,
  conversationItem,
  conversationTurn,
  timelineProps
} from './support/conversation-components-fixture.js';
import { createRenderer, h, nextTick, shallowReactive, shallowRef, ssrContextKey } from 'vue';
import { serializeComposerTag } from '@myagentroam/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import type { Session } from '../../src/model/workbench.js';
import ConversationHeader from '../../src/view/conversation/ConversationHeader.vue';
import ConversationScroll from '../../src/view/conversation/ConversationScroll.vue';
import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';
import ConversationWorkProcess from '../../src/view/conversation/ConversationWorkProcess.vue';
import SessionPerformanceInfo from '../../src/view/conversation/SessionPerformanceInfo.vue';
import ImagePreviewDialogs from '../../src/view/conversation/ImagePreviewDialogs.vue';
import { conversationWorkProcessBlocks } from '../../src/util/conversation-work-process.js';
import { conversationItemLabel } from '../../src/util/conversation-presentation.js';
import { conversationUiEnUS, conversationUiZhCN } from '../../src/i18n/conversation-ui.js';

describe.each(['zh-CN', 'en-US'] as const)('public Conversation components (%s)', (locale) => {
  beforeEach(() => localePreferenceService().setLocale(locale));
  it('omits duplicate header activity indicators for active and idle sessions', async () => {
    const session: Session = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'native-session-1'
    };
    const props = {
      session,
      runner: 'mar-agent',
      filesReady: false,
      terminalReady: false,
      contentSearchReady: false,
      runnerIcon: (runner: string) => `/icons/${runner}.svg`,
      sessionTitle: () => 'Session title'
    };

    const managed = await render(ConversationHeader, {
      ...props,
      session: { ...session, activity: 'RUNNING' }
    });
    const idle = await render(ConversationHeader, {
      ...props,
      session: { ...session, activity: 'IDLE' }
    });

    expect(managed).toContain('Session title');
    expect(managed).toContain('conversation-title-button');
    expect(managed).not.toContain('mar-session-activity');
    expect(idle).not.toContain('mar-session-activity');
  });
  it.each(['workspace', 'conversation'] as const)(
    'shows the %s welcome only for a ready empty conversation',
    async (emptyPrompt) => {
      const props = {
        emptyPrompt,
        hasOlder: false,
        loadingInitial: false,
        initialLoadFailed: false,
        loadingOlder: false,
        hasTurns: false,
        following: true
      };
      for (const locale of ['en-US', 'zh-CN'] as const) {
        localePreferenceService().setLocale(locale);
        const { title, description } = (
          locale === 'en-US' ? conversationUiEnUS : conversationUiZhCN
        ).conversationEmpty[emptyPrompt];
        const html = await render(ConversationScroll, props);
        expect(html).toContain(title);
        expect(html).toContain(description);
        for (const state of [
          { hasTurns: true },
          { hasOlder: true },
          { loadingInitial: true },
          { initialLoadFailed: true },
          { loadingOlder: true },
          { olderError: 'Earlier messages could not be loaded' },
          { emptyPrompt: undefined }
        ]) {
          const hidden = await render(ConversationScroll, { ...props, ...state });
          expect(hidden).not.toContain(title);
          expect(hidden).not.toContain(description);
        }
      }
    }
  );
  it('shows the pruned-history status only when the projected page is the actual history top', async () => {
    const props = {
      historyPruned: true,
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: false
    };
    const notice =
      locale === 'zh-CN'
        ? '较早的对话历史已裁剪，以减少存储占用。'
        : 'Older conversation history was pruned to reduce storage.';
    const top = await render(ConversationScroll, props);
    expect(top).toContain(notice);
    expect(top).toContain('role="status"');
    const middlePage = await render(ConversationScroll, { ...props, hasOlder: true });
    expect(middlePage).not.toContain(notice);
    const olderHistorySurface = await render(ConversationScroll, {
      ...props,
      readingHistory: true
    });
    expect(olderHistorySurface).not.toContain(notice);
  });
  it('renders initial history loading and retry states without exposing older-history controls', async () => {
    const loading = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: true,
      initialLoadFailed: true,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });
    const diagnostics = 'SESSION_HISTORY_INITIAL_FAILED\nRequest ID: history-request-1';
    const tooltipValues: unknown[] = [];
    const failed = await render(
      ConversationScroll,
      {
        hasOlder: true,
        loadingInitial: false,
        initialLoadFailed: true,
        initialError: diagnostics,
        loadingOlder: false,
        hasTurns: true,
        following: true
      },
      undefined,
      tooltipValues
    );

    expect(loading).toContain(
      i18n.global.t('generated.conversationScroll.loadingConversationHistory')
    );
    expect(loading).toContain('mar-read-loading-indicator');
    expect(loading).not.toContain(
      i18n.global.t('generated.conversationScroll.loadEarlierMessages')
    );
    expect(loading).not.toContain(i18n.global.t('common.loadFailedRetry'));
    expect(failed).toContain(i18n.global.t('common.loadFailedRetry'));
    expect(failed).toContain(`aria-description="${diagnostics}"`);
    expect(tooltipValues).toContain(diagnostics);
    expect(failed).not.toContain(i18n.global.t('generated.conversationScroll.loadEarlierMessages'));
  });
  it('renders earlier-history loading before the client measures the scroll range', async () => {
    const loadingOlder = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: true,
      hasTurns: true,
      following: false
    });
    const following = await render(ConversationScroll, {
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });

    expect(loadingOlder).toContain(
      i18n.global.t('generated.conversationScroll.loadingEarlierMessages')
    );
    expect(loadingOlder).toContain('mar-busy-indicator');
    expect(loadingOlder).toContain('mar-read-loading-indicator');
    expect(loadingOlder).not.toContain('data-mar-icon="loading-action"');
    expect(loadingOlder).not.toMatch(
      /<button(?=[^>]*class="[^"]*\bconversation-load-older\b)[^>]*>/u
    );
    expect(loadingOlder).not.toContain(i18n.global.t('generated.conversationScroll.jumpToLatest'));
    expect(following).not.toContain(i18n.global.t('generated.conversationScroll.jumpToLatest'));
    expect(following).not.toContain(i18n.global.t('conversationActivity.historyStart'));
  });
  it('renders older-page retry inline without confusing it with initial loading', async () => {
    const html = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: false,
      olderError: 'PAGE_FAILED <details>'
    });
    expect(html).toContain('aria-description="PAGE_FAILED &lt;details&gt;"');
    expect(html).not.toContain('<details>');
    expect(html).toContain(i18n.global.t('common.loadFailedRetry'));
    expect(html).not.toContain(
      i18n.global.t('generated.conversationScroll.reloadConversationHistory')
    );
    expect(html).not.toContain(i18n.global.t('conversationActivity.historyStart'));
  });
  it('keeps the idle history trigger silent without a load button or beginning notice', async () => {
    const html = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });
    expect(html).toContain('conversation-history-control');
    expect(html).not.toContain(i18n.global.t('generated.conversationScroll.loadEarlierMessages'));
    expect(html).not.toContain(i18n.global.t('common.loadFailedRetry'));
    expect(html).not.toContain(i18n.global.t('conversationActivity.historyStart'));
    expect(html).not.toContain('mar-busy-indicator');
  });
  it('renders the same completed round duration with and without runtime Run metadata', async () => {
    const turns = ['first', 'last'].map((id, index) =>
      conversationTurn(
        [
          {
            ...conversationItem(id, index === 0 ? 'user_message' : 'assistant_message', {
              text: id
            }),
            startedAt: index === 0 ? 1000 : 20000
          }
        ],
        {
          id,
          turnId: 'round',
          segmentIndex: index,
          runId: 'run',
          status: 'SUCCEEDED',
          completedAt: index === 0 ? 5000 : 21000
        }
      )
    );
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns,
      runs: [{ id: 'run', status: 'SUCCEEDED', startedAt: 2_000, completedAt: 22_000 }]
    });
    // Neither a message nor the round footer needs a collapsible process subtree.
    expect(html).not.toContain('process-body');
    expect(html).toContain('data-entry-key="session-1:first"');
    expect(html).toContain('data-entry-key="session-1:last"');
    expect(html.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(html).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
    const historical = await render(ConversationTimeline, {
      ...timelineProps,
      turns: turns.map((turn) => ({ ...turn, runId: null }))
    });
    expect(historical.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(historical).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
  });
  it('renders a completed historical round once without runtime Run metadata', async () => {
    const turns = [
      conversationTurn(
        [
          {
            ...conversationItem('input', 'user_message', { text: 'Start' }),
            startedAt: 1000
          }
        ],
        {
          id: 'first',
          turnId: 'original',
          segmentIndex: 0,
          runId: null,
          status: 'SUCCEEDED',
          completedAt: 5000
        }
      ),
      conversationTurn([conversationItem('answer', 'assistant_message', { text: 'Done' })], {
        id: 'last',
        turnId: 'original',
        segmentIndex: 1,
        runId: null,
        status: 'SUCCEEDED',
        completedAt: 21000
      })
    ];
    const html = await render(ConversationTimeline, { ...timelineProps, turns, runs: [] });
    expect(html.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(html).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
    const branch = await render(ConversationTimeline, {
      ...timelineProps,
      hosted: true,
      turns: turns.map((turn) =>
        turn.id === 'last'
          ? { ...turn, items: [...turn.items, conversationItem('fork', 'fork_boundary', {})] }
          : turn
      ),
      runs: []
    });
    expect(branch.match(/class="conversation-(?:run-duration|fork-marker)"/gu)).toEqual([
      'class="conversation-run-duration"',
      'class="conversation-fork-marker"'
    ]);
    const partial = await render(ConversationTimeline, {
      ...timelineProps,
      turns: turns.slice(1),
      runs: []
    });
    expect(partial).not.toContain('class="conversation-run-duration"');
  });
  it('uses a retry link only for a failed page with earlier history and displayed turns', async () => {
    const props = {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      olderError: 'PAGE_FAILED',
      hasTurns: true,
      following: true
    };
    const html = await render(ConversationScroll, props);
    expect(html).toMatch(
      /<button(?=[^>]*class="[^"]*\bmar-ui-button\b)(?=[^>]*class="[^"]*\bmar-ui-button--inline\b)(?=[^>]*class="[^"]*\bconversation-load-older\b)[^>]*>/u
    );
    for (const state of [{ hasOlder: false }, { hasTurns: false }]) {
      const hidden = await render(ConversationScroll, { ...props, ...state });
      expect(hidden).not.toContain(i18n.global.t('common.loadFailedRetry'));
    }
  });
  it('does not reserve room around the session status before measuring the scroll range', async () => {
    const props = {
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true
    };
    const statusSlot = { status: () => h('span', 'status') };
    const reading = await render(ConversationScroll, { ...props, following: false }, statusSlot);
    expect(reading).toContain('class="conversation-status"');
    expect(reading).not.toContain('conversation-status has-latest');
  });
  it('renders an error card with the Node error code, HTTP status and safe message', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem(
            'error-1',
            'error',
            {
              code: 'RUNNER_FAILED',
              httpStatus: 502,
              message: 'The upstream runner rejected the request.'
            },
            'FAILED'
          )
        ])
      ]
    });

    expect(html).toContain(i18n.global.t('generated.conversationPresentation.error'));
    expect(html).toContain(
      i18n.global.t('generated.conversationPresentation.httpStatus', { value0: 502 })
    );
    expect(html).toContain('RUNNER_FAILED');
    expect(html).toContain('The upstream runner rejected the request.');
  });
  it('shows plain-text ChatGPT usage guidance only for the precise limit code', async () => {
    for (const code of [
      'subscription_sharing_usage_limit_exceeded',
      'rate_limit_error',
      'subscription_sharing_user_not_eligible',
      ''
    ]) {
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        turns: [
          conversationTurn([
            conversationItem(
              'usage-error',
              'error',
              {
                code,
                httpStatus: 429,
                message: 'subscription_sharing_usage_limit_exceeded: upstream diagnostic'
              },
              'FAILED'
            )
          ])
        ]
      });
      expect(html).toContain('upstream diagnostic');
      expect(html).not.toContain('href="https://chatgpt.com/settings/usage"');
      expect(html).not.toContain('mar-ui-button--primary');
      if (code === 'subscription_sharing_usage_limit_exceeded') {
        expect(html).toContain('https://chatgpt.com/settings/usage');
        expect(html).toContain(
          locale === 'zh-CN' ? '请打开' : 'Open https://chatgpt.com/settings/usage'
        );
        expect(html).toContain(code);
      } else {
        expect(html).not.toContain('https://chatgpt.com/settings/usage');
      }
    }
  });
  it('keeps message identity and copy controls without default role headings', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('user-1', 'user_message', { text: 'User text' }),
          conversationItem('assistant-1', 'assistant_message', { text: 'Assistant text' })
        ])
      ]
    });

    expect(
      html.match(/class="conversation-message-action mar-icon-button mar-icon-action\b/gu)
    ).toHaveLength(2);
    expect(html).not.toContain('class="conversation-item-heading"');
    expect(html).toContain('User text');
    expect(html).toContain('Assistant text');
    for (const kind of ['user_message', 'assistant_message'])
      expect(html).toContain(
        `aria-label="${i18n.global.t('generated.conversationTimeline.copyMessage', { value0: conversationItemLabel(kind) })}"`
      );
  });
  it('passes the reply streaming state only on preview-enabled assistant messages', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('finished', 'assistant_message', { text: 'Finished reply' }),
          conversationItem(
            'streaming',
            'assistant_message',
            { text: 'Streaming reply' },
            'IN_PROGRESS'
          )
        ])
      ]
    });

    expect(html).toMatch(
      /data-preview-fences="true" data-streaming-fences="false"[^>]*>Finished reply/u
    );
    expect(html).toMatch(
      /data-preview-fences="true" data-streaming-fences="true"[^>]*>Streaming reply/u
    );
  });
  it('removes legacy performance from assistant cards and exposes independent session metrics', async () => {
    const messages = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('assistant', 'assistant_message', {
            text: 'Assistant text',
            performance: { latencyMs: 420, tokensPerSecond: 42 }
          })
        ])
      ]
    });
    expect(messages).not.toContain('conversation-message-performance');
    expect(messages).not.toContain('420 ms');
    expect(messages).not.toContain('42.0 token/s');
    const info = await render(SessionPerformanceInfo, {
      performance: { runId: 'run', latencyMs: 420, tokensPerSecond: 42 }
    });
    expect(info).toContain('session-performance-info');
    expect(info).toContain('mar-icon-button mar-icon-action');
    expect(info).toContain('420 ms');
    expect(info).toContain('TPS: 42.0');
    expect(info).toContain(
      i18n.global.t('generated.conversationTimeline.providerOutputTps', { value: '42.0' })
    );
    expect(info).not.toContain('Output tokens');
    for (const performance of [
      { runId: 'run', latencyMs: 0 },
      { runId: 'run', tokensPerSecond: 0 }
    ])
      expect(await render(SessionPerformanceInfo, { performance })).toContain(
        'session-performance-info'
      );
    expect(await render(SessionPerformanceInfo, { performance: undefined })).not.toContain(
      'session-performance-info'
    );
  });
  it('shows live session metrics on the last matching process and retains them at completion', async () => {
    const item = {
      ...conversationItem('tool', 'tool_call', { toolName: 'Read' }, 'IN_PROGRESS'),
      processGroup: { id: 'active-process', isStart: true as const }
    };
    const props = {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([item], { status: 'RUNNING' })]
    };
    const initial = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 420 }
    });
    expect(initial).toContain('420 ms');
    expect(initial).not.toContain('token/s');
    const updated = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 900, tokensPerSecond: 0 }
    });
    expect(updated).toContain('900 ms');
    expect(updated).toContain('TPS: 0.0');
    expect(updated).not.toContain('420 ms');
    expect(updated.match(/class="session-performance-info /g)).toHaveLength(1);
    const completed = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 420 },
      runs: [{ id: 'run-1', status: 'SUCCEEDED' }],
      turns: [conversationTurn([{ ...item, status: 'COMPLETED' }])]
    });
    expect(completed).toContain('420 ms');
    expect(completed).toContain('session-performance-info');
    for (const overrides of [
      { performance: { runId: 'other', latencyMs: 420 } },
      { performance: { runId: 'run-1', latencyMs: 420 }, synchronized: false }
    ]) {
      const html = await render(ConversationTimeline, { ...props, ...overrides });
      expect(html).not.toContain('420 ms');
    }
  });
  it('does not read hidden process summaries when the first paint only shows replies', async () => {
    let reads = 0;
    const hidden = {
      id: 'hidden',
      kind: 'reasoning',
      status: 'COMPLETED',
      processGroup: { id: 'previous', isStart: true as const },
      payload: {
        get sections() {
          reads++;
          return [{ text: 'Old summary' }];
        }
      }
    };
    const replies = Array.from({ length: 48 }, (_, i) =>
      conversationItem('reply-' + i, 'assistant_message', { text: 'Reply ' + i })
    );
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      initializing: true,
      turns: [conversationTurn([hidden, ...replies])]
    });
    expect(html).toContain('reply-47');
    expect(reads).toBe(0);
  });
  it('does not recompute hidden process metadata as cached history mounts in frames', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    class HostNode {
      constructor(readonly type: string) {}
      closest() {
        return null;
      }
    }
    const renderer = createRenderer<HostNode, HostNode>({
      patchProp() {},
      insert() {},
      remove() {},
      createElement: (type) => new HostNode(type),
      createText: () => new HostNode('#text'),
      createComment: () => new HostNode('#comment'),
      setText() {},
      setElementText() {},
      parentNode: () => null,
      nextSibling: () => null
    });
    let sectionReads = 0;
    const payload = {
      representation: 'summary',
      get sections() {
        sectionReads++;
        return [{ text: 'Earlier process summary' }];
      }
    };
    const hidden = {
      id: 'hidden-reasoning',
      kind: 'reasoning',
      status: 'COMPLETED',
      payload,
      processGroup: { id: 'process', isStart: true as const }
    };
    const items = [
      hidden,
      ...Array.from({ length: 20 }, (_, index) =>
        conversationItem(`message-${index}`, 'assistant_message', { text: 'x'.repeat(32 * 1024) })
      ),
      {
        ...conversationItem('tail-step', 'command_execution', { command: 'echo ready' }),
        processGroup: { id: 'process' }
      }
    ];
    const props = shallowRef({
      ...timelineProps,
      initializing: true,
      turns: [conversationTurn(items)]
    });
    const app = renderer.createApp({ render: () => h(ConversationTimeline, props.value) });
    app.use(i18n);
    app.provide(ssrContextKey, { modules: new Set<string>() });
    app.config.warnHandler = () => {};
    app.mount(new HostNode('container'));
    try {
      props.value = { ...props.value, initializing: false };
      await nextTick();
      expect(sectionReads).toBeGreaterThan(0);
      const initialReads = sectionReads;
      for (let batch = 0; batch < 3; batch++) {
        const [id, callback] = [...frames.entries()][0]!;
        frames.delete(id);
        await callback(0);
        await nextTick();
        expect(sectionReads).toBe(initialReads);
      }
      expect(frames.size).toBeGreaterThan(0);
      props.value = { ...props.value, turns: [conversationTurn([...items])] };
      await nextTick();
      expect(sectionReads).toBeGreaterThan(initialReads);
    } finally {
      app.unmount();
    }
  });
  function mountTimeline(props: object) {
    vi.stubGlobal('window', {
      matchMedia: () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal('document', {
      documentElement: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.stubGlobal('getComputedStyle', () => ({ lineHeight: '20px' }));
    return renderComponent(InteractiveTimeline, props as Record<string, unknown>);
  }
  it('cancels the previous workspace render batch before restoring a cached conversation', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const turns = (sessionId: string) => [
      conversationTurn(
        Array.from({ length: 100 }, (_, index) =>
          conversationItem(`${sessionId}-${index}`, 'user_message', {
            text: 'x'.repeat(32 * 1024)
          })
        ),
        { id: sessionId, sessionId }
      )
    ];
    const props = shallowReactive({ ...timelineProps, initializing: true, turns: turns('first') });
    const windowFactory = vi.spyOn(renderWindow, 'createConversationRenderWindow');
    const app = mountTimeline(props);
    const windowInput = windowFactory.mock.calls[0]![0];
    const count = () => app.findAll('article').filter((el) => el.props['data-entry-key']).length;
    try {
      expect(count()).toBe(1);
      props.initializing = false;
      await nextTick();
      expect(frames.size).toBe(1);
      const [firstFrameId, firstFrame] = [...frames.entries()][0]!;
      frames.delete(firstFrameId);
      const rendering = firstFrame(0);
      // A live snapshot can arrive while the batch is waiting for Vue's DOM flush.
      props.turns = turns('first');
      await rendering;
      await nextTick();
      expect(count()).toBe(2);
      const staleFrame = [...frames.values()][0]!;
      Object.assign(props, { initializing: true, turns: turns('second') });
      await nextTick();
      expect(count()).toBe(1);
      // Even an already-dispatched callback must not expand the new workspace's window.
      await staleFrame(0);
      await nextTick();
      expect(count()).toBe(1);
      expect(frames.size).toBe(0);
      props.initializing = false;
      await nextTick();
      for (let batch = 0; batch < 120 && frames.size > 0; batch += 1) {
        const [id, callback] = [...frames.entries()][0]!;
        frames.delete(id);
        await callback(0);
        await nextTick();
      }
      expect(windowInput.itemCount.value).toBe(100);
      expect(count()).toBeGreaterThan(0);
      expect(frames.size).toBe(0);
    } finally {
      app.unmount();
    }
  });
  it('updates copy and branch labels on a mounted reply after a locale change', async () => {
    const reply = conversationItem('reply', 'assistant_message', {
      text: 'History boundary',
      rewindAfter: 'after-reply'
    });
    const app = mountTimeline({
      ...timelineProps,
      rewindEnabled: true,
      turns: [conversationTurn([reply])]
    });
    try {
      const actions = app
        .findAll('button')
        .filter((node) => String(node.props.class).includes('conversation-message-action'));
      for (const language of [locale, locale === 'en-US' ? 'zh-CN' : 'en-US'] as const) {
        localePreferenceService().setLocale(language);
        await nextTick();
        expect(actions.map((node) => node.props['aria-label'])).toEqual([
          i18n.global.t('generated.conversationTimeline.copyMessage3', { value0: 'Agent' }),
          i18n.global.t('generated.conversationTimeline.createSessionBranchAfterMessage')
        ]);
      }
    } finally {
      app.unmount();
      localePreferenceService().setLocale(locale);
    }
  });
  it('shows a check only after copying succeeds and resets it after 500ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const item = conversationItem('user-1', 'user_message', {
      text: [
        serializeComposerTag('mar_session_origin', {
          sessionId: 'source-session',
          name: 'Reviewer',
          relation: 'other'
        }),
        serializeComposerTag('mar_steer', { message: 'Copied text' })
      ].join('\n')
    });
    let copied: (() => void) | undefined;
    const app = mountTimeline({
      ...timelineProps,
      turns: [conversationTurn([item])],
      onCopy: (text: string, done: () => void) => {
        expect(text).toBe('Copied text');
        copied = done;
      }
    });
    const action = () =>
      app
        .findAll('button')
        .find((n) => String(n.props.class).includes('conversation-message-action'))!;
    const label = () => action().props['aria-label'];
    try {
      const initial = label();
      expect(initial).toEqual(expect.any(String));
      const success = i18n.global.t('generated.conversationTimeline.copiedMessage');
      expect(initial).not.toBe(success);
      await trigger(action(), 'onClick', { stopPropagation: vi.fn() });
      expect(label()).toBe(initial);
      copied?.();
      await nextTick();
      expect(label()).toBe(success);
      await vi.advanceTimersByTimeAsync(499);
      expect(label()).toBe(success);
      await vi.advanceTimersByTimeAsync(1);
      expect(label()).toBe(initial);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });
  it('renders authoritative process groups without collecting items by kind', async () => {
    const firstGroup = 'process-one';
    const secondGroup = 'process-two';
    const items = [
      {
        ...conversationItem('reasoning-1', 'reasoning', {
          representation: 'summary',
          sections: [{ text: 'First process reasoning marker' }]
        }),
        processGroup: { id: firstGroup, isStart: true as const }
      },
      {
        ...conversationItem('tool-1', 'tool_call', { toolName: 'First process tool marker' }),
        processGroup: { id: firstGroup }
      },
      {
        ...conversationItem('command-1', 'command_execution', {
          command: 'First process command marker'
        }),
        processGroup: { id: firstGroup }
      }
    ];
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [
        conversationTurn(items, {
          id: 'segment-1',
          turnId: 'turn-1',
          segmentIndex: 0,
          status: 'RUNNING'
        }),
        conversationTurn(
          [
            {
              ...conversationItem('reasoning-2', 'reasoning', {
                representation: 'visible_thinking',
                sections: [{ text: 'Second process marker' }]
              }),
              processGroup: { id: secondGroup, isStart: true as const }
            }
          ],
          { id: 'segment-2', turnId: 'turn-1', segmentIndex: 1, status: 'RUNNING' }
        )
      ]
    });

    expect(html.match(/class="process-heading"/gu)).toHaveLength(2);
    expect(html).toContain('data-process-id="process-one"');
    expect(html).toContain('data-process-id="process-two"');
    expect(html.match(/\bprocess-body\b/gu)).toHaveLength(2);
    const markers = [
      'data-process-id="process-one"',
      'data-process-id="process-two"',
      'Second process marker'
    ];
    expect(html).not.toContain('First process reasoning marker');
    expect(html).not.toContain('First process tool marker');
    expect(html).not.toContain('First process command marker');
    // Collapsing affects mounting, not authoritative membership or record order.
    const projected = conversationWorkProcessBlocks([conversationTurn(items)])[0]!;
    expect(projected.preview?.text).toBe('First process reasoning marker');
    expect(
      projected.entries.flatMap(({ displayItem }) =>
        'items' in displayItem ? displayItem.items.map((item) => item.id) : [displayItem.item.id]
      )
    ).toEqual(items.map((item) => item.id));
    const positions = markers.map((marker) => html.indexOf(marker));
    expect(markers.filter((_, index) => positions[index]! < 0)).toEqual([]);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });
  it('uses authoritative Run activity for process disclosure without warning aggregation', async () => {
    const groupId = 'process-live';
    const segment = conversationTurn(
      [
        {
          ...conversationItem(
            'tool-running',
            'tool_call',
            { toolName: 'Still running' },
            'IN_PROGRESS'
          ),
          processGroup: { id: groupId, isStart: true as const }
        },
        {
          ...conversationItem('warning-1', 'warning', { message: 'A visible warning' }),
          processGroup: { id: groupId }
        },
        conversationItem('assistant-reply', 'assistant_message', { text: 'The reply arrived.' })
      ],
      { status: 'SUCCEEDED' }
    );
    const active = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'RUNNING' }]
    )[0]!;
    expect(active).toMatchObject({ sealed: true, active: true, status: 'executing' });
    const activeHtml = await render(
      ConversationWorkProcess,
      { block: active, synchronized: true },
      { default: () => h('span', 'Process details') }
    );
    expect(activeHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(activeHtml).toContain(
      i18n.global.t('conversationProcess.namedActivity', {
        activity: i18n.global.t('conversationProcess.activity.tool'),
        name: 'Still running'
      })
    );
    expect(activeHtml).toContain('process-activity-indicator');
    expect(activeHtml).toContain('mar-busy-indicator');
    expect(activeHtml).not.toContain(i18n.global.t('conversationProcess.warning'));

    const disconnectedHtml = await render(
      ConversationWorkProcess,
      {
        block: active,
        synchronized: false
      },
      { default: () => h('span', 'Cached process details') }
    );
    expect(disconnectedHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(disconnectedHtml).toContain('Cached process details');
    expect(disconnectedHtml).not.toContain('process-activity-indicator');

    const ended = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'SUCCEEDED' }]
    )[0]!;
    expect(ended).toMatchObject({ sealed: true, active: false, status: 'completed' });
    const endedHtml = await render(
      ConversationWorkProcess,
      { block: ended, synchronized: true },
      { default: () => h('span', 'Process details') }
    );
    expect(endedHtml).toMatch(/class="process-heading"[^>]*aria-expanded="false"/u);
    expect(endedHtml).toContain('aria-hidden="true"');
    expect(endedHtml).not.toContain(i18n.global.t('conversationActivity.running'));
    expect(endedHtml).not.toContain('process-activity-indicator');

    const anchoredHtml = await render(
      ConversationWorkProcess,
      { block: ended, synchronized: true, historyHitId: 'historical-reply' },
      { default: () => h('span', 'Historical search result') }
    );
    expect(anchoredHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(anchoredHtml).toContain('Historical search result');

    const partial = conversationWorkProcessBlocks([
      conversationTurn(
        [
          {
            ...conversationItem('tool-partial', 'tool_call', { toolName: 'Loaded suffix' }),
            processGroup: { id: 'process-partial' }
          }
        ],
        { runId: null }
      )
    ])[0]!;
    const partialHtml = await render(
      ConversationWorkProcess,
      { block: partial, synchronized: false },
      { default: () => h('span', 'Partial details') }
    );
    expect(partial.partial).toBe(true);
    expect(partialHtml).toContain(i18n.global.t('conversationProcess.partial'));
    expect(partialHtml).not.toContain('process-activity-indicator');
  });
  it('counts Read file rows rather than calls without mounting closed batch details', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [
        conversationTurn(
          [
            conversationItem('batch', 'tool_call', {
              toolName: 'read',
              toolPresentation: { kind: 'READ', paths: ['src/a.ts', 'src/a.ts', 'test/a.ts'] },
              outputSummary: 'Unopened batch output'
            }),
            conversationItem('repeat', 'tool_call', {
              toolName: 'Read',
              toolPresentation: { kind: 'READ', paths: ['src/a.ts'] }
            }),
            conversationItem('pathless', 'tool_call', { toolPresentation: { kind: 'READ' } })
          ].map((item, index) => ({
            ...item,
            processGroup: { id: 'read-process', ...(index === 0 ? { isStart: true as const } : {}) }
          }))
        )
      ]
    });
    expect(html).toContain(i18n.global.t('toolPresentation.files', { count: 3 }));
    expect(html).not.toContain(i18n.global.t('toolPresentation.calls', { count: 3 }));
    expect(html).not.toContain('conversation-tool-detail');
    expect(html).not.toContain('src/a.ts');
    expect(html).not.toContain('Unopened batch output');
  });
  it('omits an unknown Read file count instead of claiming zero files', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('pathless', 'tool_call', { toolPresentation: { kind: 'READ' } })
        ])
      ]
    });
    expect(html).toContain(i18n.global.t('toolPresentation.title.READ'));
    expect(html).not.toContain(i18n.global.t('toolPresentation.files', { count: 0 }));
  });
  it.each([
    ['command_execution', { command: 'echo test' }],
    ['tool_call', { toolName: 'lookup' }],
    ['tool_call', { toolName: 'read', toolPresentation: { kind: 'READ', paths: ['a.ts'] } }]
  ])('keeps a single %s record inside a persistent collapsed group (%j)', async (kind, payload) => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([conversationItem('single', kind as string, payload)])]
    });
    expect(html).toMatch(/<details class="conversation-record-group"[^>]*>/u);
    expect(html).not.toMatch(/<details class="conversation-record-group"[^>]*\bopen\b/u);
    expect(html).not.toContain('<div class="conversation-record-group"');
    expect(html).toContain(
      i18n.global.t(
        (payload as { toolPresentation?: unknown }).toolPresentation
          ? 'toolPresentation.files'
          : 'toolPresentation.calls',
        { count: 1 }
      )
    );
  });
  it.each([
    ['IN_PROGRESS', undefined],
    ['COMPLETED', undefined],
    ['FAILED', undefined],
    ['IN_PROGRESS', 'BACKGROUND'],
    ['COMPLETED', 'BACKGROUND'],
    ['FAILED', 'BACKGROUND'],
    ['IN_PROGRESS', 'BLOCKING']
  ])(
    'keeps Node-assigned process IDs around a %s compaction item in %s mode',
    async (status, mode) => {
      const before = {
        ...conversationItem('reasoning-before', 'reasoning', {
          representation: 'summary',
          sections: [{ text: 'Before compact' }]
        }),
        processGroup: { id: 'process-before', isStart: true as const }
      };
      const compact = conversationItem(
        'compact',
        'context_compaction',
        { mode, phase: status === 'COMPLETED' ? 'COMPLETED' : 'STARTED' },
        status
      );
      const after = {
        ...conversationItem('reasoning-after', 'reasoning', {
          representation: 'visible_thinking',
          sections: [{ text: 'After compact' }]
        }),
        processGroup: { id: 'process-after', isStart: true as const }
      };
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn([before, compact, after], { status: 'RUNNING' })]
      });

      expect(html).toContain('data-process-id="process-before"');
      expect(html).toContain('data-process-id="process-after"');
      expect(html).not.toContain('Before compact');
      const visibleCompact = mode !== 'BACKGROUND' || status === 'COMPLETED';
      const compactMarker = 'data-entry-key="session-1:compact"';
      expect(html.includes(compactMarker)).toBe(visibleCompact);
      const positions = [
        'data-process-id="process-before"',
        ...(visibleCompact ? [compactMarker] : []),
        'data-process-id="process-after"',
        'After compact'
      ].map((marker) => html.indexOf(marker));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((left, right) => left - right));
    }
  );
  it('hides empty reasoning and renders public sections without a separate summary', async () => {
    const empty = conversationItem('reasoning-restored', 'reasoning', {
      sections: [{ text: ' \n\t' }]
    });
    const hidden = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([empty], { status: 'RUNNING' })]
    });
    expect(hidden).not.toContain('conversation-item reasoning reasoning-group');

    const payload = {
      representation: 'summary',
      sections: [{ text: 'Public reasoning without a separate summary' }]
    };
    expect(payload).not.toHaveProperty('summary');
    const restored = { ...empty, payload };
    const shown = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([restored], { status: 'RUNNING' })]
    });
    expect(restored.id).toBe(empty.id);
    expect(shown).toMatch(/class="conversation-item reasoning reasoning-group"/u);
    expect(shown).toContain('Public reasoning without a separate summary');
  });
  it('renders separate Node process IDs around a visible Agent reply', async () => {
    const before = {
      ...conversationItem('reasoning-before', 'reasoning', {
        representation: 'summary',
        sections: [{ text: 'Before reply process marker' }]
      }),
      processGroup: { id: 'process-before-reply', isStart: true as const }
    };
    const reply = conversationItem('reply', 'assistant_message', {
      text: 'The reply establishes a process boundary.'
    });
    const after = {
      ...conversationItem('reasoning-after', 'reasoning', {
        representation: 'unspecified',
        sections: [{ text: 'After reply process marker' }]
      }),
      processGroup: { id: 'process-after-reply', isStart: true as const }
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([before, reply, after], { status: 'RUNNING' })]
    });

    expect(html).toContain('data-process-id="process-before-reply"');
    expect(html).toContain('data-process-id="process-after-reply"');
    expect(html).not.toContain('Before reply process marker');
    const positions = [
      'data-process-id="process-before-reply"',
      'The reply establishes a process boundary.',
      'data-process-id="process-after-reply"',
      'After reply process marker'
    ].map((marker) => html.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });
  it('preserves manual process disclosure across Run activity updates', async () => {
    const groupId = 'process-manual';
    const segment = conversationTurn([
      {
        ...conversationItem('tool-active', 'tool_call', { toolName: 'read' }, 'IN_PROGRESS'),
        processGroup: { id: groupId, isStart: true as const }
      }
    ]);
    const active = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'RUNNING' }]
    )[0]!;
    const ended = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'SUCCEEDED' }]
    )[0]!;
    const props = shallowReactive({ block: active, synchronized: true });
    const app = renderComponent(InteractiveWorkProcess, props);
    const heading = () =>
      app.findAll('button').find((node) => node.props.class === 'process-heading')!;
    const open = () => heading().props['aria-expanded'];
    try {
      expect(open()).toBe(true);
      await trigger(heading(), 'onClick');
      expect(open()).toBe(false);

      props.block = ended;
      await nextTick();
      expect(open()).toBe(false);

      await trigger(heading(), 'onClick');
      expect(open()).toBe(true);
      props.block = active;
      await nextTick();
      expect(open()).toBe(true);
    } finally {
      app.unmount();
    }
  });
  it('renders public reasoning text in its Node-assigned process without a progress animation', async () => {
    const reasoning = {
      ...conversationItem(
        'reasoning-visible',
        'reasoning',
        {
          representation: 'visible_thinking',
          sections: [{ text: 'Public reasoning content marker.' }]
        },
        'IN_PROGRESS'
      ),
      processGroup: { id: 'process-reasoning', isStart: true as const }
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([reasoning], { status: 'RUNNING' })]
    });

    expect(html).toContain('data-process-id="process-reasoning"');
    expect(html).toContain('Public reasoning content marker');
    expect(html).not.toContain('reasoning-progress');
  });
  it.each([
    ['  Read files  ', false],
    ['Read  files', true],
    ['Read files again', true],
    [null, true]
  ] as const)(
    'compares the reasoning subtitle with visible activity %s',
    async (activity, visible) => {
      const processGroup = { id: 'activity' };
      const items = [
        {
          ...conversationItem('thought', 'reasoning', {
            activityMode: true,
            sections: [{ text: 'Read files' }]
          }),
          processGroup: { ...processGroup, isStart: true as const }
        },
        {
          ...conversationItem('command', 'command_execution', { activity, command: 'Read files' }),
          processGroup
        }
      ];
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn(items, { status: 'RUNNING' })]
      });
      expect(html.includes('class="process-summary"')).toBe(activity !== null);
      expect(html.includes('reasoning-subtitle')).toBe(visible);
      expect(/class="conversation-group-preview"[^>]*>Read files</u.test(html)).toBe(
        activity === null
      );
    }
  );
  it.each(['summary', 'visible_thinking', 'unspecified'])(
    'shows %s previews above only the active process and retains its reasoning row',
    async (representation) => {
      const text =
        representation === 'summary'
          ? '**Inspect files**\nFull summary detail'
          : 'Inspect files: full thinking detail\n\nLater paragraph';
      const reasoning = {
        ...conversationItem('preview', 'reasoning', { representation, sections: [{ text }] }),
        processGroup: { id: 'preview-process', isStart: true as const }
      };
      const props = {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn([reasoning], { status: 'RUNNING' })]
      };
      const html = await render(ConversationTimeline, props);
      expect(html).toMatch(/class="process-summary"[^>]*>Inspect files<\/p>/u);
      expect(html).toContain('reasoning-group');
      expect(html).not.toContain('reasoning-subtitle');
      const offline = await render(ConversationTimeline, { ...props, synchronized: false });
      expect(offline).not.toContain('class="process-summary"');
      expect(offline).toMatch(/class="reasoning-subtitle"[^>]*>Inspect files<\/span>/u);
      expect(html).not.toContain('full thinking detail');
      expect(html).not.toContain('Full summary detail');
      const closed = await render(ConversationTimeline, { ...props, runs: [] });
      expect(closed).not.toContain('class="process-summary"');
      expect(closed).not.toContain('reasoning-subtitle');
      const sealed = await render(ConversationTimeline, {
        ...props,
        turns: [
          conversationTurn(
            [reasoning, conversationItem('reply', 'assistant_message', { text: 'Public reply' })],
            { status: 'RUNNING' }
          )
        ]
      });
      expect(sealed).not.toContain('class="process-summary"');
      expect(sealed).toContain('Public reply');
    }
  );
  it.each(['SUCCEEDED', 'CANCELLED', 'FAILED'])(
    'hides the top preview after the process Run reaches %s',
    async (status) => {
      const reasoning = {
        ...conversationItem('terminal-preview', 'reasoning', {
          representation: 'summary',
          sections: [{ text: '**Inspect files**\nFull summary detail' }]
        }),
        processGroup: { id: 'terminal-process', isStart: true as const }
      };
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status }],
        turns: [conversationTurn([reasoning], { status })]
      });
      expect(html).toContain('data-process-id="terminal-process"');
      expect(html).not.toContain('class="process-summary"');
      expect(html).toContain('aria-expanded="false"');
    }
  );
  it('renders approval details and gates approval decisions on the supplied Node readiness', async () => {
    const approval = conversationItem(
      'approval-1',
      'approval_request',
      {
        approvalId: 'approval-1',
        approvalStatus: 'PENDING',
        approval: {
          toolName: 'shell',
          reason: 'Confirm the target.',
          input: { command: 'git status', cwd: '/fixture' }
        },
        expiresAt: 1_800_000_000_000
      },
      'PENDING'
    );
    const unavailable = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([approval])]
    });
    const ready = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [conversationTurn([approval], { status: 'WAITING_APPROVAL' })]
    });

    expect(unavailable).toContain('shell');
    expect(unavailable).toContain(i18n.global.t('presentation.command'));
    expect(unavailable).toContain('git status');
    expect(unavailable).toContain('/fixture');
    expect(unavailable).toContain('Confirm the target.');
    expect(unavailable).not.toContain(i18n.global.t('generated.conversationApprovals.allow'));
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.allow'));
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.deny'));
    expect(ready).toContain('mar-ui-button--primary');
    expect(ready).not.toContain('mar-ui-button--danger');
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.expires'));
    for (const status of ['APPROVED', 'REJECTED', 'EXPIRED', 'WITHDRAWN'] as const) {
      const settled = await render(ConversationTimeline, {
        ...timelineProps,
        nodeReady: true,
        turns: [
          conversationTurn(
            [{ ...approval, payload: { ...(approval.payload as object), approvalStatus: status } }],
            { status: 'RUNNING' }
          )
        ]
      });
      expect(settled).not.toContain('class="approval-actions"');
      if (status === 'WITHDRAWN') {
        expect(settled).toContain(i18n.global.t('presentation.approvalWithdrawn'));
        expect(settled).toContain('git status');
      }
    }
    const cancelled = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [conversationTurn([approval], { status: 'CANCELLED' })]
    });
    expect(cancelled).not.toContain('class="approval-actions"');
  });
  it('renders Node-provided input questions and keeps a runless request non-submittable', async () => {
    const question = {
      id: 'scope',
      prompt: 'Which scope should be changed?',
      options: [{ label: 'Public API only', value: 'public-api' }],
      allowOther: true,
      input: 'SINGLE_SELECT' as const
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [
        conversationTurn(
          [
            conversationItem('input-1', 'user_input_request', { requestId: 'request-1' }, 'PENDING')
          ],
          { runId: null, status: 'WAITING_INPUT' }
        )
      ],
      userInputQuestions: () => [question]
    });

    expect(html).toContain('Which scope should be changed?');
    expect(html).toContain('Public API only');
    expect(html).toContain(i18n.global.t('generated.conversationTimeline.orEnterAnotherAnswer'));
    const submit = html
      .match(/<button\b[^>]*>[\s\S]*?<\/button>/gu)
      ?.find((button) =>
        button.includes(i18n.global.t('generated.conversationTimeline.submitAnswers'))
      );
    expect(submit).toBeDefined();
    expect(submit).toMatch(/^<button\b[^>]*\sdisabled(?:\s|>|=)/u);
  });
  it('keeps Rewind independent of Run state while gating Rollback on terminal user boundaries', async () => {
    const userMessage = conversationItem(
      'user-1',
      'user_message',
      { text: 'Original user text' },
      'COMPLETED'
    );
    const eligible = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: true,
      rollbackEnabled: true,
      turns: [
        conversationTurn([userMessage], {
          status: 'FAILED',
          rewind: { before: 'before-1', after: 'after-1' }
        })
      ]
    });
    const running = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: true,
      rollbackEnabled: true,
      turns: [
        conversationTurn([userMessage], {
          status: 'RUNNING',
          rewind: { before: 'before-1', after: 'after-1' }
        })
      ]
    });

    expect(eligible).toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(eligible).toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
    expect(running).toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(running).not.toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
    const disabled = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: false,
      rollbackEnabled: false,
      turns: [conversationTurn([userMessage], { rewind: { before: 'before-1', after: 'after-1' } })]
    });
    expect(disabled).not.toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(disabled).not.toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
  });
  it.each(['user_message', 'assistant_message'])(
    'distinguishes branch and rollback icons on %s actions',
    async (kind) => {
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        rewindEnabled: true,
        rollbackEnabled: true,
        turns: [
          conversationTurn([conversationItem('message-1', kind, { text: 'History boundary' })], {
            rewind: { before: 'before-1', after: 'after-1' }
          })
        ]
      });
      const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/gu) ?? [];
      const branchLabel = i18n.global.t(
        kind === 'user_message'
          ? 'generated.conversationTimeline.createSessionBranchBeforeMessage'
          : 'generated.conversationTimeline.createSessionBranchAfterTurn'
      );
      const branch = buttons.find((button) => button.includes(`aria-label="${branchLabel}"`));
      expect(branch).toBeDefined();
      expect(branch).toContain('data-mar-icon="branch"');
      expect(branch).not.toContain('data-mar-icon="undo"');
      const rollbackLabel = i18n.global.t(
        'generated.conversationTimeline.rollbackConversationBeforeThisMessage'
      );
      const rollback = buttons.find((button) => button.includes(`aria-label="${rollbackLabel}"`));
      if (kind === 'user_message') {
        expect(rollback).toBeDefined();
        expect(rollback).toContain('data-mar-icon="undo"');
        expect(rollback).not.toContain('data-mar-icon="branch"');
      } else {
        expect(rollback).toBeUndefined();
      }
    }
  );
  it('renders optional attachment and generated-image previews through the dialog boundary', async () => {
    const attachment = {
      id: 'attachment-1',
      file: { name: 'upload.png' },
      previewUrl: '/uploads/upload.png',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      receivedBytes: 1,
      status: 'COMPLETED'
    };
    const upload = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment,
      conversationOpen: false,
      conversation: undefined
    });
    const emptyUpload = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment: undefined,
      conversationOpen: false,
      conversation: undefined
    });
    const previews = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment,
      conversationOpen: true,
      conversation: { name: 'generated.png', url: '/runs/generated.png' }
    });
    const empty = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment: undefined,
      conversationOpen: true,
      conversation: undefined
    });

    for (const [name, icon] of [
      ['七类分组最新动态', 'image'],
      ['pasted-text.TXT', 'image'],
      ['diagram.svg', 'vector']
    ] as const) {
      const preview = await render(ImagePreviewDialogs, {
        attachmentOpen: false,
        attachment: undefined,
        conversationOpen: true,
        conversation: { name, url: '/runs/generated.png' }
      });
      expect(preview).toContain(`data-dialog-title="${name}"`);
      expect(preview).toContain(`#mar-file-${icon}`);
    }
    expect(emptyUpload).toContain('#mar-file-image');
    expect(empty).toContain('#mar-file-image');
    expect(previews.match(/data-dialog-title=/gu)).toHaveLength(1);
    expect(upload).toContain('data-dialog-title="upload.png"');
    expect(upload).toContain('data-source="/uploads/upload.png" data-name="upload.png"');
    expect(previews).toContain('data-dialog-title="generated.png"');
    expect(previews).toContain('data-source="/runs/generated.png" data-name="generated.png"');
    expect(emptyUpload).toContain(
      `data-dialog-title="${i18n.global.t('generated.imagePreviewDialogs.attachmentPreview')}"`
    );
    expect(empty).toContain(
      `data-dialog-title="${i18n.global.t('generated.imagePreviewDialogs.imagePreview')}"`
    );
    expect(empty).not.toContain('decoded-preview-image-stub');
  });
});
