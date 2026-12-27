import { afterEach, describe, expect, it, vi } from 'vitest';
import { conversationRewindTarget } from '../../src/util/conversation-history.js';
import { computed, ref } from 'vue';
import {
  createWorkbenchPresentationStateService,
  createWorkspaceSessionPresentationStateService,
  sessionHasActiveGoal
} from '../../src/service/workbench-presentation-state-service';
import { createComposerConfigurationService } from '../../src/service/composer-configuration-service';
import { createRunService } from '../../src/service/run-service';
import { createWorkbenchWorkspaceContext } from '../../src/service/workspace-context-service.js';
import type { SessionContextUsage } from '../../src/service/conversation-state-service';
import { localePreferenceService } from '../../src/service/locale-preference-service';
import type {
  ConversationTurn,
  RunnerCommand,
  RunnerProfile,
  Session,
  WorkspaceQueue
} from '../../src/model/workbench';

vi.mock('../../src/service/workbench-clock-service', () => ({
  createSessionActivityClock: () => ref(0),
  createWorkbenchClockService: () => ({
    working: ref(false),
    workingNow: ref(0),
    workingStartedAt: ref(0),
    sessionActivityNow: ref(0)
  })
}));

function controlsFixture(sessionResolved = true) {
  const session = ref<Session>({
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'mar-agent',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['turn.start'] },
    runtime: { capabilities: ['session.rollback'] }
  });
  const selectedSessionId = ref<string | undefined>(session.value.id);
  const selectedSession = computed(() => (sessionResolved ? session.value : undefined));
  const runService = createRunService(selectedSessionId);
  const compact: RunnerCommand = {
    id: 'compact',
    runner: 'mar-agent',
    label: 'Compact',
    description: '',
    inputHint: '',
    source: 'MAR_RUNTIME',
    interaction: 'IMMEDIATE_ACTION',
    available: true,
    reasonCode: null
  };
  const profiles = ref<readonly RunnerProfile[]>([
    {
      runner: 'mar-agent',
      models: [
        { id: 'model', label: 'Model', supportedEfforts: ['high'], contextGcMode: 'auto' },
        { id: 'off', label: 'Off', supportedEfforts: ['high'], contextGcMode: 'off' },
        { id: 'unknown', label: 'Unknown', supportedEfforts: ['high'] }
      ],
      accessOptions: [{ id: 'full-access', label: 'Full access' }],
      commands: [compact],
      capabilities: ['turn.start']
    }
  ]);
  const configuration = createComposerConfigurationService({
    selectedSession,
    profiles,
    effortLabel: String
  });
  configuration.selectModel('model', 'high');
  const loading = ref(false);
  const submissionPending = ref(false);
  const draftOpen = ref(false);
  const queue = ref<WorkspaceQueue>({ version: 1, paused: false, items: [] });
  const sessionContextUsage = ref<SessionContextUsage | null>();
  const inputs = {
    workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
    selectedSessionId,
    selectedRunId: runService.selectedRunId,
    selectedSession,
    sessions: ref([session.value]),
    runs: runService.runs,
    turns: ref<ConversationTurn[]>([]),
    attachments: ref([]),
    draftOpen,
    runnerProfilesLoading: ref(false),
    runnerProfilesFailed: ref(false),
    composerProfile: configuration.profile,
    composerSelectedModel: configuration.selectedModel,
    composerModels: configuration.models,
    composerAccessOptions: configuration.accessOptions,
    currentSessionQueue: computed(() => ({
      ...queue.value,
      items: queue.value.items.filter((item) => item.sessionId === selectedSessionId.value)
    })),
    sessionContextUsage,
    loading,
    submissionPending,
    nodes: ref([
      {
        id: 'node-1',
        displayName: null,
        registeredAddress: '',
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.10.3',
        nodeVersion: '',
        connected: true,
        disabled: false,
        capabilities: {}
      }
    ]),
    workspaces: ref([]),
    nodeManifest: ref({
      manifestVersion: 1,
      observedAt: 0,
      conversation: { available: true, reasonCode: null }
    }),
    visibleLimits: ref(new Map()),
    nextCursors: ref(new Map()),
    pageSize: 20,
    tabId: String,
    shouldDisplayItem: vi.fn(() => true),
    runService,
    formatTokenCount: String,
    formatPercentage: String
  } satisfies Parameters<typeof createWorkspaceSessionPresentationStateService>[0] &
    Omit<Parameters<typeof createWorkbenchPresentationStateService>[0], 'pane' | 'context'> &
    Parameters<typeof createWorkbenchWorkspaceContext>[0];
  const state = createWorkbenchPresentationStateService({
    ...inputs,
    context: createWorkbenchWorkspaceContext(inputs),
    pane: createWorkspaceSessionPresentationStateService(inputs)
  });
  return {
    state,
    turns: inputs.turns,
    visible: inputs.shouldDisplayItem,
    configuration,
    profiles,
    session,
    runService,
    compact,
    loading,
    submissionPending,
    draftOpen,
    selectedSessionId,
    queue,
    sessionContextUsage
  };
}

afterEach(() => vi.restoreAllMocks());

describe('Workbench session pane visibility', () => {
  it('shows loading and retry for a selected session before its details resolve, without enabling the composer', () => {
    const { state, selectedSessionId, draftOpen } = controlsFixture(false);
    expect(state.sessionPaneOpen.value).toBe(true);
    expect(state.composerSessionOpen.value).toBe(false);
    expect(state.canUseComposer.value).toBe(false);

    selectedSessionId.value = undefined;
    expect(state.sessionPaneOpen.value).toBe(false);
    draftOpen.value = true;
    expect(state.sessionPaneOpen.value).toBe(true);
  });
});

describe('Workbench context usage label', () => {
  it.each([
    ['en-US', 'Context Window: 203000 / 258000 tokens (78.8)'],
    ['zh-CN', '上下文窗口：203000 / 258000 tokens (78.8)']
  ] as const)('shows token usage without the model ID in %s', (locale, expected) => {
    const preference = localePreferenceService();
    const previousLocale = preference.locale.value;
    try {
      preference.setLocale(locale);
      const f = controlsFixture();
      const emptyGc = locale === 'zh-CN' ? 'GC：0 次 · 0 tokens' : 'GC: 0 · 0 tokens';
      const emptyLabel = `${locale === 'zh-CN' ? '上下文窗口：' : 'Context Window: '}0 / — tokens (0)\n${emptyGc}`;
      expect(f.state.contextUsageLabel.value).toBe(emptyLabel);
      f.sessionContextUsage.value = {
        model: 'gpt-6.1-sol',
        usedTokens: 203000,
        maxTokens: 258000,
        percentage: 78.8
      };
      expect(f.state.contextUsageLabel.value).toBe(`${expected}\n${emptyGc}`);
      f.sessionContextUsage.value = { ...f.sessionContextUsage.value, model: null };
      expect(f.state.contextUsageLabel.value).toBe(`${expected}\n${emptyGc}`);
      f.sessionContextUsage.value = { ...f.sessionContextUsage.value, gcCount: 3 };
      expect(f.state.contextUsageLabel.value).toBe(
        `${expected}\n${locale === 'zh-CN' ? 'GC：3 次 · 0 tokens' : 'GC: 3 · 0 tokens'}`
      );
      f.sessionContextUsage.value = { ...f.sessionContextUsage.value, gcReclaimedTokens: 12345 };
      expect(f.state.contextUsageLabel.value).toBe(
        `${expected}\n${locale === 'zh-CN' ? 'GC：3 次 · 12345 tokens' : 'GC: 3 · 12345 tokens'}`
      );
      for (const model of ['off', 'unknown', 'missing']) {
        f.configuration.selectModel(model, 'high');
        expect(f.state.contextUsageLabel.value).toBe(expected);
      }
      f.configuration.selectModel('model', 'high');
      expect(f.state.contextUsageLabel.value).toContain('12345 tokens');
      f.sessionContextUsage.value = {
        ...f.sessionContextUsage.value,
        gcCount: 0,
        gcReclaimedTokens: 0
      };
      expect(f.state.contextUsageLabel.value).toBe(
        `${expected}\n${locale === 'zh-CN' ? 'GC：0 次 · 0 tokens' : 'GC: 0 · 0 tokens'}`
      );
      f.sessionContextUsage.value = {
        model: null,
        usedTokens: 0,
        maxTokens: 258000,
        percentage: 0
      };
      expect(f.state.contextUsageLabel.value).toBe(
        `${locale === 'zh-CN' ? '上下文窗口：' : 'Context Window: '}0 / 258000 tokens (0)\n${emptyGc}`
      );
      f.sessionContextUsage.value = null;
      expect(f.state.contextUsageLabel.value).toBe(emptyLabel);
      f.profiles.value = [{ ...f.profiles.value[0]!, runner: 'codex' }];
      f.session.value = { ...f.session.value, runner: 'codex' };
      expect(f.state.contextUsageLabel.value).toBe(emptyLabel.split('\n')[0]);
    } finally {
      preference.setLocale(previousLocale);
    }
  });
});

describe('Workbench mutually exclusive controls', () => {
  it('keeps the Composer available while a new draft is submitting without inventing a Run', () => {
    const f = controlsFixture();
    f.draftOpen.value = true;
    f.selectedSessionId.value = undefined;
    expect(f.state.canUseComposer.value).toBe(true);

    f.submissionPending.value = true;
    f.session.value = {
      id: 'draft:pending-session',
      workspaceId: 'workspace-1',
      runner: 'mar-agent',
      activity: 'IDLE'
    };
    f.selectedSessionId.value = f.session.value.id;
    f.draftOpen.value = false;
    expect(f.state.canUseComposer.value).toBe(true);
    expect(f.state.composerInputDisabled.value).toBe(false);
    expect(f.state.composerConfigurationDisabled.value).toBe(true);
    expect(f.state.composerAccessDisabled.value).toBe(true);
    expect(f.state.activeComposerRun.value).toBeUndefined();
    expect(f.state.composerSessionBusy.value).toBe(false);

    f.submissionPending.value = false;
    expect(f.state.canUseComposer.value).toBe(true);
    expect(f.state.composerConfigurationDisabled.value).toBe(true);
    expect(f.state.composerAccessDisabled.value).toBe(true);
    expect(f.state.rewindConversationEnabled.value).toBe(false);
    expect(
      f.state.canExecuteRunnerCommand({ ...f.compact, id: 'plan', interaction: 'TOGGLE' })
    ).toBe(false);
    f.session.value = { ...f.session.value, id: 'created-session' };
    f.selectedSessionId.value = f.session.value.id;
    expect(f.state.canUseComposer.value).toBe(false);
    f.session.value = {
      ...f.session.value,
      control: { level: 'MANAGED', capabilities: ['turn.start'] }
    };
    expect(f.state.canUseComposer.value).toBe(true);
  });

  it('does not infer write access from RUNNING and still admits a runner with active-turn control', () => {
    const f = controlsFixture();
    f.session.value = {
      ...f.session.value,
      activity: 'RUNNING',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.steer'] }
    };
    expect(f.state.canUseComposer.value).toBe(true);
    f.session.value = {
      ...f.session.value,
      control: { level: 'MANAGED', capabilities: ['history.read'] }
    };
    expect(f.state.canUseComposer.value).toBe(false);
  });

  it('reuses visibility across switches but refilters replaced segments', () => {
    const f = controlsFixture();
    const turn: ConversationTurn = {
      id: 'one',
      sessionId: 'a',
      status: 'SUCCEEDED',
      runId: null,
      items: [{ id: 'msg', kind: 'assistant_message', status: 'COMPLETED', payload: { text: 'A' } }]
    };
    const display = (segment: ConversationTurn) => {
      f.turns.value = [segment];
      return f.state.displayedConversationTurns.value[0]?.items[0]?.id;
    };
    expect(display(turn)).toBe('msg');
    expect(display({ ...turn, sessionId: 'b' })).toBe('msg');
    expect(display(turn)).toBe('msg');
    expect(f.visible).toHaveBeenCalledTimes(2);
    expect(display({ ...turn, items: [{ ...turn.items[0]!, id: 'changed' }] })).toBe('changed');
    expect(f.visible).toHaveBeenCalledTimes(3);
  });

  it('does not treat a finished Segment as a finished Turn after history hydration', () => {
    const f = controlsFixture();
    const first: ConversationTurn = {
      id: 'first',
      turnId: 'native',
      sessionId: 'session-1',
      runId: 'run',
      status: 'SUCCEEDED',
      segmentIndex: 0,
      rewind: { before: null, after: 'native' },
      items: [
        {
          id: 'input',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { rewindBefore: 'input:native:record' }
        },
        {
          id: 'reply',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { rewindAfter: 'reply:native:event' }
        }
      ]
    };
    f.turns.value = [
      first,
      { ...first, id: 'next', segmentIndex: 1, status: 'RUNNING', items: [] }
    ];
    const targets = () => {
      const segment = f.state.displayedConversationTurns.value[0]!;
      return segment.items.map((item) => conversationRewindTarget(segment, item)?.boundary);
    };
    expect(targets()).toEqual(['input:native:record', 'reply:native:event']);
    f.turns.value[1] = { ...f.turns.value[1]!, status: 'SUCCEEDED' };
    expect(targets()).toEqual([null, 'native']);
  });

  it('hides history mutations and locks configuration and compact before an active Run arrives', () => {
    const f = controlsFixture();
    expect(f.state.rewindConversationEnabled.value).toBe(true);
    expect(f.state.rollbackConversationEnabled.value).toBe(true);
    expect(f.state.canDeleteSession(f.session.value)).toBe(true);
    expect(f.state.canCompactContext.value).toBe(true);
    f.session.value = { ...f.session.value, activity: 'RUNNING' };
    expect(f.state.activeComposerRun.value).toBeUndefined();
    expect(f.state.rewindConversationEnabled.value).toBe(false);
    expect(f.state.rollbackConversationEnabled.value).toBe(false);
    expect(f.state.canDeleteSession(f.session.value)).toBe(false);
    expect(f.state.composerConfigurationDisabled.value).toBe(true);
    expect(f.state.composerAccessDisabled.value).toBe(true);
    expect(f.state.canCompactContext.value).toBe(false);
    expect(f.state.canUseComposer.value).toBe(true);
    expect(f.state.canInterruptTurn.value).toBe(true);
    f.session.value = { ...f.session.value, activity: 'IDLE' };
    expect(f.state.rewindConversationEnabled.value).toBe(true);
    expect(f.state.composerConfigurationDisabled.value).toBe(false);
  });

  it.each(['RUNNING', 'CANCELLING'])(
    'locks controls during %s even before session activity updates',
    (status) => {
      const f = controlsFixture();
      f.runService.replaceRuns([
        {
          id: 'run-1',
          sessionId: 'session-1',
          status,
          recoveryState: 'NONE',
          clientMessageId: 'message-1'
        }
      ]);
      f.runService.selectedRunId.value = 'run-1';
      expect(f.state.rewindConversationEnabled.value).toBe(false);
      expect(f.state.canCompactContext.value).toBe(false);
      expect(f.state.composerConfigurationDisabled.value).toBe(true);
    }
  );

  it('keeps idle-only controls locked after interruption is requested until authoritative idle', () => {
    const f = controlsFixture();
    f.session.value = { ...f.session.value, activity: 'RUNNING' };
    f.runService.markSessionInterruptionPending(f.session.value.id);
    expect(f.state.composerSessionBusy.value).toBe(false);
    expect(f.state.rewindConversationEnabled.value).toBe(false);
    expect(f.state.rollbackConversationEnabled.value).toBe(false);
    expect(f.state.composerConfigurationDisabled.value).toBe(true);
    expect(f.state.composerAccessDisabled.value).toBe(true);
    expect(f.state.canCompactContext.value).toBe(false);
    expect(f.state.canExecuteRunnerCommand(f.compact)).toBe(false);
    expect(f.state.canUseComposer.value).toBe(true);
    f.session.value = { ...f.session.value, activity: 'IDLE' };
    expect(f.state.rewindConversationEnabled.value).toBe(true);
    expect(f.state.canExecuteRunnerCommand(f.compact)).toBe(true);
  });

  it.each(['loading', 'submissionPending'] as const)('locks controls during %s', (pending) => {
    const f = controlsFixture();
    f[pending].value = true;
    expect(f.state.rewindConversationEnabled.value).toBe(false);
    expect(f.state.rollbackConversationEnabled.value).toBe(false);
    expect(f.state.canCompactContext.value).toBe(false);
    expect(f.state.composerAccessDisabled.value).toBe(true);
    f[pending].value = false;
    expect(f.state.rollbackConversationEnabled.value).toBe(true);
  });

  it('allows idle rollback with a queue while keeping destructive commands guarded', () => {
    const f = controlsFixture();
    const item = {
      queueItemId: 'queue-1',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'mar-agent' as const,
      clientMessageId: 'message-1',
      sessionTitle: '',
      content: '',
      createdAt: 1
    };
    const clear = { ...f.compact, id: 'clear', interaction: 'DESTRUCTIVE_ACTION' as const };
    f.queue.value = { ...f.queue.value, paused: true, items: [item] };
    expect(f.state.rollbackConversationEnabled.value).toBe(true);
    expect(f.state.rewindConversationEnabled.value).toBe(true);
    expect(f.state.canExecuteRunnerCommand(clear)).toBe(false);
    const prune = { ...f.compact, id: 'prune', interaction: 'IMMEDIATE_ACTION' as const };
    expect(f.state.canExecuteRunnerCommand(prune)).toBe(false);
    f.queue.value = { ...f.queue.value, items: [{ ...item, sessionId: 'session-2' }] };
    expect(f.state.rollbackConversationEnabled.value).toBe(true);
    expect(f.state.canExecuteRunnerCommand(clear)).toBe(true);
    expect(f.state.canExecuteRunnerCommand(prune)).toBe(true);
  });

  it('keeps state commands available while hiding idle-only commands during Working', () => {
    const f = controlsFixture();
    f.session.value = { ...f.session.value, activity: 'RUNNING' };
    expect(f.state.canExecuteRunnerCommand(f.compact)).toBe(false);
    expect(
      f.state.canExecuteRunnerCommand({ ...f.compact, interaction: 'DESTRUCTIVE_ACTION' })
    ).toBe(false);
    expect(f.state.canExecuteRunnerCommand({ ...f.compact, interaction: 'TOGGLE' })).toBe(true);
  });
});

describe('Web Workbench Activity Clock', () => {
  it('Keeps processing time active across Execution handoffs during a Goal', () => {
    expect(
      sessionHasActiveGoal([
        {
          commandId: 'goal',
          active: true,
          label: 'Goal',
          detail: 'Objective',
          closable: true,
          closeInput: '/goal',
          goal: {
            id: '83e62082-b910-4d87-a4a3-9cd94877f35f',
            objective: 'Objective',
            revision: 1,
            status: 'active',
            turns: 2
          }
        }
      ])
    ).toBe(true);
    expect(
      sessionHasActiveGoal([
        {
          commandId: 'goal',
          active: false,
          label: 'Goal',
          detail: 'Objective',
          closable: true,
          closeInput: '/goal',
          goal: {
            id: '83e62082-b910-4d87-a4a3-9cd94877f35f',
            objective: 'Objective',
            revision: 1,
            status: 'completed',
            turns: 2
          }
        }
      ])
    ).toBe(false);
  });
});
