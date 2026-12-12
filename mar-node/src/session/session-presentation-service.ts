import type {
  NodeCapabilities,
  SessionActivityState,
  RunnerCommandState
} from '@myagentroam/protocol';
import type { RunnerSessionControl } from '../runner/contracts.js';
import type { NativeSessionRecord, NodeAgentSession } from './contracts.js';
import type { NodeDatabase } from '../database.js';
import type { NodeRuntimeState } from '../runtime-state.js';
import type { CommandStateStore } from '../runner-command-engine.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';

export type PresentedSession = NodeAgentSession & {
  readonly sessionGroup: import('@myagentroam/protocol').SessionGroup;
  readonly control: RunnerSessionControl;
  readonly activity: SessionActivityState;
  readonly runtime: {
    readonly level: RunnerSessionControl['level'];
    readonly capabilities: readonly string[];
    readonly reasonCode: string | null;
  };
  readonly commandStates: readonly RunnerCommandState[];
};

interface SessionPresentationServiceOptions {
  readonly database: () => NodeDatabase | undefined;
  readonly runtime: NodeRuntimeState;
  readonly commands: CommandStateStore;
  readonly runners: RunnerRegistry;
  readonly capabilities: () => NodeCapabilities;
  readonly hasActiveRun: (session: NodeAgentSession) => boolean;
  readonly projectionForNative: (session: NodeAgentSession) => NodeAgentSession | undefined;
  readonly cachedNativeActivityAt: (session: NodeAgentSession) => number;
}

/** Projects current ownership and observed native activity for every Session consumer.
 * Borrows Runtime and the native cache; presentation never discovers or reads history.
 */
export class SessionPresentationService {
  constructor(private readonly options: SessionPresentationServiceOptions) {}

  /** Resolve catalog fields without computing commands or Runner capabilities for search hits. */
  catalogEntry(
    session: NodeAgentSession,
    records?: ReadonlyMap<string, NativeSessionRecord>
  ): NodeAgentSession {
    // Observers can retain pre-activation objects; Runtime owns current Session state.
    const current = this.options.runtime.getAgentSession(session.id);
    if (current !== undefined)
      session = {
        ...session,
        ...current,
        lastActivityAt: latestSessionActivityAt(current.lastActivityAt, session.lastActivityAt)
      };
    session = {
      ...session,
      lastActivityAt: latestSessionActivityAt(
        session.lastActivityAt,
        this.options.cachedNativeActivityAt(session)
      )
    };
    if (session.externalSessionId !== null) {
      const record = records?.get(session.externalSessionId);
      const metadata =
        records === undefined
          ? this.options
              .database()
              ?.getNativeSessionMetadata(
                session.runner,
                session.externalSessionId,
                session.workspaceId
              )
          : record?.workspaceId === session.workspaceId && record.runner === session.runner
            ? record.metadata
            : undefined;
      if (metadata !== undefined)
        session = {
          ...session,
          sessionPrompt: metadata.sessionPrompt ?? null,
          parentSessionId: metadata.parentSessionId ?? null,
          pinnedAt: metadata.pinnedAt,
          pinOrder: metadata.pinOrder
        };
    }
    return session;
  }

  present(
    input: NodeAgentSession,
    records?: ReadonlyMap<string, NativeSessionRecord>
  ): PresentedSession {
    const session = this.catalogEntry(input, records);
    const database = this.options.database();
    const presentation = this.options.runners
      .require(session.runner)
      .presentSession(session, this.options.capabilities(), {
        hasActiveRun: this.options.hasActiveRun(session),
        commandStates: this.options.commands.list(session.id)
      });
    return {
      ...session,
      parentSessionId: session.parentSessionId ?? null,
      sessionGroup: sessionGroup(session),
      ...presentation,
      runtime: {
        ...presentation.runtime,
        capabilities:
          session.externalSessionId !== null && database !== undefined
            ? [...presentation.runtime.capabilities, 'session.prompt']
            : presentation.runtime.capabilities
      }
    };
  }

  presentDiscovered(sessions: readonly NodeAgentSession[]): readonly PresentedSession[] {
    return sessions.map((session) => {
      const projected = this.options.projectionForNative(session);
      if (projected === undefined) return this.present(session);
      const synchronized =
        session.runnerTitle === null
          ? projected
          : session.titleSource === 'AUTO'
            ? this.options.runtime.setTemporaryTitleIfMissing(projected.id, session.runnerTitle)
            : this.options.runtime.setRunnerTitleFromNative(projected.id, session.runnerTitle);
      return this.present({
        ...synchronized,
        lastActivityAt: latestSessionActivityAt(synchronized.lastActivityAt, session.lastActivityAt)
      });
    });
  }
}

export function sessionGroup(
  session: Pick<NodeAgentSession, 'parentSessionId'>
): import('@myagentroam/protocol').SessionGroup {
  return session.parentSessionId ? 'CHILD' : 'MAIN';
}

export function latestSessionActivityAt(current: number, discovered: number): number {
  const known = [current, discovered].filter((value) => Number.isFinite(value) && value > 0);
  return known.length === 0 ? 0 : Math.max(...known);
}
