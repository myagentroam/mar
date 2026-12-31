import type { DatabaseSync } from 'node:sqlite';
import type { DelegatedWork, WorkApprovalRegistration } from '@myagentroam/protocol';
import { randomUUID, createHash } from 'node:crypto';
import { nodeLog } from '../operational.js';

type Target = { workspaceId: string; sessionId: string; clientMessageId: string };
type Binding = NonNullable<DelegatedWork['binding']>;
type Signal = { notifyId: string };
type Approval = Pick<WorkApprovalRegistration, 'runId' | 'approvalId' | 'expiresAt'>;
export type WorkTransport = (
  type: 'work.signal' | 'work.approval.register',
  payload: Signal | WorkApprovalRegistration
) => Promise<unknown>;

/** Only the owning input can settle a binding. A separate row per listener survives reconnects. */
export class WorkSignals {
  private sending?: Promise<void>;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private rescan = false;
  constructor(
    private readonly database: () => DatabaseSync | undefined,
    private readonly send: WorkTransport,
    private readonly approvalUndelivered?: (
      runId: string,
      approvalId: string,
      itemId: string
    ) => void
  ) {}
  private put(
    target: Target,
    id: string,
    expiresAt: number,
    kind: string,
    context: unknown,
    ready = false
  ) {
    const db = this.database();
    if (!db) throw new Error('NODE_DATABASE_UNAVAILABLE');
    db.prepare(
      'INSERT OR IGNORE INTO work_signals(id,workspace,session,input,kind,context,expires,ready) VALUES(?,?,?,?,?,?,?,?)'
    ).run(
      id,
      target.workspaceId,
      target.sessionId,
      target.clientMessageId,
      kind,
      JSON.stringify(context),
      expiresAt,
      Number(ready)
    );
  }
  bind(target: Target, binding: Binding) {
    this.put(target, binding.notifyId, binding.expiresAt, 'completion', {});
  }
  delegate(target: Target, work: DelegatedWork, content: string) {
    const id = randomUUID();
    this.put(target, id, Date.now() + 86400000, 'origin', {
      origin: work.origin,
      digest: digest(content)
    });
    if (work.binding) this.bind(target, work.binding);
    return () => {
      this.remove(id);
      if (work.binding) this.remove(work.binding.notifyId);
    };
  }
  remove(id: string) {
    this.database()?.prepare('DELETE FROM work_signals WHERE id=?').run(id);
  }
  promote(previous: string, next: string) {
    this.database()
      ?.prepare('UPDATE work_signals SET session=? WHERE session=?')
      .run(next, previous);
  }
  edited(target: Target) {
    return !!this.database()
      ?.prepare(
        "SELECT 1 FROM work_signals WHERE workspace=? AND session=? AND input=? AND expires>? AND kind='edited'"
      )
      .get(target.workspaceId, target.sessionId, target.clientMessageId, Date.now());
  }
  observe(target: Target, event: 'terminal' | Approval, content?: string) {
    const db = this.database();
    if (!db) return false;
    const args = [target.workspaceId, target.sessionId, target.clientMessageId, Date.now()];
    const where = 'workspace=? AND session=? AND input=? AND expires>?';
    const rows = db
      .prepare(
        `SELECT id,kind,context FROM work_signals WHERE ${where} AND ready=0 AND kind<>'edited'`
      )
      .all(...args);
    if (!rows.length) return false;
    const origin = rows.find((row) => row.kind === 'origin');
    const saved = origin ? JSON.parse(String(origin.context)) : undefined;
    if (event === 'terminal') {
      db.prepare(`UPDATE work_signals SET ready=1 WHERE ${where} AND kind='completion'`).run(
        ...args
      );
      if (origin) {
        if (content !== undefined && saved.digest !== digest(content))
          db.prepare("UPDATE work_signals SET kind='edited',context='{}' WHERE id=?").run(
            String(origin.id)
          );
        else this.remove(String(origin.id));
      }
    } else if (origin) {
      // Workspace watches request settlement only. Normal approval notifications remain live.
      if (saved.origin.sourceWorkspace) return false;
      if (content === undefined || digest(content) !== saved.digest) return false;
      this.put(
        target,
        randomUUID(),
        event.expiresAt,
        'approval',
        { origin: saved.origin, ...event },
        true
      );
    }
    this.rescan = true;
    void this.flush();
    return !!origin && !saved.origin.sourceWorkspace;
  }
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.sending) return this.sending;
    // Publish the in-flight promise before inspecting the queue, even on an empty pass.
    this.sending = Promise.resolve().then(() => this.drain());
    return this.sending;
  }
  private async drain() {
    clearTimeout(this.timer);
    try {
      if (this.closed) return;
      const db = this.database();
      if (!db) return;
      this.rescan = false;
      const failed = new Set<string>();
      db.prepare('DELETE FROM work_signals WHERE expires<=?').run(Date.now());
      let after = 0;
      while (!this.closed) {
        const row = db
          .prepare(
            'SELECT rowid,* FROM work_signals WHERE ready=1 AND expires>? AND rowid>? ORDER BY rowid LIMIT 1'
          )
          .get(Date.now(), after);
        if (!row) {
          // An older listener may have settled behind the cursor during a network await.
          if (!this.rescan) break;
          this.rescan = false;
          after = 0;
          continue;
        }
        let id = String(row.id);
        after = Number(row.rowid);
        if (failed.has(id)) continue;
        const approval = JSON.parse(String(row.context)) as Partial<Approval>;
        const warn = () => {
          if (!this.closed && approval.runId && approval.approvalId)
            this.approvalUndelivered?.(
              approval.runId,
              approval.approvalId,
              'work-routing:' + digest(approval.approvalId)
            );
        };
        try {
          if (row.kind === 'approval') {
            const response = (await this.send('work.approval.register', {
              ...JSON.parse(String(row.context)),
              sessionId: row.session,
              workspaceId: row.workspace,
              clientMessageId: row.input
            })) as { notifyId?: string };
            if (this.closed) return;
            if (!response.notifyId) {
              warn();
              this.remove(id);
              continue;
            }
            db.prepare("UPDATE work_signals SET id=?,kind='completion' WHERE id=?").run(
              response.notifyId,
              id
            );
            id = response.notifyId;
          }
          await this.send('work.signal', { notifyId: id });
          if (this.closed) return;
          this.remove(id);
        } catch {
          failed.add(id);
          warn();
          // A rejected registration must not starve unrelated completions.
          nodeLog('work.signal.deferred', { code: 'WORK_SIGNAL_DEFERRED' });
        }
      }
    } catch {
      nodeLog('work.signal.deferred', { code: 'WORK_SIGNAL_DEFERRED' });
    } finally {
      delete this.sending;
      if (!this.closed) this.timer = setTimeout(() => void this.flush(), 30000).unref();
    }
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
