/**
 * Read-only Session and page presentation derived from domain owners.
 * Resource identity/readiness comes from Workspace context; the page aggregate consumes Pane
 * presentation but must not supply dependencies back into Pane construction.
 * This module owns presentation clocks only, not selection, protocol requests or Watch lifetimes.
 */
import type { WorkspaceTarget } from '../model/workbench.js';
import { computed, type ComputedRef, type Ref } from 'vue';
import {
  createWorkspaceEnvironment,
  type createWorkbenchWorkspaceContext
} from './workspace-context-service.js';
import type {
  AgentRun,
  ComposerAttachment,
  ConversationTurn,
  NodeWorkbenchManifest,
  NodeSummary,
  RunnerCommand,
  RunnerCommandState,
  Session,
  Workspace,
  WorkspaceQueue
} from '../model/workbench.js';
import { sessionActivity, sessionHasNativeIdentity } from '../util/session-presentation.js';
import {
  createSessionActivityClock,
  createWorkbenchClockService
} from './workbench-clock-service.js';
import {
  conversationActivityLabel,
  conversationActivityBusy,
  conversationElapsedLabel
} from '../util/conversation-activity.js';
import type { SessionContextUsage } from './conversation-state-service.js';
import type { createRunService } from './run-service.js';
import type { createComposerConfigurationService } from './composer-configuration-service.js';
import { translate } from './locale-preference-service.js';

export function restorableWorkspaceSessions(
  sessions: readonly Session[],
  workspaceId: string | undefined
): readonly Session[] {
  return workspaceId === undefined
    ? []
    : sessions.filter(
        (session) => session.workspaceId === workspaceId && sessionHasNativeIdentity(session)
      );
}

export function sessionHasActiveGoal(
  commandStates: readonly RunnerCommandState[] | undefined
): boolean {
  return (
    commandStates?.some(
      (state) => state.commandId === 'goal' && state.active && state.goal?.status === 'active'
    ) ?? false
  );
}

interface WorkbenchPresentationStateOptions {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly selectedRunId: Ref<string | undefined>;
  readonly selectedSession: ComputedRef<Session | undefined>;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly runs: Readonly<Ref<readonly AgentRun[]>>;
  readonly turns: Readonly<Ref<readonly ConversationTurn[]>>;
  readonly attachments: Readonly<Ref<readonly ComposerAttachment[]>>;
  readonly draftOpen: Ref<boolean>;
  readonly runnerProfilesLoading: Readonly<Ref<boolean>>;
  readonly runnerProfilesFailed: Readonly<Ref<boolean>>;
  readonly composerProfile: ReturnType<typeof createComposerConfigurationService>['profile'];
  readonly composerModels: ReturnType<typeof createComposerConfigurationService>['models'];
  readonly composerSelectedModel: ReturnType<
    typeof createComposerConfigurationService
  >['selectedModel'];
  readonly composerAccessOptions: ReturnType<
    typeof createComposerConfigurationService
  >['accessOptions'];
  readonly currentSessionQueue: Readonly<Ref<WorkspaceQueue>>;
  readonly sessionContextUsage: Ref<SessionContextUsage | null | undefined>;
  readonly loading: Ref<boolean>;
  readonly submissionPending: Ref<boolean>;
  readonly nodes: Readonly<Ref<readonly NodeSummary[]>>;
  readonly workspaces: Readonly<Ref<readonly Workspace[]>>;
  readonly nodeManifest: Ref<NodeWorkbenchManifest | undefined>;
  readonly visibleLimits: Ref<Map<string, number>>;
  readonly nextCursors: Ref<Map<string, string | null>>;
  readonly pageSize: number;
  readonly tabId: (nodeId: string, workspaceId: string) => string;
  readonly shouldDisplayItem: (
    item: ConversationTurn['items'][number],
    runId: ConversationTurn['runId']
  ) => boolean;
  readonly runService: ReturnType<typeof createRunService>;
  readonly formatTokenCount: (value: number) => string;
  readonly formatPercentage: (value: number) => string;
}

type SessionPresentationOptions = Omit<
  WorkbenchPresentationStateOptions,
  'workspaces' | 'visibleLimits' | 'nextCursors' | 'pageSize' | 'tabId'
>;

/** Presentation belonging to one target-bound session surface. */
export function createWorkspaceSessionPresentationStateService(
  options: SessionPresentationOptions
) {
  const activeComposerRun = computed(() => {
    const runId = options.selectedRunId.value;
    if (runId === undefined) return undefined;
    const run = options.runs.value.find((candidate) => candidate.id === runId);
    return run !== undefined && ['RUNNING', 'CANCELLING'].includes(run.status) ? run : undefined;
  });
  const { workspaceHost, nodeReady } = createWorkspaceEnvironment(options);
  const selectedSessionActivity = computed(() =>
    options.selectedSession.value === undefined
      ? undefined
      : sessionActivity(options.selectedSession.value)
  );
  const selectedCapabilities = computed(
    () => new Set(options.selectedSession.value?.control?.capabilities ?? [])
  );
  const selectedRuntimeCapabilities = computed(
    () => new Set(options.selectedSession.value?.runtime?.capabilities ?? [])
  );
  const canStartTurn = computed(
    () => nodeReady.value && selectedCapabilities.value.has('turn.start')
  );
  const mustSteerCurrentTurn = computed(
    () => selectedSessionActivity.value === 'RUNNING' && activeComposerRun.value !== undefined
  );
  const draftRunnerProfileSupportsTurns = computed(
    () => options.composerProfile.value?.capabilities.includes('turn.start') === true
  );
  const composerDraftOpen = computed(
    () => options.draftOpen.value || options.selectedSessionId.value?.startsWith('draft:') === true
  );
  const canUseComposer = computed(
    () =>
      nodeReady.value &&
      (composerDraftOpen.value
        ? options.runnerProfilesLoading.value ||
          options.runnerProfilesFailed.value ||
          draftRunnerProfileSupportsTurns.value
        : canStartTurn.value ||
          // Some runners advertise active-turn control instead of turn.start while running.
          (selectedSessionActivity.value === 'RUNNING' &&
            selectedCapabilities.value.has('turn.steer')))
  );
  const composerSessionOpen = computed(
    () => options.selectedSession.value !== undefined || options.draftOpen.value
  );
  const sessionPaneOpen = computed(
    () => composerSessionOpen.value || options.selectedSessionId.value !== undefined
  );
  const composerConfigurationDisabled = computed(
    () => sessionControlsBusy.value || options.composerModels.value.length === 0
  );
  const composerAccessDisabled = computed(
    () => sessionControlsBusy.value || options.composerAccessOptions.value.length === 0
  );
  const composerInputDisabled = computed(() => !canUseComposer.value);
  const composerAttachmentsPending = computed(() =>
    options.attachments.value.some((attachment) => attachment.status !== 'COMPLETED')
  );
  // A cached switch restores the same segments. Reuse only item visibility;
  // an additional segment can change the owner status of an earlier one.
  const visibility = new WeakMap<ConversationTurn, ComputedRef<ConversationTurn['items']>>();
  function visibleItems(turn: ConversationTurn) {
    let visible = visibility.get(turn);
    if (!visible) {
      visible = computed(() => {
        const items = turn.items.filter((item) => options.shouldDisplayItem(item, turn.runId));
        return items.length === turn.items.length ? turn.items : items;
      });
      visibility.set(turn, visible);
    }
    return visible.value;
  }
  const displayedConversationTurns = computed(() => {
    // Node closes earlier Segments before the Turn ends. Resolve the owner's status
    // before filtering: the latest Segment may not have any visible items yet.
    const turns = options.turns.value;
    const ownerStatuses = new Map<string, string>();
    for (const turn of turns)
      if (turn.turnId !== undefined) ownerStatuses.set(turn.turnId, turn.status);
    return turns
      .map((turn) => ({
        ...turn,
        ownerTurnStatus: turn.turnId === undefined ? turn.status : ownerStatuses.get(turn.turnId)!,
        items: visibleItems(turn)
      }))
      .filter((turn) => turn.items.length > 0);
  });
  const currentSessionQueue = options.currentSessionQueue;
  const composerSessionBusy = computed(
    () =>
      activeComposerRun.value !== undefined ||
      sessionHasActiveGoal(options.selectedSession.value?.commandStates) ||
      (selectedSessionActivity.value === 'RUNNING' &&
        !options.runService.sessionInterruptionSettled(options.selectedSessionId.value))
  );
  const sessionChanging = computed(
    () =>
      options.selectedSessionId.value?.startsWith('draft:') === true ||
      options.loading.value ||
      options.submissionPending.value
  );
  const sessionControlsBusy = computed(
    () =>
      sessionChanging.value ||
      composerSessionBusy.value ||
      selectedSessionActivity.value === 'RUNNING'
  );
  const rewindConversationEnabled = computed(
    () =>
      nodeReady.value &&
      options.selectedSession.value !== undefined &&
      !sessionChanging.value &&
      (!sessionControlsBusy.value ||
        (selectedSessionActivity.value === 'RUNNING' &&
          selectedRuntimeCapabilities.value.has('session.rewind.running')))
  );
  const rollbackConversationEnabled = computed(
    () =>
      !sessionControlsBusy.value &&
      rewindConversationEnabled.value &&
      selectedRuntimeCapabilities.value.has('session.rollback')
  );
  function canDeleteSession(session: Session): boolean {
    const current =
      options.selectedSession.value?.id === session.id
        ? options.selectedSession.value
        : (options.sessions.value.find((candidate) => candidate.id === session.id) ?? session);
    return (
      nodeReady.value &&
      !options.loading.value &&
      !options.submissionPending.value &&
      sessionActivity(current) === 'IDLE' &&
      !sessionHasActiveGoal(current.commandStates) &&
      !options.runs.value.some(
        (run) => run.sessionId === session.id && ['RUNNING', 'CANCELLING'].includes(run.status)
      )
    );
  }
  function canExecuteRunnerCommand(command: RunnerCommand): boolean {
    if (
      !command.available ||
      options.loading.value ||
      options.submissionPending.value ||
      options.selectedSessionId.value?.startsWith('draft:') === true
    )
      return false;
    if (
      command.interaction === 'IMMEDIATE_ACTION' ||
      command.interaction === 'DESTRUCTIVE_ACTION'
    ) {
      if (sessionControlsBusy.value) return false;
      if (
        (command.interaction === 'DESTRUCTIVE_ACTION' || command.id === 'prune') &&
        currentSessionQueue.value.items.length > 0
      )
        return false;
    }
    return true;
  }
  const compactCommand = computed(() =>
    options.composerProfile.value?.commands.find(
      (command: RunnerCommand) => command.id === 'compact' && command.available
    )
  );
  const canCompactContext = computed(
    () =>
      options.selectedSession.value !== undefined &&
      compactCommand.value !== undefined &&
      nodeReady.value &&
      !sessionControlsBusy.value
  );
  const contextUsageLabel = computed(() => {
    const usage = options.sessionContextUsage.value;
    const used = options.formatTokenCount(usage?.usedTokens ?? 0);
    const maximum = usage == null ? '—' : options.formatTokenCount(usage.maxTokens);
    const detail = `${used} / ${maximum} tokens (${options.formatPercentage(usage?.percentage ?? 0)})`;
    const label = translate('generated.workbenchPresentationStateService.contextWindow', {
      value0: detail
    });
    // Session statistics can outlive a model switch or include hard image reclamation.
    if (
      options.composerProfile.value?.runner !== 'mar-agent' ||
      options.composerSelectedModel.value?.contextGcMode !== 'auto'
    )
      return label;
    const gc = translate('generated.workbenchPresentationStateService.gcCount', {
      value0: usage?.gcCount ?? 0,
      value1: options.formatTokenCount(usage?.gcReclaimedTokens ?? 0)
    });
    return `${label}\n${gc}`;
  });
  const {
    working: composerWorking,
    workingNow,
    workingStartedAt
  } = createWorkbenchClockService(
    options.selectedSessionId,
    composerSessionBusy,
    activeComposerRun
  );
  const workingElapsedLabel = computed(() => {
    if (!composerWorking.value || !nodeReady.value) return '';
    return conversationElapsedLabel(workingStartedAt.value, workingNow.value);
  });
  const composerWorkingLabel = computed(() =>
    composerWorking.value
      ? conversationActivityLabel(
          activeComposerRun.value,
          nodeReady.value ? options.turns.value : []
        )
      : ''
  );
  const composerWorkingBusy = computed(
    () =>
      composerWorking.value &&
      nodeReady.value &&
      conversationActivityBusy(activeComposerRun.value, options.turns.value)
  );
  const interruptVisible = computed(
    () =>
      (activeComposerRun.value !== undefined ||
        (selectedSessionActivity.value === 'RUNNING' &&
          (options.selectedSessionId.value === undefined ||
            !options.runService.sessionInterruptionSettled(options.selectedSessionId.value)))) &&
      nodeReady.value
  );
  const canInterruptTurn = computed(
    () => interruptVisible.value && activeComposerRun.value?.status !== 'CANCELLING'
  );
  return {
    activeComposerRun,
    workspaceHost,
    nodeReady,
    selectedSessionActivity,
    selectedCapabilities,
    selectedRuntimeCapabilities,
    canStartTurn,
    mustSteerCurrentTurn,
    draftRunnerProfileSupportsTurns,
    composerDraftOpen,
    canUseComposer,
    composerSessionOpen,
    sessionPaneOpen,
    composerConfigurationDisabled,
    composerAccessDisabled,
    composerInputDisabled,
    composerAttachmentsPending,
    displayedConversationTurns,
    currentSessionQueue,
    composerSessionBusy,
    sessionControlsBusy,
    rewindConversationEnabled,
    rollbackConversationEnabled,
    canExecuteRunnerCommand,
    canDeleteSession,
    compactCommand,
    canCompactContext,
    contextUsageLabel,
    composerWorking,
    workingElapsedLabel,
    composerWorkingLabel,
    composerWorkingBusy,
    interruptVisible,
    canInterruptTurn
  };
}

/** Workspace-wide presentation composes the selected Pane without owning it. */
export function createWorkbenchPresentationStateService(
  options: Pick<
    WorkbenchPresentationStateOptions,
    | 'workspaceTarget'
    | 'sessions'
    | 'nodes'
    | 'visibleLimits'
    | 'nextCursors'
    | 'pageSize'
    | 'tabId'
  > & {
    readonly pane: ReturnType<typeof createWorkspaceSessionPresentationStateService>;
    readonly context: ReturnType<typeof createWorkbenchWorkspaceContext>;
  }
) {
  const sessionActivityClockNow = createSessionActivityClock();
  const workspaceSessions = computed(() =>
    restorableWorkspaceSessions(options.sessions.value, options.workspaceTarget.value?.workspaceId)
  );
  const visibleWorkspaceSessions = computed(() => {
    const nodeId = options.workspaceTarget.value?.nodeId;
    const workspaceId = options.workspaceTarget.value?.workspaceId;
    if (nodeId === undefined || workspaceId === undefined) return [];
    return workspaceSessions.value.slice(
      0,
      options.visibleLimits.value.get(options.tabId(nodeId, workspaceId)) ?? options.pageSize
    );
  });
  const canLoadMoreWorkspaceSessions = computed(() => {
    const nodeId = options.workspaceTarget.value?.nodeId;
    const workspaceId = options.workspaceTarget.value?.workspaceId;
    return (
      nodeId !== undefined &&
      workspaceId !== undefined &&
      typeof options.nextCursors.value.get(options.tabId(nodeId, workspaceId)) === 'string'
    );
  });
  const onlineNodeCount = computed(
    () => options.nodes.value.filter((node) => node.connected && !node.disabled).length
  );
  return {
    ...options.pane,
    ...options.context,
    sessionActivityClockNow,
    workspaceSessions,
    visibleWorkspaceSessions,
    canLoadMoreWorkspaceSessions,
    onlineNodeCount
  };
}
