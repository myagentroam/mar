import {
  composerSecretClient,
  type SecretTarget
} from '../../src/service/composer-secret-service.js';
import { createConversationDraftService } from '../../src/service/conversation-draft-service.js';
import { createTooltipApp as createApp } from './tooltip-app.js';
import {
  bilingualNotificationMessage,
  bilingualNotificationTitle
} from '../support/unicode-layout-fixtures.js';
import {
  conversationSubmissionContext,
  type createConversationWorkspaceService
} from '../../src/service/conversation-workspace-service.js';
import { computed, h, ref, resolveDirective, withDirectives } from 'vue';
import type { ConversationActivity } from '@myagentroam/protocol';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import SharedTooltipFixture from './shared-tooltip-fixture.vue';
import '../../src/styles.css';
import ConversationComposer from '../../src/view/composer/ConversationComposer.vue';
import ComposerToolbar from '../../src/view/composer/ComposerToolbar.vue';
import ConversationMessageComposer from '../../src/view/conversation/ConversationMessageComposer.vue';
import ThemeSettings from '../../src/view/settings/ThemeSettings.vue';
import WebPerformanceIndicator from '../../src/view/workbench/WebPerformanceIndicator.vue';
import ConversationScroll from '../../src/view/conversation/ConversationScroll.vue';
import LoadingFeedbackFixture from './loading-feedback-fixture.vue';
import UtilityInteractionFixture from './utility-interaction-fixture.vue';
import ListHierarchyFixture from './list-hierarchy-fixture.vue';
import SessionPerformanceInfo from '../../src/view/conversation/SessionPerformanceInfo.vue';
import { createWorkbenchContextCommandService } from '../../src/service/workbench-context-command-service.js';
import type { RunnerCommand, Session } from '../../src/model/workbench.js';
import NodeDetailsDialogs from '../../src/view/settings/NodeDetailsDialogs.vue';
import { createWebPerformanceDiagnostics } from '../../src/service/web-performance-diagnostic-service.js';
import WorkbenchActivityCenter from '../../src/view/workbench/WorkbenchActivityCenter.vue';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import MailTemplateManagement from '../../src/view/settings/MailTemplateManagement.vue';
import { createWorkbenchNotificationService } from '../../src/service/workbench-notification-service.js';
import {
  i18n,
  localePreferenceService,
  translate
} from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';

const mobile = new URLSearchParams(location.search).has('mobile');
const emptyContext = new URLSearchParams(location.search).has('empty-context');
const mobileNotificationsOpen = ref(false);
const mobileNotificationPanelTarget = ref<HTMLElement>();
localePreferenceService().setLocale(
  new URLSearchParams(location.search).get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US'
);
themePreferenceService().setTheme(
  new URL(location.href).searchParams.get('theme') === 'daylight' ? 'daylight' : 'dark'
);
let notificationRemoved = false;
const service = createWorkbenchNotificationService(ref('fixture'), {
  request: async <T>(path: string, init?: RequestInit) => {
    if (path === '/api/notifications/notice' && init?.method === 'DELETE') {
      notificationRemoved = true;
    }
    if (notificationRemoved) return { notifications: [] } as T;
    return {
      notifications: [
        {
          id: 'notice',
          kind: 'agent',
          title: new URLSearchParams(location.search).has('long-notification')
            ? bilingualNotificationTitle
            : 'Review ready',
          message: new URLSearchParams(location.search).has('long-notification')
            ? bilingualNotificationMessage
            : 'A complete notification message',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          expiresAt: Date.now() + 60000,
          read: false,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node',
            workspaceId: 'workspace',
            sessionId: 'session'
          }
        }
      ]
    } as T;
  }
});
const compactCount = ref(0);
const canCompact = ref(true);
const hintDialogOpen = ref(false);
const following = ref(true);
const performanceVisible = ref(true);
const diagnostics = createWebPerformanceDiagnostics();
const actionState = new URLSearchParams(location.search);
const interrupting = actionState.has('interrupt');
const cancelling = actionState.has('cancelling');
const submitting = actionState.has('submitting');
const conversationSnapshot = ref({
  conversation: {
    id: 'conversation',
    nodeId: 'node',
    sessionId: 'session',
    modelId: 'one',
    activity: {
      status: cancelling ? 'CANCELLING' : interrupting ? 'RUNNING' : 'IDLE',
      version: 1,
      updatedAt: 1
    } satisfies ConversationActivity,
    templateName: new URLSearchParams(location.search).get('template-name') ?? 'Template',
    projectId: null,
    directoryVersion: 1
  },
  run:
    interrupting || cancelling
      ? { id: 'run', status: cancelling ? 'CANCELLING' : 'RUNNING', startedAt: Date.now() }
      : null,
  models: actionState.has('no-hosted-models')
    ? []
    : [
        { id: 'one', name: 'Model One' },
        { id: 'two', name: 'Model Two' }
      ]
});
const conversationWorkspace = {
  effortOverride: ref(undefined),
  secretClient: (target: SecretTarget) =>
    composerSecretClient(async () => {
      throw new Error('Unexpected secret request');
    }, target),
  composerDraft: createConversationDraftService(),
  templateChanging: ref(false),
  snapshot: conversationSnapshot,
  selectedNodeId: ref('node'),
  selectedConversationId: ref('conversation'),
  messageSubmitting: ref(submitting),
  messageSubmissionContext: ref(
    submitting ? conversationSubmissionContext('node', 'conversation') : undefined
  ),
  turns: ref([]),
  watchReady: ref(true),
  selectedWatchId: () => 'alignment-watch',
  watchFailureCode: ref(undefined),
  updateConfiguration: async ({ modelId }: { modelId: string }) => {
    conversationSnapshot.value.conversation.modelId = modelId;
  }
} as unknown as ReturnType<typeof createConversationWorkspaceService>;
const modelOptions = new URLSearchParams(location.search).has('model-options');
const selectStates = new URLSearchParams(location.search).has('select-states');
const modelEffortSelection = ref('model:one');
const selectedModel = ref('one');
const selectedEffort = ref('medium');
const toolbar = {
  draftSessionOpen: selectStates,
  runner: 'mar-agent' as const,
  runnerOptions: selectStates
    ? [
        { value: 'mar-agent' as const, label: 'MAR Agent' },
        { value: 'codex' as const, label: 'Codex' }
      ]
    : [],
  runnerLoading: false,
  runnerLabel: 'MAR Agent',
  modelEffortSelection: undefined,
  modelEffortLabel: 'Model',
  selectedModel: '',
  selectedEffort: '',
  models: modelOptions
    ? [
        { id: 'one', label: 'Model One' },
        { id: 'two', label: 'Model Two' }
      ]
    : [],
  efforts: modelOptions ? ['medium', 'high'] : [],
  hideModelSelection: !modelOptions,
  access: 'auto',
  accessLabel: 'Auto',
  accessOptions: selectStates
    ? [
        { id: 'auto', label: 'Auto' },
        { id: 'ask', label: 'Ask' }
      ]
    : [],
  hideAccessSelection: !selectStates,
  configurationDisabled: new URLSearchParams(location.search).has('disabled-model'),
  accessDisabled: false,
  fastEnabled: false,
  contextUsage: emptyContext ? null : { percentage: 42 },
  contextUsageLabel: [
    translate('generated.workbenchPresentationStateService.contextWindow', {
      value0: emptyContext ? '0 / — tokens (0%)' : '42k / 100k tokens (42%)'
    }),
    translate('generated.workbenchPresentationStateService.gcCount', {
      value0: emptyContext ? 0 : 3,
      value1: emptyContext ? '0' : '12k'
    })
  ].join('\n'),
  mobileViewport: mobile,
  activeRun: undefined,
  canInterrupt: interrupting,
  interruptVisible: interrupting || cancelling,
  submitting,
  inputHasContent: !new URLSearchParams(location.search).has('empty-input'),
  hasSelectedCommand: false,
  loading: false,
  attachmentsPending: false,
  effortLabel: String
};
const widthFixtureSubmitting = ref(false);
const widthFixtureHasInput = ref(toolbar.inputHasContent);
const contextCommands = createWorkbenchContextCommandService({
  workspaceTarget: ref({ nodeId: 'node', workspaceId: 'workspace' }),
  selectedSession: computed(() => ({ id: 'session' }) as Session),
  compactCommand: computed(() => ({ id: 'compact' }) as RunnerCommand),
  canCompact: computed(() => canCompact.value),
  contextUsageLabel: ref(toolbar.contextUsageLabel),
  notice: () => {},
  request: async <T>() => ({}) as T,
  execute: async () => {
    compactCount.value++;
  },
  errorMessage: String,
  currentRevision: () => 0,
  beginSubmission: () => () => true
});
const sessionPerformanceFixture = {
  setup: () => () =>
    h('main', { style: 'display: flex; flex-direction: column; height: 100dvh' }, [
      h(
        ConversationScroll,
        {
          hasOlder: false,
          loadingInitial: false,
          initialLoadFailed: false,
          loadingOlder: false,
          hasTurns: true,
          following: following.value,
          onLatest: () => (following.value = true)
        },
        {
          default: () => [
            h('div', { style: 'height: 900px' }, 'Reviewing Git diff output'),
            h('div', { 'data-testid': 'last-row', style: 'text-align: right' }, '4 files')
          ],
          status: () =>
            h(SessionPerformanceInfo, {
              performance: performanceVisible.value
                ? { runId: 'run', latencyMs: 420, tokensPerSecond: 42 }
                : undefined
            })
        }
      ),
      h(
        'button',
        { 'data-testid': 'leave-latest', onClick: () => (following.value = false) },
        'Read older messages'
      ),
      h(
        'button',
        { 'data-testid': 'hide-performance', onClick: () => (performanceVisible.value = false) },
        'Hide performance'
      )
    ])
};
const emptyConversationFixture = {
  setup() {
    const hasTurns = ref(false);
    const mode = new URLSearchParams(location.search).get('empty-conversation');
    return () =>
      h('main', { style: 'display: flex; flex-direction: column; height: 100dvh' }, [
        h('header', [
          h('button', { onClick: () => (hasTurns.value = true) }, 'Show first message'),
          h('button', { onClick: () => (hasTurns.value = false) }, 'Show empty draft')
        ]),
        h(
          ConversationScroll,
          {
            emptyPrompt: mode === 'workspace' ? 'workspace' : 'conversation',
            hasOlder: false,
            loadingInitial: false,
            initialLoadFailed: false,
            loadingOlder: false,
            hasTurns: hasTurns.value,
            following: true
          },
          { default: () => (hasTurns.value ? h('p', 'First message') : null) }
        ),
        h(ConversationMessageComposer, {
          workspace: conversationWorkspace,
          connected: true,
          mobileViewport: mobile,
          readonly: false
        })
      ]);
  }
};
const app = createApp({
  setup: () => () =>
    h('main', { style: 'padding: 16px' }, [
      new URLSearchParams(location.search).has('menus') ? h(ThemeSettings) : null,
      new URLSearchParams(location.search).has('performance')
        ? h('section', { style: 'position: relative; width: 48px; height: 80px' }, [
            h(WebPerformanceIndicator, { diagnostics })
          ])
        : null,
      new URLSearchParams(location.search).has('hosted')
        ? h(ConversationMessageComposer, {
            workspace: conversationWorkspace,
            connected: true,
            mobileViewport: mobile,
            readonly: false
          })
        : null,
      h(WorkbenchActivityCenter, {
        service,
        uploads: [],
        statusLabel: String,
        mobileMode: mobile,
        mobileOpen: mobileNotificationsOpen.value,
        mobilePresented: mobileNotificationsOpen.value,
        mobilePanelTarget: mobileNotificationPanelTarget.value,
        'onUpdate:mobileOpen': (open: boolean) => {
          mobileNotificationsOpen.value = open;
        }
      }),
      mobile
        ? h('div', {
            ref: mobileNotificationPanelTarget,
            class: 'notification-fixture-drawer',
            hidden: !mobileNotificationsOpen.value,
            style:
              'position:fixed;z-index:40;top:60px;right:8px;bottom:8px;width:calc(100vw - 16px);max-width:390px;overflow-y:auto'
          })
        : null,
      h('section', { class: 'composer', style: 'margin-top: 32px' }, [
        h(ComposerToolbar, {
          ...toolbar,
          ...(modelOptions
            ? {
                modelEffortSelection: modelEffortSelection.value,
                selectedModel: selectedModel.value,
                selectedEffort: selectedEffort.value,
                onUpdateModelEffort: (value: string) => {
                  modelEffortSelection.value = value;
                  if (value.startsWith('model:')) selectedModel.value = value.slice(6);
                  else selectedEffort.value = value.slice(7);
                }
              }
            : {}),
          canCompactContext: canCompact.value,
          onCompact: () =>
            new URLSearchParams(location.search).has('context-confirm')
              ? contextCommands.compactCurrentContext()
              : compactCount.value++
        })
      ]),
      new URLSearchParams(location.search).has('composer-widths')
        ? h('div', [
            h(
              'button',
              {
                id: 'toggle-submitting',
                onClick: () => {
                  widthFixtureSubmitting.value = !widthFixtureSubmitting.value;
                }
              },
              'Toggle submitting'
            ),
            h(
              'button',
              {
                id: 'toggle-input-content',
                onClick: () => {
                  widthFixtureHasInput.value = !widthFixtureHasInput.value;
                }
              },
              'Toggle input content'
            ),
            ...[1100, 420].map((width, index) =>
              h(
                'section',
                {
                  'data-testid': `width-composer-${index}`,
                  style: `width: ${width}px; max-width: 100%; --mobile-composer-position: relative`
                },
                [
                  // Submission status belongs to the input shell, not the toolbar.
                  h(
                    ConversationComposer,
                    {
                      input: widthFixtureHasInput.value ? 'Review this change' : '',
                      placeholder: '',
                      working: false,
                      workingLabel: '',
                      readonly: false,
                      dropTarget: false,
                      mobileViewport: mobile,
                      commandStates: [],
                      skillTokens: [],
                      submitting: widthFixtureSubmitting.value
                    },
                    {
                      toolbar: () =>
                        h(ComposerToolbar, {
                          ...toolbar,
                          modelEffortLabel: 'GPT-6.1-Sol High',
                          activeRun: toolbar.interruptVisible
                            ? {
                                id: 'run',
                                status: 'RUNNING',
                                recoveryState: 'NONE',
                                clientMessageId: 'message'
                              }
                            : undefined,
                          canCompactContext: true,
                          inputHasContent: widthFixtureHasInput.value,
                          submitting: widthFixtureSubmitting.value
                        })
                    }
                  )
                ]
              )
            )
          ])
        : null,
      h('output', { 'data-testid': 'compact-count' }, compactCount.value),
      h('button', { onClick: () => (hintDialogOpen.value = true) }, 'Open hint dialog'),
      hintDialogOpen.value
        ? h(
            MarDialog,
            {
              modelValue: true,
              title: 'Hint dialog',
              'onUpdate:modelValue': (value: boolean) => (hintDialogOpen.value = value)
            },
            () =>
              withDirectives(h('button', {}, 'Dialog action'), [
                [resolveDirective('tooltip')!, 'Dialog action details']
              ])
          )
        : null,
      h(
        'button',
        {
          onClick: () => {
            canCompact.value = !canCompact.value;
          }
        },
        'Toggle availability'
      ),
      h(
        MarTable,
        {
          data: [{ name: 'A complete long table cell description that must remain readable' }],
          style: 'width: 180px'
        },
        () => h(MarTableColumn, { prop: 'name', showOverflowTooltip: true, label: 'Name' })
      ),
      h(MailTemplateManagement, {
        writable: true,
        request: async <T>(url: string) =>
          (url.endsWith('/preview')
            ? { subject: 'Preview', text: 'Preview message', html: '<p>Preview message</p>' }
            : ['One', 'Two'].map((name, index) => ({
                id: String(index),
                name,
                kind: 'NOTIFICATION',
                locale: 'en-US',
                subject: name,
                body: name,
                revision: 1,
                isDefault: true
              }))) as T
      })
    ])
});
const resourceDetailsFixture = {
  setup() {
    const open = ref(true);
    const waiting = ref(false);
    const refreshed = ref(0);
    const params = new URLSearchParams(location.search);
    const computerUse = params.has('computer-unavailable')
      ? {
          apiVersion: 2 as const,
          enabled: true,
          state: 'UNAVAILABLE' as const,
          reasonCode: 'COMPUTER_RUNTIME_MISSING',
          backend: 'CUA' as const,
          supportsScreenshot: false,
          supportsInput: false,
          supportsPrimaryDisplay: false,
          measuredAt: 1
        }
      : { apiVersion: 3 as const, enabled: true };
    return () =>
      h('main', [
        h('output', { 'data-testid': 'capability-refresh-count' }, String(refreshed.value)),
        h(NodeDetailsDialogs, {
          nodeOpen: open.value,
          workspaceOpen: false,
          usageOpen: false,
          node: {
            id: 'node',
            label: 'Fixture Node',
            platform: 'windows',
            architecture: 'x64',
            nodeAppVersion: '0.16.3',
            nodeVersion: '24.15.0',
            metadata: {
              desktopSession: 'AVAILABLE',
              runtimeCommands: [
                { id: 'git', command: 'git', available: true, version: '2.52.0' },
                { id: 'npx', command: 'npx', available: true, version: '11.12.1' },
                { id: 'python', command: 'python', available: false },
                { id: 'pip', command: 'pip', available: false }
              ]
            },
            connected: !params.has('node-offline'),
            manageable: true,
            capabilities: {
              computerUse,
              codex: { available: true },
              claudeCode: { available: true },
              openCode: { available: true }
            }
          },
          nodeRefreshable: true,
          usageDisabledReason: () => '',
          request: async <T>(path: string) => {
            if (!path.includes('/computer-use/')) return { secrets: [] } as T;
            const enabled = path.endsWith('/enable');
            return { capability: { apiVersion: 3, enabled } } as T;
          },
          upgrade: {
            label: 'Upgrade',
            canUpgrade: !waiting.value,
            waitingForRuns: waiting.value,
            canCancelUpgrade: true
          },
          onUpgrade: () => {
            waiting.value = true;
          },
          onCancelUpgrade: () => {
            waiting.value = false;
          },
          onRefreshNode: () => {
            refreshed.value++;
          },
          'onUpdate:nodeOpen': (value: boolean) => {
            open.value = value;
          }
        })
      ]);
  }
};
(new URLSearchParams(location.search).has('empty-conversation')
  ? createApp(emptyConversationFixture)
  : new URLSearchParams(location.search).has('list-hierarchy')
    ? createApp(ListHierarchyFixture)
    : new URLSearchParams(location.search).has('utility-interaction')
      ? createApp(UtilityInteractionFixture)
      : new URLSearchParams(location.search).has('resource-details')
        ? createApp(resourceDetailsFixture)
        : new URLSearchParams(location.search).has('shared-tooltip')
          ? createApp(SharedTooltipFixture)
          : new URLSearchParams(location.search).has('loading-feedback')
            ? createApp(LoadingFeedbackFixture)
            : new URLSearchParams(location.search).has('session-performance')
              ? createApp(sessionPerformanceFixture)
              : app
)
  .use(i18n)
  .mount('#app');

// Match App.vue: mount the Tooltip host before connecting the document shortcut dispatcher.
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
