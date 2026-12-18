import type { Ref } from 'vue';
import type {
  AcceptedSessionMessage,
  AgentRun,
  Session,
  WorkspaceTarget
} from '../model/workbench.js';
import { isTerminalRunStatus } from '../util/run-state.js';
import type { createRunService } from './run-service.js';

/** Routes acknowledged Session/Run facts through their existing owners; holds no projection state. */
export function createWorkbenchMessageReceiptProjection(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly selectedSession: Readonly<Ref<Session | undefined>>;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly replaceSession: (previousId: string, next: Session) => void;
  readonly runProjection: Pick<
    ReturnType<typeof createRunService>,
    'acceptRun' | 'canAcceptRunReceipt'
  >;
  readonly migrateSessionCache?: (
    nodeId: string,
    workspaceId: string,
    previousId: string,
    nextId: string,
    session: Session
  ) => boolean;
  readonly openRun: (runId: string) => void;
  readonly cacheAcknowledgedRun?: (
    nodeId: string,
    submittedSession: Session,
    run: AgentRun
  ) => void;
  readonly beginSessionWatch: (sessionId: string) => void;
  readonly following: Readonly<Ref<boolean>>;
  readonly scrollToLatestAfterLayout: () => Promise<void>;
}) {
  return ({ target, session, createdDraft, result }: AcceptedSessionMessage): void => {
    const isSelectedWorkspace = () => {
      const selected = options.workspaceTarget.value;
      return selected?.nodeId === target.nodeId && selected.workspaceId === target.workspaceId;
    };
    const workspaceStillSelected = isSelectedWorkspace();
    const identityChanged = session.id !== result.session.id;
    // Only a direct start returns the Run created by this submission. Queued
    // submissions can return the previous active Run even when promoted immediately.
    const run =
      result.run !== undefined &&
      result.queueItemId === undefined &&
      (result.delivery === undefined || result.delivery === 'STARTED')
        ? { ...result.run, sessionId: result.run.sessionId ?? result.session.id }
        : undefined;
    const runSettled = run !== undefined && !options.runProjection.canAcceptRunReceipt(run);
    const findSession = (id: string) => {
      const selected = options.selectedSession.value;
      if (selected?.id === id && selected.workspaceId === session.workspaceId) return selected;
      return options.sessions.value.find(
        (item) => item.id === id && item.workspaceId === session.workspaceId
      );
    };
    const currentSession = findSession(session.id);
    const observedDestination =
      workspaceStillSelected && identityChanged ? findSession(result.session.id) : undefined;
    // A receipt settles the submission independently of projection. If Watch or discovery
    // superseded the source or already resolved the destination, do not replay its Session/Run.
    const projectReceipt =
      observedDestination === undefined &&
      (createdDraft ||
        identityChanged ||
        (!runSettled && (!workspaceStillSelected || currentSession === session)));
    const cacheHadDestination =
      identityChanged &&
      options.migrateSessionCache?.(
        target.nodeId,
        session.workspaceId,
        session.id,
        result.session.id,
        observedDestination ?? result.session
      );
    if (observedDestination !== undefined) {
      // Finish the source identity even if the user has since selected a different Session.
      if (currentSession !== undefined) options.replaceSession(session.id, observedDestination);
    } else if (projectReceipt && workspaceStillSelected)
      options.replaceSession(session.id, result.session);
    // The identity handoff can trigger a synchronous selection change. Use the resulting
    // selection for surface-local effects, never the one observed before the handoff.
    const selected = isSelectedWorkspace() && options.selectedSessionId.value === result.session.id;
    if (createdDraft && selected) options.beginSessionWatch(result.session.id);
    if (!projectReceipt || runSettled || run === undefined) return;
    if (selected) {
      const latest = options.runProjection.acceptRun(run);
      if (!isTerminalRunStatus(latest.status)) options.openRun(run.id);
      // Submission already requested the tail. A receipt must respect a later scroll away.
      if (options.following.value) void options.scrollToLatestAfterLayout();
    } else if (!cacheHadDestination) {
      options.cacheAcknowledgedRun?.(target.nodeId, session, {
        ...run,
        workspaceId: run.workspaceId ?? session.workspaceId
      });
    }
  };
}
