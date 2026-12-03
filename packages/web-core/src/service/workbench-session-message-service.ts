import { createUuid } from '../util/uuid.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import { marIcon } from '@myagentroam/mar-ui/icons';
import type { ComposerReference } from '@myagentroam/protocol';
import type { WorkspaceTarget } from '../model/workbench.js';
import { getCurrentScope, type ComputedRef, type Ref } from 'vue';
import { MarMessageBox } from './message-box-service.js';
import type {
  AcceptedSessionMessage,
  AgentRun,
  ComposerDeliveryIntent,
  ComposerSkillToken,
  ComposerAttachment,
  RunnerCommand,
  Session,
  SessionMessageResult,
  Workspace
} from '../model/workbench.js';
import { translate } from './locale-preference-service.js';
import {
  hasUnavailableSkillToken,
  serializeComposerMessage
} from './composer-skill-token-service.js';
import { sessionSubmissionContext } from './workbench-submission-service.js';
import { errorCode } from '../util/api-error.js';
import type { DraftSettlement } from './session-draft-service.js';
import type { RecordComposerSend } from './composer-send-history-service.js';

export type MessageSubmissionSource = 'composer-message' | 'composer-command' | 'action';

interface CommandResult {
  readonly session?: Session;
  readonly run?: AgentRun;
}

interface RecoverableComposerInput {
  readonly target: WorkspaceTarget;
  readonly clientMessageId: string;
  readonly text: string;
  readonly skills: readonly ComposerSkillToken[];
  readonly references: readonly ComposerReference[] | undefined;
  discardedSessionId?: string;
}

export interface WorkbenchSessionMessageOptions {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly selectedWorkspace: ComputedRef<Workspace | undefined>;
  readonly selectedSession: ComputedRef<Session | undefined>;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly removeSessionExact: (session: Session) => void;
  readonly attachments: Ref<ComposerAttachment[]>;
  readonly attachmentsPending: ComputedRef<boolean>;
  readonly composerOpen: ComputedRef<boolean>;
  readonly draftOpen: Readonly<Ref<boolean>>;
  readonly draft?: {
    readonly restore: () => void;
    readonly create: (title: string) => Promise<Session | undefined>;
  };
  readonly selectedCommand: Ref<RunnerCommand | undefined>;
  readonly commandAvailable?: (command: RunnerCommand) => boolean;
  readonly submissionAvailable?: (source: MessageSubmissionSource) => boolean;
  readonly captureComposerSend?: (nodeId: string) => RecordComposerSend | undefined;
  readonly commandPickerOpen: Ref<boolean>;
  readonly deferredCommands: Ref<readonly { command: RunnerCommand; input: string }[]>;
  readonly fastEnabled: Ref<boolean>;
  readonly notice: MessageFeedback;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly stageDraftCommand: (command: RunnerCommand, input: string) => void;
  readonly executeCommand: (
    session: Session,
    command: RunnerCommand,
    input: string
  ) => Promise<CommandResult>;
  readonly sessionPathId: (sessionId: string) => string;
  readonly temporaryTitle: (content: string) => string;
  readonly consumeAttachments: (submitted: readonly ComposerAttachment[]) => void;
  readonly retainAttachments: (submitted: readonly ComposerAttachment[]) => () => void;
  readonly recoverDiscardedInput?: boolean;
  readonly captureDraft: () =>
    | {
        readonly input: Ref<string>;
        readonly skillTokens: Ref<readonly ComposerSkillToken[]>;
        readonly references?: Ref<readonly ComposerReference[]>;
        readonly persist: () => void;
        readonly retain?: () => DraftSettlement;
        readonly createdSession?: (session: Session) => void;
      }
    | undefined;
  readonly acceptMessage: (receipt: AcceptedSessionMessage) => void;
  readonly scrollToLatest: () => void;
  readonly errorMessage: (error: unknown) => string;
  readonly beginSubmission: (
    context?: string,
    onTimeout?: () => void
  ) => (() => boolean) | undefined;
}

/**
 * During URL session recovery, the Workspace list may still be loading. The session retains its
 * workspaceId, which is a safe fallback when sending a message to that existing session.
 */
export function resolveSessionWorkspaceId(
  selectedWorkspace: Workspace | undefined,
  session: Session
): string {
  return selectedWorkspace?.id ?? session.workspaceId;
}

/** Owns local submission and draft settlement; Watch supplies discard facts and the receipt port projects Session/Run state. */
export function createWorkbenchSessionMessageService(options: WorkbenchSessionMessageOptions) {
  const scope = getCurrentScope();
  const active = () => scope?.active !== false;
  let retryCandidate: { readonly signature: string; readonly clientMessageId: string } | undefined;
  // A reset can beat its HTTP receipt; a queued receipt must not evict the running input.
  let pendingRecovery: RecoverableComposerInput | undefined;
  let acceptedRecovery: RecoverableComposerInput | undefined;

  function restoreDiscardedInput(candidate: RecoverableComposerInput, sessionId: string) {
    acceptedRecovery = undefined;
    const target = options.workspaceTarget.value;
    if (
      !active() ||
      target?.nodeId !== candidate.target.nodeId ||
      target.workspaceId !== candidate.target.workspaceId ||
      !options.composerOpen.value ||
      options.selectedSessionId.value !== sessionId ||
      options.selectedCommand.value !== undefined ||
      options.attachments.value.length !== 0
    )
      return;
    const draft = options.captureDraft();
    if (
      draft === undefined ||
      draft.input.value !== '' ||
      draft.skillTokens.value.length !== 0 ||
      draft.references?.value.length
    )
      return;
    draft.input.value = candidate.text;
    draft.skillTokens.value = candidate.skills;
    if (draft.references !== undefined && candidate.references !== undefined)
      draft.references.value = candidate.references;
    draft.persist();
  }

  function discardedInput(target: WorkspaceTarget, sessionId: string, clientMessageId: string) {
    const matches = (
      candidate: RecoverableComposerInput | undefined
    ): candidate is RecoverableComposerInput =>
      candidate?.clientMessageId === clientMessageId &&
      candidate.target.nodeId === target.nodeId &&
      candidate.target.workspaceId === target.workspaceId;
    if (matches(acceptedRecovery)) restoreDiscardedInput(acceptedRecovery, sessionId);
    else if (matches(pendingRecovery)) pendingRecovery.discardedSessionId = sessionId;
  }

  const draftSignature = (
    nodeId: string,
    workspaceId: string,
    sessionId: string,
    content: string,
    intent: ComposerDeliveryIntent,
    attachments: readonly ComposerAttachment[]
  ) =>
    JSON.stringify([
      nodeId,
      workspaceId,
      sessionId,
      content,
      intent,
      attachments.map((attachment) => attachment.id)
    ]);

  async function send(
    deliveryIntent: ComposerDeliveryIntent = 'SEND',
    preserveDraft = false,
    contentOverride?: string,
    commandOverride?: { readonly command: RunnerCommand; readonly input: string },
    fromComposer = false
  ): Promise<void> {
    const source: MessageSubmissionSource = !fromComposer
      ? 'action'
      : options.selectedCommand.value === undefined
        ? 'composer-message'
        : 'composer-command';
    const target = options.workspaceTarget.value;
    if (
      !active() ||
      target === undefined ||
      !options.composerOpen.value ||
      options.submissionAvailable?.(source) === false
    )
      return;
    const { nodeId: submissionNodeId, workspaceId: submissionWorkspaceId } = target;
    const sameWorkspace = () =>
      options.workspaceTarget.value?.nodeId === submissionNodeId &&
      options.workspaceTarget.value?.workspaceId === submissionWorkspaceId;
    const capturedDraft = options.captureDraft();
    if (capturedDraft === undefined) return;
    const draftInput = capturedDraft.input;
    const draftSkills = capturedDraft.skillTokens;
    const draftReferences = capturedDraft.references;
    const originalInput = draftInput.value;
    const body = originalInput.trim();
    const titleBody = body;
    if (
      commandOverride === undefined &&
      contentOverride === undefined &&
      hasUnavailableSkillToken(draftSkills.value)
    ) {
      options.notice(translate('composer.skillUnavailable'), 'warning');
      return;
    }
    let content: string;
    try {
      content =
        commandOverride?.input ??
        contentOverride ??
        serializeComposerMessage(draftSkills.value, draftInput.value, draftReferences?.value);
    } catch (error) {
      options.notice(
        translate('generated.workbenchSessionMessageService.unableToSendTheMessage', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
      return;
    }
    const command =
      commandOverride?.command ??
      (contentOverride === undefined ? options.selectedCommand.value : undefined);
    const recordComposerSend =
      fromComposer && command === undefined && body !== ''
        ? options.captureComposerSend?.(submissionNodeId)
        : undefined;
    if (command !== undefined && options.commandAvailable?.(command) === false) return;
    if (command === undefined && content.length === 0 && options.attachments.value.length === 0)
      return;
    if (
      options.attachmentsPending.value &&
      command === undefined &&
      contentOverride === undefined
    ) {
      options.notice(
        translate(
          'generated.workbenchSessionMessageService.attachmentsAreStillUploadingOrFailedWait'
        ),
        'warning'
      );
      return;
    }
    const draftSession =
      options.draftOpen.value || options.selectedSessionId.value?.startsWith('draft:') === true;
    const commandInput =
      commandOverride?.input ??
      (preserveDraft && command !== undefined ? `/${command.id}` : content);
    if (
      draftSession &&
      command !== undefined &&
      !(command.id === 'fast' && command.runner === 'codex')
    ) {
      if (
        command.interaction === 'IMMEDIATE_ACTION' ||
        command.interaction === 'DESTRUCTIVE_ACTION'
      ) {
        options.notice(
          translate('generated.workbenchSessionMessageService.sendARegularMessageToCreateThe'),
          'warning'
        );
        return;
      }
      options.stageDraftCommand(command, commandInput);
      if (!preserveDraft) {
        draftInput.value = '';
        capturedDraft.persist();
      }
      if (commandOverride === undefined) {
        options.selectedCommand.value = undefined;
        options.commandPickerOpen.value = false;
      }
      return;
    }
    if (command?.interaction === 'DESTRUCTIVE_ACTION') {
      const confirmedSessionId = options.selectedSessionId.value;
      try {
        await MarMessageBox.confirm(
          translate('generated.workbenchSessionMessageService.clearSessionConfirmation'),
          translate('generated.workbenchSessionMessageService.clearSession'),
          {
            icon: marIcon('warning'),
            type: 'warning',
            confirmButtonText: translate(
              'generated.workbenchSessionMessageService.confirmClearSession'
            ),
            cancelButtonText: translate(
              'generated.workbenchSessionMessageService.cancelClearSession'
            ),
            confirmButtonType: 'danger'
          }
        );
      } catch {
        return;
      }
      if (
        confirmedSessionId === undefined ||
        !sameWorkspace() ||
        options.selectedSessionId.value !== confirmedSessionId ||
        options.submissionAvailable?.(source) === false ||
        options.commandAvailable?.(command) === false
      )
        return;
    }

    const outgoing = contentOverride === undefined ? [...options.attachments.value] : [];
    const submittedSkillTokens = draftSkills.value;
    const submittedReferences = draftReferences?.value;
    const selectedWorkspace = options.selectedWorkspace.value;
    let startedDraft = false;
    let submittedSession: Session | undefined;
    let submittedProvisional: Session | undefined;
    let attemptedRetryCandidate:
      { readonly signature: string; readonly clientMessageId: string } | undefined;
    const submissionSessionId = options.selectedSessionId.value;
    const finishSubmission = options.beginSubmission(
      sessionSubmissionContext(submissionSessionId),
      () => {
        if (
          active() &&
          options.workspaceTarget.value?.nodeId === submissionNodeId &&
          options.workspaceTarget.value?.workspaceId === submissionWorkspaceId &&
          options.selectedSessionId.value === (submittedSession?.id ?? submissionSessionId)
        )
          options.notice(translate('workbench.submissionTimedOut'), 'warning');
      }
    );
    if (finishSubmission === undefined) return;
    const settlement = capturedDraft.retain?.();
    const settleDraft = (change: () => void) => {
      if (settlement !== undefined) settlement.settle(change);
      else {
        change();
        capturedDraft.persist();
      }
    };
    const releaseAttachments = options.retainAttachments(command === undefined ? outgoing : []);
    let completedInSubmissionWindow = false;
    let recoveryCandidate: RecoverableComposerInput | undefined;
    try {
      if (command?.id === 'fast' && command.runner === 'codex') {
        const result = await options.request<{ enabled: boolean }>('/api/runner-commands', {
          method: 'POST',
          body: JSON.stringify({
            nodeId: submissionNodeId,
            runner: 'codex',
            commandId: 'fast',
            input: `/fast ${options.fastEnabled.value ? 'off' : 'on'}`
          })
        });
        if (
          finishSubmission() &&
          sameWorkspace() &&
          options.selectedSessionId.value === submissionSessionId
        ) {
          options.fastEnabled.value = result.enabled;
          if (
            !preserveDraft &&
            draftInput.value === originalInput &&
            originalInput.trim() === content
          ) {
            settleDraft(() => {
              draftInput.value = '';
            });
          }
          if (commandOverride === undefined) {
            options.selectedCommand.value = undefined;
            options.commandPickerOpen.value = false;
          }
        }
        return;
      }
      const createdDraft = draftSession;
      startedDraft = createdDraft;
      const session = options.draftOpen.value
        ? await options.draft?.create(options.temporaryTitle(titleBody))
        : options.selectedSession.value;
      if (!active()) return;
      if (session === undefined) throw new Error('SESSION_NOT_FOUND');
      submittedSession = session;
      if (createdDraft && session.id.startsWith('draft:'))
        submittedProvisional = options.sessions.value.find(
          (item) => item.id === session.id && item.workspaceId === session.workspaceId
        );
      if (command !== undefined) {
        await options.executeCommand(session, command, commandInput);
        if (finishSubmission()) {
          if (
            !preserveDraft &&
            draftInput.value === originalInput &&
            originalInput.trim() === content
          ) {
            settleDraft(() => {
              draftInput.value = '';
            });
          }
          if (
            commandOverride === undefined &&
            sameWorkspace() &&
            options.selectedSessionId.value === session.id
          ) {
            options.selectedCommand.value = undefined;
            options.commandPickerOpen.value = false;
          }
        }
        return;
      }
      if (createdDraft && selectedWorkspace === undefined)
        throw new Error(
          translate(
            'generated.workbenchSessionMessageService.selectAWorkspaceBeforeSendingAMessage'
          )
        );
      const workspaceId = resolveSessionWorkspaceId(selectedWorkspace, session);
      const signature = draftSignature(
        submissionNodeId,
        workspaceId,
        session.id,
        content,
        deliveryIntent,
        outgoing
      );
      if (retryCandidate?.signature !== signature) retryCandidate = undefined;
      const clientMessageId = retryCandidate?.clientMessageId ?? createUuid();
      attemptedRetryCandidate = { signature, clientMessageId };
      retryCandidate = attemptedRetryCandidate;
      if (
        fromComposer &&
        !preserveDraft &&
        session.runner === 'mar-agent' &&
        options.recoverDiscardedInput === true
      ) {
        recoveryCandidate = {
          target,
          clientMessageId,
          text: originalInput,
          skills: submittedSkillTokens,
          references: submittedReferences
        };
        pendingRecovery = recoveryCandidate;
      }
      options.scrollToLatest();
      const result = await options.request<SessionMessageResult>(
        createdDraft
          ? '/api/agent-sessions/start'
          : `/api/agent-sessions/${options.sessionPathId(session.id)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            nodeId: submissionNodeId,
            ...(createdDraft
              ? {
                  workspaceId,
                  runner: session.runner,
                  cwd: selectedWorkspace!.path,
                  modelId: session.modelId,
                  effort: session.effort,
                  access: session.access,
                  ...(session.runnerTitle ? { title: session.runnerTitle } : {}),
                  deferredCommands: options.deferredCommands.value.map((deferred) => ({
                    commandId: deferred.command.id,
                    input: deferred.input
                  }))
                }
              : {
                  workspaceId,
                  ...(session.runner === 'mar-agent' ? { modelId: session.modelId } : {})
                }),
            clientMessageId,
            content,
            deliveryIntent,
            computerUse: session.runner === 'mar-agent',
            attachmentIds: outgoing.map((attachment) => attachment.id)
          })
        }
      );
      if (!active()) return;
      recordComposerSend?.(
        { nodeId: submissionNodeId, workspaceId, sessionId: result.session.id },
        clientMessageId,
        originalInput
      );
      options.consumeAttachments(outgoing);
      if (createdDraft) capturedDraft.createdSession?.(result.session);
      if (retryCandidate === attemptedRetryCandidate) retryCandidate = undefined;
      if (createdDraft && sameWorkspace() && options.selectedSessionId.value === session.id)
        options.deferredCommands.value = [];
      options.acceptMessage({
        target,
        session,
        createdDraft,
        result
      });
      completedInSubmissionWindow = finishSubmission();
      if (
        contentOverride === undefined &&
        draftInput.value === originalInput &&
        draftSkills.value === submittedSkillTokens &&
        draftReferences?.value === submittedReferences
      ) {
        settleDraft(() => {
          draftInput.value = '';
          draftSkills.value = [];
          if (draftReferences !== undefined) draftReferences.value = [];
        });
      }
      if (recoveryCandidate !== undefined && pendingRecovery === recoveryCandidate) {
        pendingRecovery = undefined;
        if (
          result.run !== undefined &&
          result.queueItemId === undefined &&
          (result.delivery === undefined || result.delivery === 'STARTED')
        ) {
          acceptedRecovery = recoveryCandidate;
          // The Watch may already use the native Session ID promoted after the receipt.
          if (recoveryCandidate.discardedSessionId !== undefined)
            restoreDiscardedInput(recoveryCandidate, recoveryCandidate.discardedSessionId);
        }
      }
    } catch (error) {
      if (pendingRecovery === recoveryCandidate) pendingRecovery = undefined;
      if (!active()) return;
      if (retryCandidate === attemptedRetryCandidate && errorCode(error) !== undefined)
        retryCandidate = undefined;
      completedInSubmissionWindow = finishSubmission();
      if (startedDraft && completedInSubmissionWindow) {
        const provisionalStillCurrent =
          submittedProvisional !== undefined &&
          options.sessions.value.includes(submittedProvisional);
        if (sameWorkspace() && provisionalStillCurrent && submittedProvisional !== undefined)
          options.removeSessionExact(submittedProvisional);
        if (
          sameWorkspace() &&
          provisionalStillCurrent &&
          options.selectedSessionId.value === submittedSession?.id
        ) {
          options.draft?.restore();
        }
      }
      if (completedInSubmissionWindow)
        options.notice(
          translate('generated.workbenchSessionMessageService.unableToSendTheMessage', {
            value0: options.errorMessage(error)
          }),
          'error',
          error
        );
    } finally {
      settlement?.release();
      releaseAttachments();
      finishSubmission();
    }
  }

  return {
    discardedInput,
    send: (
      intent?: ComposerDeliveryIntent,
      preserveDraft?: boolean,
      contentOverride?: string,
      commandOverride?: { readonly command: RunnerCommand; readonly input: string }
    ) => send(intent, preserveDraft, contentOverride, commandOverride),
    sendFromComposer: (intent?: ComposerDeliveryIntent) =>
      send(intent, false, undefined, undefined, true)
  };
}
