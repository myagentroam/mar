import { createTooltipApp as createApp } from './tooltip-app.js';
import { computed, h, ref } from 'vue';
import { MarDatePicker } from '@myagentroam/mar-ui/date-picker';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import '../../src/styles.css';
import MarIcon from '../../../mar-ui/icons/MarIcon.vue';
import { iconShapes, type MarIconName } from '@myagentroam/mar-ui/icon-shapes';
import { marIcon } from '@myagentroam/mar-ui/icons';
import WorkspaceTree from '../../src/view/workspace/WorkspaceTree.vue';
import WorkspaceSessionList from '../../src/view/workspace/WorkspaceSessionList.vue';
import WorkspaceGitChanges from '../../src/view/workspace/WorkspaceGitChanges.vue';
import WorkspaceGitHistory from '../../src/view/workspace/WorkspaceGitHistory.vue';
import { changeKey, createWorkspaceGitService } from '../../src/service/workspace-git-service.js';
import { gitChangesViewPreferenceService } from '../../src/service/git-changes-view-preference-service.js';
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';
import MailTemplateManagement from '../../src/view/settings/MailTemplateManagement.vue';
import UsageStatisticsSettings from '../../src/view/settings/UsageStatisticsSettings.vue';
import TerminalDock from '../../src/view/terminal/TerminalDock.vue';
import WorkbenchAside from '../../src/view/workbench/WorkbenchAside.vue';
import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';
import { createConversationScrollService } from '../../src/service/conversation-scroll-service.js';
import ConversationWorkProcess from '../../src/view/conversation/ConversationWorkProcess.vue';
import QuickOpenDialog from '../../src/view/workspace/QuickOpenDialog.vue';
import WorkbenchNavigation from '../../src/view/workbench/WorkbenchNavigation.vue';
import MiniAppLauncher from '../../src/view/mini-apps/MiniAppLauncher.vue';
import {
  MINI_APP_CATALOG,
  createMiniAppCatalogService
} from '../../src/service/mini-apps/mini-app-catalog-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import ComposerToolbar from '../../src/view/composer/ComposerToolbar.vue';
import ComposerAttachments from '../../src/view/composer/ComposerAttachments.vue';
import { createWorkbenchNotificationService } from '../../src/service/workbench-notification-service.js';
import { createWebPerformanceDiagnostics } from '../../src/service/web-performance-diagnostic-service.js';
import type { OpenWorkbenchNodeStream } from '../../src/service/workbench-node-connection-service.js';
import { encodeTerminalMessage } from '@myagentroam/protocol';
import { NodeStream } from '@myagentroam/protocol/node-stream';
import { writeTerminalRecord } from '@myagentroam/protocol/terminal-stream';
import type {
  PersonalUsageOverview,
  PersonalUsageRecords,
  RecentRun,
  ServerNotification,
  UsageTotals
} from '@myagentroam/protocol';
import type { Session } from '../../src/model/workbench.js';
import AgentMarkdown from '../../src/view/conversation/AgentMarkdown.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import type { NodeSummary, Workspace } from '../../src/model/workbench.js';
import { automationClient } from '../../src/service/automation-client.js';
import AutomationWebhookSettings from '../../src/view/automation/AutomationWebhookSettings.vue';

localePreferenceService().setLocale(
  new URL(location.href).searchParams.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US'
);
themePreferenceService().setTheme(
  new URL(location.href).searchParams.get('theme') === 'light' ? 'daylight' : 'dark'
);
const remoteDesktopIcons = new URL(location.href).searchParams.has('remote-desktop-icons');
const remoteDesktopUnavailable = new URL(location.href).searchParams.has('desktop-unavailable');
const node: NodeSummary = {
  id: 'host',
  displayName: 'Engineering',
  registeredAddress: 'localhost',
  platform: 'linux',
  architecture: 'x64',
  nodeAppVersion: 'test',
  nodeVersion: 'test',
  connected: !new URL(location.href).searchParams.has('offline'),
  disabled: false,
  manageable: true,
  usable: remoteDesktopIcons,
  workspaceCreatable: true,
  capabilities: remoteDesktopIcons
    ? {
        remoteDesktop: remoteDesktopUnavailable
          ? {
              apiVersion: 1,
              available: false,
              nodeGeneration: 'icon-fixture',
              reasonCode: 'SCREEN_CAPTURE_UNAVAILABLE'
            }
          : {
              apiVersion: 1,
              available: true,
              nodeGeneration: 'icon-fixture',
              backend: 'TIGERVNC_X0',
              supportsView: true,
              supportsControl: true,
              supportsMultiDisplay: false,
              supportsUnicodePaste: false,
              transports: ['RELAY']
            }
      }
    : {}
};
const workspaces: Workspace[] = [
  {
    id: 'project',
    displayName: 'MyAgentRoam',
    path: '/projects/mar',
    kind: 'GIT_WORKSPACE',
    manageable: true
  },
  {
    id: 'other',
    displayName: 'Service',
    path: '/projects/service',
    kind: 'DIRECTORY',
    groupName: 'Company',
    manageable: true
  }
];
const style = document.createElement('style');
style.textContent =
  'body{margin:0;background:var(--mar-bg-app);color:var(--mar-text-primary)}main{padding:24px}.icon-review-columns{display:grid;grid-template-columns:300px 330px minmax(200px,1fr);gap:24px}.icon-review-columns>section{min-width:0;padding:18px;background:var(--mar-bg-panel)}.icon-review-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:12px;margin-top:24px}.icon-review-cell{display:flex;gap:8px;align-items:center;flex-direction:column;padding:12px;font-size:12px;background:var(--mar-bg-panel)}@media(max-width:767px){main{padding:12px}.icon-review-columns{grid-template-columns:1fr}}';
document.head.append(style);
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
const app = createApp({
  setup() {
    const captureRenderAnchor = createConversationScrollService().captureRenderAnchor;
    if (new URL(location.href).searchParams.has('visibility-controls')) {
      const client = automationClient(async <T>(path: string) => {
        if (path.includes('/reveal?')) return { secret: 'fixture-secret' } as T;
        if (path.includes('/secrets?')) {
          return {
            secrets: [{ id: 'fixture', name: 'Fixture', createdAt: 1796947200000 }]
          } as T;
        }
        throw new Error(`Unexpected automation request: ${path}`);
      });
      const taskKey = { id: 'task', nodeId: 'host', workspaceId: 'project' };
      return () =>
        h('main', { 'data-testid': 'visibility-controls', style: { maxWidth: '640px' } }, [
          h(MarInput, {
            type: 'password',
            modelValue: 'fixture-password',
            showPassword: true,
            placeholder: 'Example password'
          }),
          h(AutomationWebhookSettings, {
            taskKey,
            client,
            supported: true,
            manageable: true,
            enabled: true,
            saving: false
          })
        ]);
    }
    if (new URL(location.href).searchParams.has('git-history-icons')) {
      const service = createWorkspaceGitService({
        http: createScopedHttpService({
          csrfToken: () => 'fixture-csrf',
          renewCsrfToken: async () => 'fixture-csrf'
        }),
        target: () => ({ nodeId: 'host', workspaceId: 'project' }),
        gitEnabled: () => true,
        historyEnabled: () => true,
        onFailure: () => {},
        onWorkspace: () => {},
        onBranch: () => {}
      });
      void service.openHistory();
      return () => h('main', { style: 'max-width:360px' }, [h(WorkspaceGitHistory, { service })]);
    }
    if (new URL(location.href).searchParams.has('git-change-icons')) {
      // Compare file rows directly, independent of the user's expandable tree preference.
      gitChangesViewPreferenceService().setMode('flat');
      const manyChanges = new URL(location.href).searchParams.has('many-changes');
      const entry = {
        repositoryPath: '',
        repositoryName: 'MyAgentRoam',
        source: 'ROOT' as const,
        path: 'src/workspace.ts',
        state: 'UNSTAGED' as const,
        change: 'MODIFIED',
        diffAvailable: true
      };
      const restoringPath = ref<string>();
      const changesRefreshing = ref(false);
      let finishChangesRefresh: (() => void) | undefined;
      const watchRetryFixture = new URL(location.href).searchParams.has('watch-retry');
      const watchStatus = ref<'failed' | 'loading' | 'ready'>(
        watchRetryFixture ? 'failed' : 'ready'
      );
      const changesView = () =>
        h(WorkspaceGitChanges, {
          service: service as never,
          target: undefined,
          watchStatus: watchStatus.value,
          onRetryWatch: () => (watchStatus.value = 'loading')
        });
      const service = {
        changes: computed(() =>
          watchStatus.value === 'ready' ? { branch: 'develop' } : undefined
        ),
        repositories: ref([
          {
            repositoryPath: '',
            repositoryName: 'MyAgentRoam',
            source: 'ROOT',
            current: true,
            branch: 'develop',
            locked: false,
            prunable: false,
            changes: manyChanges
              ? Array.from({ length: 300 }, (_, index) => ({
                  ...entry,
                  path: `src/file-${index}.ts`
                }))
              : [
                  entry,
                  { ...entry, path: 'src/other.ts' },
                  { ...entry, path: 'src/other.ts', state: 'STAGED' as const },
                  { ...entry, path: 'src/new.ts', change: 'ADDED', state: 'UNTRACKED' as const },
                  { ...entry, path: 'src/deleted.ts', change: 'DELETED', state: 'STAGED' as const }
                ]
          },
          ...(manyChanges
            ? ['child', 'empty'].map((name) => ({
                repositoryPath: name,
                repositoryName: name,
                source: 'SUBMODULE',
                current: false,
                branch: 'main',
                locked: false,
                prunable: false,
                changes: Array.from({ length: name === 'child' ? 150 : 0 }, (_, index) => ({
                  ...entry,
                  source: 'SUBMODULE' as const,
                  repositoryPath: name,
                  repositoryName: name,
                  path: `src/file-${index}.ts`
                }))
              }))
            : [])
        ]),
        worktrees: ref([]),
        worktreesTruncated: ref(false),
        discoveryErrors: ref([]),
        changesRefreshing,
        headRestoreSupported: ref(true),
        untrackedBatchDeleteSupported: ref(true),
        changesFetchFailed: ref(false),
        changesError: ref(false),
        changesFailureCause: ref(undefined),
        restoringPath,
        syncingRepositories: ref(new Set<string>()),
        loadChanges: () => {
          const refresh = Promise.withResolvers<void>();
          finishChangesRefresh = refresh.resolve;
          changesRefreshing.value = true;
          return refresh.promise;
        },
        retryChanges: async () => undefined,
        restoreChange: async () => undefined
      };
      return () =>
        h('main', {}, [
          manyChanges
            ? h('div', { style: 'height:400px;display:flex;flex-direction:column' }, [
                changesView()
              ])
            : changesView(),
          h(
            MarButton,
            { onClick: () => (restoringPath.value = changeKey(entry)) },
            () => 'Show restore loading'
          ),
          watchRetryFixture
            ? h(
                MarButton,
                { onClick: () => (watchStatus.value = 'ready') },
                () => 'Finish Watch retry'
              )
            : undefined,
          manyChanges
            ? h(
                MarButton,
                {
                  onClick: () => {
                    changesRefreshing.value = false;
                    service.repositories.value = [...service.repositories.value];
                    finishChangesRefresh?.();
                    finishChangesRefresh = undefined;
                  }
                },
                () => 'Finish Changes refresh'
              )
            : undefined
        ]);
    }
    if (new URL(location.href).searchParams.has('attachment-icons')) {
      const withPreview = new URL(location.href).searchParams.has('attachment-preview');
      const file = withPreview
        ? new File(
            ['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'],
            'sample.svg',
            {
              type: 'image/svg+xml'
            }
          )
        : new File(['notes'], 'notes.txt', { type: 'text/plain' });
      const attachments = ref([
        {
          id: 'attachment',
          file,
          previewUrl: withPreview ? URL.createObjectURL(file) : null,
          nodeId: 'host',
          workspaceId: 'project',
          receivedBytes: file.size,
          status: 'COMPLETED' as const
        }
      ]);
      return () =>
        h(ComposerAttachments, {
          attachments: attachments.value,
          onRemoveAttachment: (id: string) => {
            attachments.value = attachments.value.filter((attachment) => attachment.id !== id);
          }
        });
    }
    if (new URL(location.href).searchParams.has('information-icons')) {
      const queried = ref(false);
      return () =>
        h('main', {}, [
          h('section', { 'data-testid': 'information-actions' }, [
            h(
              MarButton,
              {
                icon: marIcon('info'),
                loading: queried.value,
                onClick: () => (queried.value = true)
              },
              () => 'Query usage'
            ),
            h(MarButton, { icon: marIcon('refresh') }, () => 'Refresh credential'),
            h(MarButton, { icon: marIcon('key') }, () => 'Sign in again'),
            h(MarButton, { icon: marIcon('help') }, () => 'Help')
          ]),
          h(
            'section',
            { class: 'icon-review-grid', 'data-testid': 'information-samples' },
            [13, 16, 20, 24].flatMap((size) =>
              (['info', 'help'] as const).map((name) =>
                h('div', { class: 'icon-review-cell' }, [
                  h(MarIcon, { name, size }),
                  h('span', {}, `${name} ${size}px`)
                ])
              )
            )
          )
        ]);
    }
    if (new URL(location.href).searchParams.has('process-icons')) {
      return () =>
        h(
          'main',
          {},
          [false, true].map((active) =>
            h(
              ConversationWorkProcess,
              {
                block: {
                  id: `process-${active}`,
                  groupId: `process-${active}`,
                  entries: [],
                  partial: false,
                  sealed: !active,
                  active,
                  status: active ? 'executing' : 'completed',
                  startedAt: 1792771200000,
                  durationMs: active ? undefined : 360000
                },
                synchronized: true,
                now: 1792771634000
              },
              () => h('p', {}, 'Process details')
            )
          )
        );
    }
    if (new URL(location.href).searchParams.has('composer-icons')) {
      const sends = ref(0);
      const stops = ref(0);
      const pending = ref(false);
      const draftSessionOpen = new URL(location.href).searchParams.has('draft-session');
      const modelLabel = draftSessionOpen ? 'GPT-6-Luna Xhigh' : 'Test model';
      return () =>
        h('main', {}, [
          h(ConversationTimeline, {
            captureRenderAnchor,
            turns: [
              {
                id: 'turn',
                sessionId: 'session',
                runId: 'run',
                status: 'SUCCEEDED',
                items: [
                  {
                    id: 'reply',
                    kind: 'assistant_message',
                    status: 'COMPLETED',
                    createdAt: 1792771200000,
                    payload: { text: 'Mobile icon scale review.' }
                  }
                ]
              }
            ],
            workspaceRoot: undefined,
            loading: false,
            initializing: false,
            initialRenderVersion: 0,
            imageAttachments: () => [],
            userInputQuestions: () => [],
            userInputAnswer: () => '',
            userInputSubmitted: () => false,
            planContinuation: undefined,
            nodeReady: true,
            synchronized: true,
            rewindEnabled: false,
            rollbackEnabled: false
          }),
          h(
            'form',
            {
              onSubmit: (event: Event) => {
                event.preventDefault();
                sends.value++;
                pending.value = true;
              }
            },
            [
              h(ComposerToolbar, {
                draftSessionOpen,
                runner: 'mar-agent',
                runnerOptions: [{ value: 'mar-agent', label: 'MAR Agent' }],
                runnerLoading: false,
                runnerLabel: 'MAR Agent',
                modelEffortSelection: 'model:test',
                modelEffortLabel: modelLabel,
                selectedModel: 'test',
                selectedEffort: 'high',
                models: [{ id: 'test', label: modelLabel, supportedEfforts: ['high'] }],
                efforts: ['high'],
                access: 'auto',
                accessLabel: 'Auto',
                accessOptions: [{ id: 'auto', label: 'Auto' }],
                configurationDisabled: false,
                accessDisabled: false,
                fastEnabled: false,
                contextUsage: draftSessionOpen ? null : { percentage: 18.4 },
                contextUsageLabel: 'Context usage',
                canCompactContext: true,
                mobileViewport: innerWidth < 768,
                activeRun: undefined,
                canInterrupt: !new URL(location.href).searchParams.has('empty-draft'),
                interruptVisible: true,
                inputHasContent: !new URL(location.href).searchParams.has('empty-draft'),
                hasSelectedCommand: false,
                loading: false,
                submitting: pending.value,
                attachmentsPending: false,
                effortLabel: (effort: string) => effort,
                onSend: () => {
                  sends.value++;
                  pending.value = true;
                },
                onStop: () => stops.value++
              })
            ]
          ),
          h(MarButton, { icon: marIcon('edit') }, () => 'Edit'),
          h('span', { 'data-testid': 'status-icon', style: { fontSize: '11px' } }, [
            h(MarIcon, { name: 'clock' })
          ]),
          h('button', { type: 'button', 'aria-label': 'Explicit icon size' }, [
            h(MarIcon, { name: 'help', size: 24 })
          ]),
          h('output', { 'data-testid': 'sends' }, String(sends.value)),
          h('output', { 'data-testid': 'stops' }, String(stops.value))
        ]);
    }
    if (new URL(location.href).searchParams.has('navigation')) {
      const mobile = new URL(location.href).searchParams.has('mobile');
      const resources = new URL(location.href).searchParams.has('resources');
      const fullNavigation = new URL(location.href).searchParams.get('navigation') === 'full';
      const mobileUtilityPanel = ref<'recent-sessions' | 'notifications'>();
      const count = Number(new URL(location.href).searchParams.get('count') ?? 6);
      let unread = new URL(location.href).searchParams.has('unread');
      const unreadCount = Number(new URL(location.href).searchParams.get('unreadCount') ?? 1);
      const now = Date.now();
      const service = createWorkbenchNotificationService(ref('fixture'), {
        request: async <T>(path: string) => {
          if (path === '/api/notifications/read-all') unread = false;
          return {
            notifications: unread
              ? Array.from(
                  { length: unreadCount },
                  (_, index) =>
                    ({
                      id: `navigation-unread-${index}`,
                      kind: 'run',
                      title: 'Completed session',
                      message: 'Run completed. Open the related session.',
                      createdAt: now,
                      updatedAt: now,
                      expiresAt: now + 60_000,
                      read: false,
                      target: {
                        targetType: 'WORKSPACE_SESSION',
                        nodeId: 'host',
                        workspaceId: 'project',
                        sessionId: 'unread-session',
                        sessionGroup: 'CHILD'
                      }
                    }) satisfies ServerNotification
                )
              : [],
            recentRuns: Array.from({ length: count }, (_, i): RecentRun => ({
              nodeId: 'host',
              runId: `run-${i}`,
              workspaceId: 'project',
              sessionId: `session-${i}`,
              sessionTitle: `Session ${i}`,
              runner: 'mar-agent',
              status: 'RUNNING',
              createdAt: now,
              startedAt: now,
              completedAt: null,
              sortAt: now,
              updatedAt: now,
              version: 1
            }))
          } as T;
        }
      });
      void service.load();
      const diagnostics = createWebPerformanceDiagnostics();
      return () =>
        h('div', [
          h(
            WorkbenchNavigation,
            {
              webVersion: 'test',
              view: resources ? 'nodes' : 'conversations',
              navigationItems: [
                { id: 'nodes', label: 'Work' },
                ...(fullNavigation ? [{ id: 'automations' as const, label: 'Automations' }] : []),
                { id: 'conversations', label: 'Conversations' },
                { id: 'management', label: 'Management' },
                { id: 'settings', label: 'Settings' }
              ],
              settingsSection: 'account',
              settingsItems: [],
              managementSection: 'overview',
              managementItems: [],
              sidebarCollapsed: !resources,
              mobileSidebarOpen: true,
              sidebarContentVisible: resources,
              nodes: [],
              expandedNodeIds: [],
              workspaceTarget: undefined,
              draggingWorkspace: undefined,
              loading: false,
              nodeLabel: () => '',
              workspaceLabel: () => '',
              workspaces: () => [],
              mobileViewport: mobile,
              mobileUtilityPanel: mobileUtilityPanel.value,
              onSelectMobileUtilityPanel: (panel: typeof mobileUtilityPanel.value) => {
                mobileUtilityPanel.value = panel;
              },
              notificationService: service,
              performanceDiagnostics: diagnostics,
              uploads: [],
              uploadStatusLabel: () => ''
            },
            fullNavigation
              ? {
                  'mini-apps': () => h(MiniAppLauncher, { mobile })
                }
              : undefined
          ),
          ...(new URL(location.href).searchParams.has('terminal-boundary')
            ? [
                h(TerminalDock, {
                  errorMessage: String,
                  nodeId: undefined,
                  workspaceId: undefined,
                  csrfToken: 'fixture',
                  renewCsrfToken: async () => 'fixture',
                  enabled: false,
                  capability: undefined,
                  nodeOsRelease: undefined,
                  visible: true,
                  mobileMode: mobile,
                  active: true
                })
              ]
            : [])
        ]);
    }
    if (new URL(location.href).searchParams.has('disclosure')) {
      return () =>
        h(ConversationTimeline, {
          captureRenderAnchor,
          turns: [
            {
              id: 'turn',
              sessionId: 'session',
              runId: 'run',
              status: 'SUCCEEDED',
              items: [1, 2].map((id) => ({
                id: String(id),
                kind: 'command_execution',
                status: 'COMPLETED',
                payload: { command: `echo ${id}`, output: `Result ${id}` }
              }))
            }
          ],
          workspaceRoot: undefined,
          loading: false,
          initializing: false,
          initialRenderVersion: 0,
          imageAttachments: () => [],
          userInputQuestions: () => [],
          userInputAnswer: () => '',
          userInputSubmitted: () => false,
          planContinuation: undefined,
          nodeReady: true,
          synchronized: true,
          rewindEnabled: false,
          rollbackEnabled: false
        });
    }
    if (new URL(location.href).searchParams.has('quick-open')) {
      return () =>
        h(QuickOpenDialog, {
          open: true,
          nodeId: 'host',
          workspaceId: 'project',
          filesReady: true,
          nodes: [node],
          sessions: [],
          workspaceTabs: [],
          sessionTitle: (session: Session) => session.id
        });
    }
    if (new URL(location.href).searchParams.has('terminal')) {
      const multipleProfiles = new URL(location.href).searchParams.has('multipleProfiles');
      const compareTabs = new URL(location.href).searchParams.has('compare-tabs');
      const asideTools = new URL(location.href).searchParams.has('aside-tools')
        ? ([
            { id: 'node-browser', label: 'Browser' },
            { id: 'terminal', label: 'Terminal' }
          ] as const)
        : [];
      return () =>
        h('div', [
          ...(compareTabs
            ? [
                h(WorkbenchAside, {
                  workspace: { nodeId: 'host', workspaceId: 'project' },
                  state: {
                    tools: asideTools.map(({ id }) => id),
                    sessions: ['session'],
                    active: { kind: 'session', sessionId: 'session' }
                  },
                  tools: asideTools,
                  sessions: [{ sessionId: 'session', title: 'Session', active: false }],
                  browserLabel: 'Browser',
                  tabLabel: 'Workspace tabs',
                  closeLabel: (title: string) => `Close ${title}`,
                  resizeLabel: 'Resize',
                  width: 360,
                  minWidth: 200,
                  maxWidth: 600,
                  mode: 'compact'
                })
              ]
            : []),
          h(TerminalDock, {
            errorMessage: String,
            nodeId: 'host',
            workspaceId: 'project',
            csrfToken: 'fixture',
            renewCsrfToken: async () => 'fixture',
            enabled: true,
            capability: {
              available: true,
              reasonCode: null,
              supportsReplay: false,
              supportsConPty: false,
              supportsTakeover: false,
              profiles: [
                { id: 'shell', label: 'Shell', isDefault: true },
                ...(multipleProfiles
                  ? [{ id: 'other-shell', label: 'Other shell', isDefault: false }]
                  : [])
              ]
            },
            openStream: (async (_nodeId, request) => {
              if (request.kind !== 'terminal') throw new Error('Expected a terminal stream');
              const stream = new NodeStream(
                1,
                async () => {},
                () => {}
              );
              stream.receive({
                type: 'DATA',
                streamId: stream.id,
                bytes: writeTerminalRecord(
                  encodeTerminalMessage({
                    type: 'attach',
                    terminalId: request.terminalId,
                    afterSequence: 0
                  })
                )
              });
              return stream;
            }) satisfies OpenWorkbenchNodeStream,
            nodeOsRelease: undefined,
            visible: true,
            mobileMode: compareTabs ? window.innerWidth <= 767 : true,
            active: true
          })
        ]);
    }
    if (new URL(location.href).searchParams.has('usage')) {
      const usageDetails = new URL(location.href).searchParams.has('touch-details');
      const totals: UsageTotals = {
        inputTokens: usageDetails ? '1234567' : '1',
        outputTokens: usageDetails ? '23456' : '1',
        totalTokens: usageDetails ? '1258023' : '2',
        requests: '1',
        cacheReadTokens: usageDetails ? '345678' : null,
        cacheWriteTokens: usageDetails ? '2345' : null,
        completeRequests: '1',
        partialRequests: '0',
        unknownRequests: '0'
      };
      const now = Date.now();
      const overview: PersonalUsageOverview = {
        asOf: now,
        availableFrom: now - 86400000,
        firstRecordedAt: now - 3600000,
        lastReceivedAt: now,
        last24Hours: totals,
        last7Days: totals,
        selected: totals,
        buckets: [{ from: now - 3600000, to: now, ...totals }],
        runners: [],
        models: [],
        coverage: 'observed-only'
      };
      const records: PersonalUsageRecords = {
        total: '2',
        page: 1,
        nextCursor: null,
        records: ['Z - Latest model', 'A - Earlier model'].map((actualModel, index) => {
          const endedAt = now - (index + 1) * 60_000;
          return {
            schemaVersion: 1,
            ledgerId: `ledger-${index}`,
            recordId: `record-${index}`,
            requestId: `request-${index}`,
            revision: 1,
            scopeId: '00000000-0000-4000-8000-000000000001',
            runner: 'mar-agent',
            sessionId: 'session-1',
            runId: 'run-1',
            actualModel,
            purpose: 'conversation',
            agentRole: 'root',
            startedAt: endedAt - 1000,
            endedAt,
            state: 'succeeded',
            mode: 'conversation',
            coverage: 'request',
            totalTokens: '2'
          };
        })
      };
      return () =>
        h(UsageStatisticsSettings, {
          request: async <T>(path: string) =>
            (path.includes('/overview?') ? overview : records) as T
        });
    }
    const query = ref('');
    const creates = ref(0);
    const searches = ref('');
    const quantity = ref(1);
    return () =>
      h('main', {}, [
        h('h1', {}, 'MAR shared icons — real component fixture'),
        h('div', { class: 'icon-review-columns' }, [
          h('section', { 'data-testid': 'resource-tree' }, [
            h('h2', {}, [h(MarIcon, { name: 'workspace', size: 20 }), ' Workspace']),
            h(WorkspaceTree, {
              nodes: [node],
              visible: true,
              expandedNodeIds: ['host'],
              workspaceTarget: { nodeId: 'host', workspaceId: 'project' },
              draggingWorkspace: undefined,
              mobileViewport: innerWidth < 768,
              loading: false,
              nodeLabel: (n: NodeSummary) => n.displayName ?? n.id,
              workspaceLabel: (w: Workspace) => w.displayName ?? w.path,
              workspaces: () => workspaces
            })
          ]),
          h('section', { 'data-testid': 'sessions' }, [
            h(WorkspaceSessionList, {
              sessions: new URL(location.href).searchParams.has('session-icons')
                ? [{ id: 'session', workspaceId: 'project', runner: 'MAR_AGENT' }]
                : [],
              selectedSessionId: undefined,
              mobileViewport: innerWidth < 768,
              active: true,
              canLoadMore: false,
              loadingMore: false,
              watchStatus: 'ready',
              nodeReady: node.connected,
              loading: false,
              workspaceKind: 'GIT_WORKSPACE',
              workspaceKindLabel: 'Git',
              workspaceBranch: new URL(location.href).searchParams.has('more-icons')
                ? 'feature/keep-workspace-tools-visible-on-narrow-screens'
                : 'develop',
              title: () => 'Fixture session',
              runnerIcon: () => '',
              activity: () => '',
              activityLabel: () => '',
              activityDateTime: () => undefined,
              activityTitle: () => undefined,
              relativeActivity: () => '',
              nodeId: 'host',
              workspaceId: 'project',
              skillSupported: new URL(location.href).searchParams.has('more-icons'),
              mcpSupported: false,
              cleanupSessionsSupported: false,
              searchSupported: true,
              searchQuery: query.value,
              searching: new URL(location.href).searchParams.has('busy'),
              searchReady: query.value !== '' || new URL(location.href).searchParams.has('busy'),
              refreshing: false,
              workspaceManageable: true,
              request: async <T>() => ({}) as T,
              unreadKind: () => undefined,
              onCreate: () => creates.value++,
              onSearch: (value: string) => {
                query.value = value;
                searches.value = value;
              },
              onRefresh: () => {
                searches.value = 'refreshed';
              }
            }),
            h('output', { 'data-testid': 'created' }, String(creates.value)),
            h('output', { 'data-testid': 'searched' }, searches.value)
          ]),
          h('section', { 'data-testid': 'management' }, [
            h('h2', {}, 'Management'),
            h(MarDatePicker, {
              modelValue: new Date(2026, 9, 23),
              placeholder: 'Review date',
              prefixIcon: marIcon('calendar'),
              clearIcon: marIcon('clear-input')
            }),
            h(MarInputNumber, {
              'data-testid': 'quantity',
              modelValue: quantity.value,
              min: 1,
              max: 5,
              'onUpdate:modelValue': (value: number | null | undefined) => {
                quantity.value = value ?? 1;
              }
            }),
            h(MailTemplateManagement, {
              writable: true,
              request: async <T>(url: string) => {
                if (new URL(location.href).searchParams.has('failure')) {
                  throw new Error('Template request failed');
                }
                return (
                  url.endsWith('/preview')
                    ? {
                        subject: 'Preview',
                        text: 'Preview message',
                        html: '<p>Preview message</p>'
                      }
                    : [
                        {
                          id: 'one',
                          name: 'Notification',
                          kind: 'NOTIFICATION',
                          locale: 'en-US',
                          subject: 'Notification',
                          body: 'Example',
                          revision: 1,
                          isDefault: true
                        }
                      ]
                ) as T;
              }
            }),
            h(AgentMarkdown, { content: '```ts\nconst shared = true;\n```' })
          ])
        ]),
        h(
          'div',
          { class: 'icon-review-grid' },
          (Object.keys(iconShapes) as MarIconName[]).map((name) =>
            h('div', { class: 'icon-review-cell' }, [
              h(MarIcon, { name, size: 20 }),
              h('span', {}, name)
            ])
          )
        )
      ]);
  }
});
app.provide(
  MINI_APP_CATALOG,
  createMiniAppCatalogService({ request: async <T>() => ({ items: [] }) as T })
);
app.use(i18n).mount('#app');
