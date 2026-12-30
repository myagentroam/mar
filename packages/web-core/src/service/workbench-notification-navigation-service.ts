import { isConversationAutomationScope } from '@myagentroam/protocol';
import { watch, type Ref } from 'vue';
import type { AsideSession } from './workbench-aside-service.js';
import type { Session } from '../model/workbench.js';
import type { WorkbenchView } from '../util/workbench-route.js';
import type { WorkbenchNotification } from './workbench-notification-service.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import { errorMessage as message } from '../util/workbench-presentation.js';
import { translate } from './locale-preference-service.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import type { WorkbenchNotificationTarget } from './workbench-notification-service.js';
import type { AutomationLink } from './automation-client.js';

// Execution records carry the conversation identity without the notification's display name.
type NavigationTarget =
  | WorkbenchNotificationTarget
  | { targetType: 'CONVERSATION'; nodeId: string; conversationId: string };
type SessionNotificationTarget = Exclude<NavigationTarget, { targetType: 'SCHEDULED_TASK' }>;

export async function navigateWorkbenchNotification(
  target: SessionNotificationTarget,
  options: {
    readonly workspaceTarget: () => WorkspaceTarget | undefined;
    readonly hasSession: (sessionId: string) => boolean;
    readonly showNodes: () => void;
    readonly activateWorkspace: (target: WorkspaceTarget) => Promise<boolean>;
    readonly synchronizeSessions: (workspaceId: string, isCurrent: () => boolean) => Promise<void>;
    readonly openSession: (sessionId: string) => Promise<void>;
    readonly showConversations?: () => void;
    readonly openConversation?: (nodeId: string, conversationId: string) => Promise<void>;
    readonly isCurrent?: () => boolean;
  }
): Promise<void> {
  const current = options.isCurrent ?? (() => true);
  if (target.targetType === 'CONVERSATION') {
    if (options.showConversations === undefined || options.openConversation === undefined)
      throw new Error('NOTIFICATION_TARGET_NOT_SELECTED');
    options.showConversations();
    await options.openConversation(target.nodeId, target.conversationId);
    return;
  }
  options.showNodes();
  if (target.workspaceId === undefined) return;
  const activated = await options.activateWorkspace({
    nodeId: target.nodeId,
    workspaceId: target.workspaceId
  });
  if (!current()) return;
  if (!activated) throw new Error('NOTIFICATION_TARGET_NOT_SELECTED');
  const selected = options.workspaceTarget();
  if (selected?.nodeId !== target.nodeId || selected.workspaceId !== target.workspaceId)
    throw new Error('NOTIFICATION_TARGET_NOT_SELECTED');
  if (target.sessionId === undefined) return;
  if (!options.hasSession(target.sessionId))
    await options.synchronizeSessions(target.workspaceId, current);
  if (!current() || options.workspaceTarget() !== selected) return;
  await options.openSession(target.sessionId);
}

/** Coordinates explicit activity and scheduled-record links without overriding newer navigation. */
export function createWorkbenchTargetNavigation(input: {
  readonly validateTarget?: (target: NavigationTarget) => Promise<boolean> | undefined;
  readonly isRecent?: (run: import('./workbench-notification-service.js').RecentRun) => boolean;
  readonly sections?: Pick<
    ReturnType<typeof import('./settings-navigation.js').createSettingsNavigation>,
    'decide' | 'revision'
  >;
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly view: Readonly<Ref<WorkbenchView>>;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly selectView: (view: WorkbenchView) => void;
  readonly applyWebUpdate: () => Promise<void>;
  readonly reuseWorkspace: (target: WorkspaceTarget) => void;
  readonly selectWorkspace: (
    target: WorkspaceTarget,
    restoreSession?: import('./workbench-workspace-selection-service.js').WorkspaceSessionRestoration
  ) => Promise<boolean>;
  readonly syncWorkspaceSessions: (workspaceId: string, isCurrent: () => boolean) => Promise<void>;
  readonly chatRevision: () => number;
  readonly openConversationTarget: (nodeId: string, conversationId: string) => Promise<void>;
  readonly openLinkedSchedule: (link: AutomationLink) => void;
  readonly discovery: Pick<
    ReturnType<typeof import('./workspace-session-service.js').createWorkspaceSessionService>,
    'groupSelectionRevision' | 'selectGroup'
  >;
  readonly selection: () => Pick<
    ReturnType<
      typeof import('./workbench-session-selection-service.js').createWorkbenchSessionSelectionService
    >,
    'currentNavigationRevision' | 'hasAsideSession' | 'openNavigatedSession' | 'selectSession'
  >;
  readonly onAsideRevealed: (target: AsideSession) => void;
  readonly notice: MessageFeedback;
  readonly dismissDialogs?: (
    current: () => boolean
  ) => Promise<import('@myagentroam/mar-ui/dialog').DialogDismissResult> | undefined;
}) {
  const {
    workspaceTarget,
    sessions,
    selectView,
    applyWebUpdate,
    reuseWorkspace,
    selectWorkspace,
    syncWorkspaceSessions,
    openConversationTarget,
    notice
  } = input;
  const workspaceSessionDiscovery = input.discovery;
  const selectWorkspaceSessionGroup = input.discovery.selectGroup;
  let viewRevision = 0;
  let targetRevision = 0;
  // Leaving and returning to Work can retain the same Workspace and Session identities.
  watch(
    input.view,
    () => {
      viewRevision += 1;
    },
    { flush: 'sync' }
  );

  async function openWorkbenchNotification(
    notification: WorkbenchNotification,
    begin: () => boolean
  ): Promise<void> {
    if (notification.action === 'RELOAD_PAGE') {
      const decision = input.sections?.decide();
      if (decision && (!(await decision.allowed) || !decision.current())) return;
      if (begin()) {
        targetRevision++;
        await applyWebUpdate();
      }
      return;
    }
    if (!notification.target) {
      begin();
      return;
    }
    return navigateWorkbenchTarget(notification.target, 'reuse', begin);
  }

  async function navigateWorkbenchTarget(
    target: NavigationTarget,
    destination: 'main' | 'reuse',
    begin?: () => boolean
  ): Promise<void> {
    // A click blocked by an existing confirmation must not supersede its owner.
    let revision = targetRevision;
    let expectedViewRevision = viewRevision;
    let paneRevision: number | undefined;
    const isCurrent = () =>
      revision === targetRevision &&
      expectedViewRevision === viewRevision &&
      (paneRevision === undefined ||
        paneRevision === input.selection().currentNavigationRevision());
    const show = (view: WorkbenchView) => {
      selectView(view);
      expectedViewRevision = viewRevision;
    };
    let committed = false;
    const token = input.sections?.revision;
    let decisionCurrent = () => token === input.sections?.revision;
    try {
      // All explicit target links share this boundary, including same-workspace reuse.
      const workspace = workspaceTarget.value;
      const inChat = input.view.value === 'conversations';
      const chatRevision = inChat ? input.chatRevision() : undefined;
      if (!inChat) paneRevision = input.selection().currentNavigationRevision();
      const current = () =>
        isCurrent() &&
        decisionCurrent() &&
        (inChat ? input.chatRevision() === chatRevision : workspaceTarget.value === workspace);
      const dismissal = input.dismissDialogs?.(current);
      if (dismissal) {
        const result = await dismissal;
        if (!current()) return;
        if (result === 'blocked') notice(translate('activityCenter.dismissBlocked'), 'warning');
        if (result !== 'closed') return;
      }
      const decision = input.sections?.decide();
      if (decision) {
        decisionCurrent = decision.current;
        const { allowed } = decision;
        if (!(typeof allowed === 'boolean' ? allowed : await allowed) || !current()) return;
      }
      // Claim only an admitted intent. Resolution does not change the live pane,
      // dismiss the order editor or consume the workbench return path.
      revision = ++targetRevision;
      const validation = input.validateTarget?.(target);
      if (validation) {
        const valid = await validation;
        if (!current()) return;
        if (!valid) throw new Error('NOTIFICATION_TARGET_NOT_SELECTED');
      }
      if (begin && !begin()) return;
      committed = true;
      paneRevision = undefined;
      if (target.targetType === 'SCHEDULED_TASK') {
        input.openLinkedSchedule({
          nodeId: target.nodeId,
          workspaceId: target.workspaceId,
          id: target.taskId,
          reference: target.reference
        });
        return;
      }
      let groupRevision: number | undefined;
      await navigateWorkbenchNotification(target, {
        isCurrent,
        workspaceTarget: () => workspaceTarget.value,
        hasSession: (sessionId) =>
          (destination === 'reuse' &&
            workspaceTarget.value !== undefined &&
            input.selection().hasAsideSession(workspaceTarget.value, sessionId)) ||
          sessions.value.some(
            (session) =>
              session.id === sessionId &&
              (!('workspaceId' in target) ||
                target.workspaceId === undefined ||
                session.workspaceId === target.workspaceId)
          ),
        showNodes: () => show('nodes'),
        showConversations: () => show('conversations'),
        activateWorkspace: async (workspace) => {
          const current = workspaceTarget.value;
          const hasSessionTarget = 'sessionId' in target && target.sessionId !== undefined;
          if (
            hasSessionTarget &&
            current?.nodeId === workspace.nodeId &&
            current.workspaceId === workspace.workspaceId
          ) {
            reuseWorkspace(workspace);
            groupRevision = workspaceSessionDiscovery.groupSelectionRevision();
            paneRevision = input.selection().currentNavigationRevision();
            return true;
          }
          const activation = selectWorkspace(
            workspace,
            !hasSessionTarget
              ? true
              : destination === 'reuse' &&
                  input.selection().hasAsideSession(workspace, target.sessionId) &&
                  'behind-aside'
          );
          paneRevision = input.selection().currentNavigationRevision();
          const activated = await activation;
          if (activated) groupRevision = workspaceSessionDiscovery.groupSelectionRevision();
          return activated;
        },
        synchronizeSessions: syncWorkspaceSessions,
        openSession: (sessionId) => {
          // The pane advances its own revision when this navigation commits.
          paneRevision = undefined;
          return openNavigatedSession(sessionId, groupRevision, destination, isCurrent);
        },
        openConversation: openConversationTarget
      });
    } catch (error) {
      if (!isCurrent() || (!committed && !decisionCurrent())) return;
      notice(
        translate('generated.workbenchPageController.unableToOpenTheSessionLinkedTo', {
          value0: message(error)
        }),
        'error',
        error
      );
    }
  }

  async function openRecentRun(
    run: import('./workbench-notification-service.js').RecentRun
  ): Promise<void> {
    await navigateWorkbenchTarget(
      run.targetType === 'CONVERSATION'
        ? {
            targetType: 'CONVERSATION',
            nodeId: run.nodeId,
            conversationId: run.conversationId,
            conversationName: run.sessionTitle
          }
        : {
            targetType: 'WORKSPACE_SESSION',
            nodeId: run.nodeId,
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            sessionName: run.sessionTitle
          },
      'main',
      () => input.isRecent?.(run) ?? true
    );
  }

  function openSessionGroupTarget(target: {
    nodeId: string;
    workspaceId: string;
    sessionId: string;
  }): Promise<void> {
    return navigateWorkbenchTarget(
      isConversationAutomationScope(target.workspaceId)
        ? { targetType: 'CONVERSATION', nodeId: target.nodeId, conversationId: target.sessionId }
        : { targetType: 'WORKSPACE_SESSION', ...target },
      'main'
    );
  }

  function openNavigatedSession(
    sessionId: string,
    groupRevision = workspaceSessionDiscovery.groupSelectionRevision(),
    destination: 'main' | 'reuse' = 'reuse',
    isCurrent?: () => boolean
  ): Promise<void> {
    const target = workspaceTarget.value;
    const onSessionResolved = (session: Session) => {
      if (
        isCurrent?.() !== false &&
        target !== undefined &&
        workspaceTarget.value?.nodeId === target.nodeId &&
        workspaceTarget.value.workspaceId === target.workspaceId &&
        session.workspaceId === target.workspaceId &&
        session.id === sessionId &&
        workspaceSessionDiscovery.groupSelectionRevision() === groupRevision
      )
        selectWorkspaceSessionGroup(session.sessionGroup ?? 'MAIN', 'navigation');
    };
    const selection = input.selection();
    return destination === 'main'
      ? selection.selectSession(sessionId, onSessionResolved)
      : selection.openNavigatedSession(
          sessionId,
          onSessionResolved,
          input.onAsideRevealed,
          isCurrent
        );
  }

  return {
    openWorkbenchNotification,
    openRecentRun,
    openSessionGroupTarget,
    openNavigatedSession
  };
}
