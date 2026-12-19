import { useMessageBoxSignal } from './message-box-lifetime.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import { MarMessageBox } from './message-box-service.js';
import { ref, readonly, type Ref } from 'vue';
import type { NodeSummary, Session } from '../model/workbench.js';
import { translate } from './locale-preference-service.js';
import { runnerLabel } from '../util/workbench-presentation.js';
import { errorCode } from '../util/api-error.js';
import {
  sessionSubmissionContext,
  type createWorkbenchSubmissionOwner
} from './workbench-submission-service.js';

export function createWorkbenchEntityService(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly renewCsrfToken: () => Promise<string>;
  readonly sessionPathId: (sessionId: string) => string;
  readonly nodeLabel: (node: NodeSummary) => string;
  readonly sessionTitle: (session: Session) => string;
  readonly canDeleteSession?: (session: Session) => boolean;
  readonly submissions: Pick<
    ReturnType<typeof createWorkbenchSubmissionOwner>,
    'bind' | 'forTarget'
  >;
  readonly notice: MessageFeedback;
  readonly errorMessage: (error: unknown) => string;
}) {
  const dialogSignal = useMessageBoxSignal();
  const sessionDialogSignal = useMessageBoxSignal(
    () => options.workspaceTarget.value?.nodeId,
    () => options.workspaceTarget.value?.workspaceId
  );
  const loading = ref(false);
  async function renameNode(node: NodeSummary): Promise<NodeSummary | undefined> {
    let value: string;
    try {
      value = (
        await MarMessageBox.prompt(
          translate('generated.workbenchEntityService.leaveBlankToDisplayTheRegisteredAddress'),
          translate('generated.workbenchEntityService.renameNode'),
          {
            inputValue: node.displayName ?? '',
            inputPlaceholder:
              node.registeredAddress || translate('generated.workbenchEntityService.nodeName'),
            inputValidator: (candidate) =>
              candidate.length <= 80 ||
              translate('generated.workbenchEntityService.nodeNameCannotExceed80Characters'),
            signal: dialogSignal(),
            confirmButtonText: translate('generated.workbenchEntityService.save'),
            cancelButtonText: translate('generated.workbenchEntityService.cancel')
          }
        )
      ).value;
    } catch {
      return;
    }
    loading.value = true;
    try {
      const update = () =>
        options.request<{ node: NodeSummary }>(`/api/nodes/${encodeURIComponent(node.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ displayName: value.trim() === '' ? null : value.trim() })
        });
      let result: { node: NodeSummary };
      try {
        result = await update();
      } catch (error) {
        if (errorCode(error) !== 'CSRF_INVALID') throw error;
        await options.renewCsrfToken();
        result = await update();
      }
      return result.node;
    } catch (error) {
      options.notice(
        translate('generated.workbenchEntityService.unableToUpdateTheNodeName', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    } finally {
      loading.value = false;
    }
  }

  async function renameSession(session: Session): Promise<Session | undefined> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    if (nodeId === undefined) return;
    const signal = sessionDialogSignal();
    const currentTitle = session.customTitle ?? session.runnerTitle ?? '';
    let value: string;
    try {
      value = (
        await MarMessageBox.prompt(
          translate('generated.workbenchEntityService.enterANonEmptySessionName'),
          translate('generated.workbenchEntityService.renameSession'),
          {
            inputValue: currentTitle,
            inputPlaceholder:
              session.runnerTitle ?? translate('generated.workbenchEntityService.sessionName'),
            inputValidator: (candidate) => {
              const length = candidate.trim().length;
              if (length === 0)
                return translate('generated.workbenchEntityService.sessionNameCannotBeEmpty');
              return (
                length <= 160 ||
                translate('generated.workbenchEntityService.sessionNameCannotExceed160Characters')
              );
            },
            signal,
            confirmButtonText: translate('generated.workbenchEntityService.save2'),
            cancelButtonText: translate('generated.workbenchEntityService.cancel2')
          }
        )
      ).value;
    } catch {
      return;
    }
    if (signal.aborted) return;
    loading.value = true;
    try {
      const result = await options.request<{ session: Session }>(
        `/api/agent-sessions/${options.sessionPathId(session.id)}/metadata`,
        {
          method: 'PATCH',
          body: JSON.stringify({ nodeId, customTitle: value.trim() })
        }
      );
      if (!signal.aborted) return result.session;
    } catch (error) {
      if (signal.aborted) return;
      options.notice(
        translate('generated.workbenchEntityService.unableToUpdateTheSessionName', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    } finally {
      loading.value = false;
    }
  }

  const movingSessions = new Set<string>();
  async function moveSessionToMain(session: Session): Promise<Session | undefined> {
    const target = options.workspaceTarget.value;
    if (target === undefined || session.sessionGroup !== 'CHILD' || movingSessions.has(session.id))
      return;
    movingSessions.add(session.id);
    let moved: Session | undefined;
    const failure = (error: unknown) =>
      translate('sessionGroups.failed', { reason: options.errorMessage(error) });
    try {
      await MarMessageBox.confirm(
        translate('sessionGroups.description'),
        translate('sessionGroups.move'),
        {
          signal: sessionDialogSignal(),
          confirmButtonText: translate('sessionGroups.confirm'),
          cancelButtonText: translate('sessionGroups.cancel'),
          submitError: failure,
          submit: async () => {
            if (options.workspaceTarget.value !== target) throw 'cancel';
            loading.value = true;
            try {
              const result = await options.request<{ session: Session }>(
                `/api/agent-sessions/${options.sessionPathId(session.id)}/metadata`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({ nodeId: target.nodeId, clearParent: true })
                }
              );
              moved = result.session;
            } finally {
              loading.value = false;
            }
          }
        }
      );
      if (options.workspaceTarget.value !== target) return;
      options.notice(translate('sessionGroups.moved'), 'success');
      return moved;
    } catch (error) {
      if (error !== 'cancel' && error !== 'close') options.notice(failure(error), 'error', error);
    } finally {
      movingSessions.delete(session.id);
    }
  }

  async function setSessionPinned(session: Session, pinned: boolean): Promise<boolean> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    if (nodeId === undefined) return false;
    loading.value = true;
    try {
      await options.request(`/api/agent-sessions/${options.sessionPathId(session.id)}/metadata`, {
        method: 'PATCH',
        body: JSON.stringify({ nodeId, pinned })
      });
      return true;
    } catch (error) {
      options.notice(
        translate(pinned ? 'common.unableToPinSession' : 'common.unableToUnpinSession', {
          reason: options.errorMessage(error)
        }),
        'error',
        error
      );
      return false;
    } finally {
      loading.value = false;
    }
  }

  async function movePinnedSession(
    session: Session,
    direction: 'up' | 'down',
    target?: { sessionId: string; position: 'before' | 'after' }
  ): Promise<boolean> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    if (nodeId === undefined) return false;
    loading.value = true;
    try {
      await options.request(`/api/agent-sessions/${options.sessionPathId(session.id)}/pin-order`, {
        method: 'PATCH',
        body: JSON.stringify({
          nodeId,
          direction,
          ...(target === undefined
            ? {}
            : { targetSessionId: target.sessionId, position: target.position })
        })
      });
      return true;
    } catch (error) {
      options.notice(
        translate('generated.workbenchEntityService.unableToMoveThePinnedSession', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
      return false;
    } finally {
      loading.value = false;
    }
  }

  async function deleteSession(session: Session, onDeleted?: () => void): Promise<boolean> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    if (nodeId === undefined || options.canDeleteSession?.(session) === false) return false;
    const signal = sessionDialogSignal();
    try {
      await MarMessageBox.confirm(
        translate('generated.workbenchEntityService.confirmDeleteSession', {
          agent: runnerLabel(session.runner),
          title: options.sessionTitle(session)
        }),
        translate('generated.workbenchEntityService.deleteSession'),
        {
          type: 'danger',
          signal,
          confirmButtonText: translate('generated.workbenchEntityService.deleteSession2'),
          cancelButtonText: translate('generated.workbenchEntityService.cancel3'),
          submit: async () => {
            if (
              signal.aborted ||
              options.workspaceTarget.value?.nodeId !== nodeId ||
              options.canDeleteSession?.(session) === false
            )
              throw 'cancel';
            // A list action can delete a session that is not selected in either Composer pane.
            const slot = options.submissions.forTarget({
              kind: 'session',
              nodeId,
              workspaceId: session.workspaceId,
              sessionId: session.id
            });
            const finishSubmission = options.submissions
              .bind(() => slot)
              .begin(sessionSubmissionContext(session.id));
            if (finishSubmission === undefined) throw 'cancel';
            loading.value = true;
            try {
              await options.request(
                `/api/agent-sessions/${options.sessionPathId(session.id)}?nodeId=${encodeURIComponent(nodeId)}`,
                { method: 'DELETE' }
              );
              // The write can outlive the dialog deadline. Release only its original target.
              onDeleted?.();
            } finally {
              finishSubmission();
              loading.value = false;
            }
          },
          submitError: (error) =>
            translate('generated.workbenchEntityService.unableToDeleteTheSession', {
              value0: options.errorMessage(error)
            })
        }
      );
      if (signal.aborted) return false;
      options.notice(translate('generated.workbenchEntityService.sessionDeleted'), 'success');
      return true;
    } catch {
      return false;
    }
  }

  async function deleteNode(node: NodeSummary): Promise<boolean> {
    try {
      await MarMessageBox.confirm(
        translate('generated.workbenchEntityService.deletingDisconnectsItAndRemovesItsServer', {
          value0: options.nodeLabel(node)
        }),
        translate('generated.workbenchEntityService.deleteNode'),
        {
          type: 'danger',
          signal: dialogSignal(),
          confirmButtonText: translate('generated.workbenchEntityService.deleteNode2'),
          cancelButtonText: translate('generated.workbenchEntityService.cancel4'),
          submit: async () => {
            loading.value = true;
            try {
              const remove = () =>
                options.request(`/api/nodes/${encodeURIComponent(node.id)}`, { method: 'DELETE' });
              try {
                await remove();
              } catch (error) {
                if (errorCode(error) !== 'CSRF_INVALID') throw error;
                await options.renewCsrfToken();
                await remove();
              }
            } finally {
              loading.value = false;
            }
          },
          submitError: (error) =>
            translate('generated.workbenchEntityService.unableToDeleteTheNode', {
              value0: options.errorMessage(error)
            })
        }
      );
      options.notice(
        translate('generated.workbenchEntityService.nodeDeletedCreateANewRegistrationToken'),
        'success'
      );
      return true;
    } catch {
      return false;
    }
  }

  return {
    loading: readonly(loading),
    renameNode,
    renameSession,
    moveSessionToMain,
    setSessionPinned,
    movePinnedSession,
    deleteSession,
    deleteNode
  };
}
