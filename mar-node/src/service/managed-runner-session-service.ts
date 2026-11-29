import type { NodeRuntimeState } from '../runtime-state.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';
import type { NodeAgentSession } from '../session/contracts.js';

/** Owns managed native-session identity and best-effort native title refresh. */
export class ManagedRunnerSessionService {
  constructor(
    private readonly runtime: NodeRuntimeState,
    private readonly runners: RunnerRegistry,
    private readonly emitSession: (session: NodeAgentSession) => void
  ) {}

  remember(nativeSessionId: string, sessionId: string): void {
    const session = this.runtime.getAgentSession(sessionId);
    if (session === undefined || session.nativeControl !== 'MAR_MANAGED') return;
    this.runners.require(session.runner).rememberManagedNative(session, nativeSessionId);
  }

  async refreshTitle(sessionId: string, externalSessionId: string, cwd: string): Promise<boolean> {
    try {
      const session = this.runtime.getAgentSession(sessionId);
      if (session === undefined || session.nativeControl !== 'MAR_MANAGED') return false;
      if (session.customTitle !== null) return true;
      const title = await this.runners
        .require(session.runner)
        .readManagedRunnerTitle({ ...session, cwd }, externalSessionId);
      if (title === undefined) return false;
      const updated = this.runtime.setRunnerTitleFromNative(session.id, title);
      if (
        updated.runnerTitle !== session.runnerTitle ||
        updated.titleSource !== session.titleSource
      )
        this.emitSession(updated);
      return true;
    } catch {
      // Native history is best effort; only report failure so callers may refresh at Run end.
      return false;
    }
  }
}
