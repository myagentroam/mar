import { useMessageBoxSignal } from './message-box-lifetime.js';
import { createUuid } from '../util/uuid.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import type { ComposerReference, SessionHistoryPruneResult } from '@myagentroam/protocol';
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
import { currentLocale, translate } from './locale-preference-service.js';
import {
  hasUnavailableSkillToken,
  serializeComposerMessage
} from './composer-skill-token-service.js';
import { sessionSubmissionContext } from './workbench-submission-service.js';
import { ApiError, errorCode } from '../util/api-error.js';
import type { DraftSettlement } from './session-draft-service.js';
import type { RecordComposerSend } from './composer-send-history-service.js';

function historySize(bytes: number, number: Intl.NumberFormat): string {
  let size = bytes;
  for (const unit of ['B', 'KiB', 'MiB', 'GiB']) {
    if (size < 1024) return `${number.format(size)} ${unit}`;
    size /= 1024;
  }
  return `${number.format(size)} TiB`;
}

function pruneMessage(prune: SessionHistoryPruneResult): string {
  const number = new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 1 });
  const before = historySize(prune.previousBytes, number);
  if (prune.pruned)
    return translate('generated.workbenchSessionMessageService.pruneCompleted', {
      before,
      after: historySize(prune.retainedBytes, number),
      count: number.format(prune.removedResourceCount)
    });
  if (prune.reason === 'below_threshold')
    return translate('generated.workbenchSessionMessageService.pruneBelowThreshold', { before });
  if (prune.reason === 'no_eligible_boundary')
    return translate('generated.workbenchSessionMessageService.pruneNoEligibleBoundary', {
      before
    });
  return translate('generated.workbenchSessionMessageService.pruneSkipped', { before });
}

export type MessageSubmissionSource = 'composer-message' | 'composer-command' | 'action';

interface CommandResult {
  readonly session?: Session;
  readonly run?: AgentRun;
  readonly prune?: SessionHistoryPruneResult;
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
  readonly captureDraft: () =>
    | {
        readonly input: Ref<string>;
        readonly skillTokens: Ref<readonly ComposerSkillToken[]>;
        readonly references?: Ref<readonly ComposerReference[]>;
        readonly persist: () => void;
        readonly retain?: () => DraftSettlement;
        readonly submissionSlot?: object;
        readonly createdSession?: (session: Session) => void;
      }
    | undefined;
  readonly acceptMessage: (receipt: AcceptedSessionMessage) => void;
  readonly captureAcceptedAction?: () => (() => void) | undefined;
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

interface MessageSendReceipt {
  readonly signature: string;
  readonly clientMessageId: string;
  settled: boolean;
  finishLatestSubmission: () => boolean;
}

/** Captures and settles user submissions; the supplied receipt port owns Session/Run projection. */
export function createWorkbenchSessionMessageService(options: WorkbenchSessionMessageOptions) {
  const dialogSignal = useMessageBoxSignal(
    () => options.workspaceTarget.value,
    () => options.selectedSessionId.value
  );
  const scope = getCurrentScope();
  const active = () => scope?.active !== false;
  const retryCandidates = new WeakMap<object, MessageSendReceipt>();
  const singleTargetSlot = {};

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
    // A pane can send to several targets; its submission slot survives switching and retires with its owner.
    const submissionSlot = capturedDraft.submissionSlot ?? singleTargetSlot;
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
    if (command?.id === 'prune' || command?.interaction === 'DESTRUCTIVE_ACTION') {
      const pruning = command.id === 'prune';
      const signal = dialogSignal();
      const confirmedSessionId = options.selectedSessionId.value;
      try {
        await MarMessageBox.confirm(
          translate(
            pruning
              ? 'generated.workbenchSessionMessageService.pruneSessionConfirmation'
              : 'generated.workbenchSessionMessageService.clearSessionConfirmation'
          ),
          translate(
            pruning
              ? 'generated.workbenchSessionMessageService.pruneSession'
              : 'generated.workbenchSessionMessageService.clearSession'
          ),
          {
            ...(pruning ? {} : { type: 'danger' as const }),
            signal,
            confirmButtonText: translate(
              pruning
                ? 'generated.workbenchSessionMessageService.confirmPruneSession'
                : 'generated.workbenchSessionMessageService.confirmClearSession'
            ),
            cancelButtonText: translate(
              'generated.workbenchSessionMessageService.cancelClearSession'
            )
          }
        );
      } catch {
        return;
      }
      if (
        signal.aborted ||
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
    let retryingUnsettledSend = false;
    let receipt: MessageSendReceipt | undefined;
    let requestOutcome: 'unconfirmed' | 'cancelled' | undefined;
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
        const result = await options.executeCommand(session, command, commandInput);
        if (command.id === 'prune' && result.prune !== undefined) {
          options.notice(pruneMessage(result.prune), result.prune.pruned ? 'success' : 'info');
        }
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
      const previous = retryCandidates.get(submissionSlot);
      const retryCandidate = previous?.signature === signature ? previous : undefined;
      retryingUnsettledSend = retryCandidate !== undefined;
      const candidate = retryCandidate ?? {
        signature,
        clientMessageId: createUuid(),
        settled: false,
        finishLatestSubmission: finishSubmission
      };
      const { clientMessageId } = candidate;
      const path = createdDraft
        ? '/api/agent-sessions/start'
        : `/api/agent-sessions/${options.sessionPathId(session.id)}/messages`;
      const requestBody = JSON.stringify({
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
      });
      const acceptedAction = options.captureAcceptedAction?.();
      options.scrollToLatest();
      const request = options.request<SessionMessageResult>(path, {
        method: 'POST',
        body: requestBody
      });
      receipt = candidate;
      receipt.finishLatestSubmission = finishSubmission;
      retryCandidates.set(submissionSlot, receipt);
      const result = await request.catch((error: unknown) => {
        const code = errorCode(error);
        // Only the message request can report a cancellation or an uncertain receipt.
        if (code === 'MESSAGE_SEND_CANCELLED') requestOutcome = 'cancelled';
        else if (
          code === 'MESSAGE_INPUT_NOT_CONFIRMED' ||
          code === 'NODE_REQUEST_TIMEOUT' ||
          code === 'NETWORK_UNAVAILABLE' ||
          code === 'REQUEST_FAILED_502' ||
          code === 'REQUEST_FAILED_503' ||
          code === 'REQUEST_FAILED_504' ||
          error instanceof SyntaxError ||
          error instanceof TypeError
        )
          requestOutcome = 'unconfirmed';
        throw error;
      });
      if (!active() || receipt.settled) return;
      // A 2xx without a usable Session identity cannot settle or project the send.
      if (typeof result?.session?.id !== 'string' || result.session.id.length === 0) {
        requestOutcome = 'unconfirmed';
        throw new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The response has no session ID.');
      }
      // Any attempt may confirm the send. Settle the shared receipt, not each HTTP reply.
      receipt.settled = true;
      if (retryCandidates.get(submissionSlot) === receipt) retryCandidates.delete(submissionSlot);
      recordComposerSend?.(
        { nodeId: submissionNodeId, workspaceId, sessionId: result.session.id },
        clientMessageId,
        originalInput
      );
      options.consumeAttachments(outgoing);
      if (createdDraft) capturedDraft.createdSession?.(result.session);
      if (createdDraft && sameWorkspace() && options.selectedSessionId.value === session.id)
        options.deferredCommands.value = [];
      options.acceptMessage({
        target,
        session,
        createdDraft,
        result
      });
      acceptedAction?.();
      receipt.finishLatestSubmission();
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
    } catch (error) {
      if (!active() || receipt?.settled) return;
      const requestUnconfirmed = requestOutcome === 'unconfirmed';
      const cancelled = requestOutcome === 'cancelled';
      // A failed retry does not settle an earlier attempt. Only a cancellation receipt
      // for the same message confirms that it was stopped before being saved.
      const keepSendIdentity = requestUnconfirmed || (retryingUnsettledSend && !cancelled);
      const ownsReceipt = receipt !== undefined && retryCandidates.get(submissionSlot) === receipt;
      const currentAttempt = ownsReceipt && receipt?.finishLatestSubmission === finishSubmission;
      if ((cancelled && ownsReceipt) || (currentAttempt && !keepSendIdentity && errorCode(error)))
        retryCandidates.delete(submissionSlot);
      if (cancelled && receipt !== undefined) {
        receipt.settled = true;
        receipt.finishLatestSubmission();
        // A stopped admission may already have transferred the one-use uploads to the Run.
        options.consumeAttachments(outgoing);
      }
      const completedInSubmissionWindow = finishSubmission();
      // Keep the provisional identity while the start is uncertain so a retry uses the same ID.
      if (
        startedDraft &&
        !keepSendIdentity &&
        (completedInSubmissionWindow || currentAttempt || (cancelled && ownsReceipt))
      ) {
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
      if (completedInSubmissionWindow && !cancelled)
        options.notice(
          requestUnconfirmed
            ? translate('errors.MESSAGE_INPUT_NOT_CONFIRMED')
            : translate('generated.workbenchSessionMessageService.unableToSendTheMessage', {
                value0: options.errorMessage(error)
              }),
          requestUnconfirmed ? 'warning' : 'error',
          error
        );
    } finally {
      settlement?.release();
      releaseAttachments();
      finishSubmission();
    }
  }

  return {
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
