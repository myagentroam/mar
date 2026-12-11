import { automationSessionRemovalAckSchema } from '@myagentroam/protocol';
import type { DatabaseSync } from 'node:sqlite';

type Removal = { receiptId: number; workspaceId: string; sessionId: string };

/** Delivers committed Session deletions over the existing control lifecycle, one at a time. */
export class AutomationSessionRemovals {
  #inFlight: number | undefined;

  constructor(
    private readonly database: () => DatabaseSync | undefined,
    private readonly send: (removal: Removal) => void
  ) {}

  flush(retry = false): void {
    if (this.#inFlight !== undefined && !retry) return;
    const removal = this.database()
      ?.prepare(
        'SELECT id AS receiptId, workspace_id AS workspaceId, session_id AS sessionId FROM automation_session_removals ORDER BY id LIMIT 1'
      )
      .get() as Removal | undefined;
    this.#inFlight = removal?.receiptId;
    if (removal !== undefined) this.send(removal);
  }

  acknowledge(payload: unknown): void {
    const parsed = automationSessionRemovalAckSchema.safeParse(payload);
    if (!parsed.success || parsed.data.receiptId !== this.#inFlight) return;
    this.database()
      ?.prepare('DELETE FROM automation_session_removals WHERE id=?')
      .run(this.#inFlight);
    this.#inFlight = undefined;
    this.flush();
  }
}
