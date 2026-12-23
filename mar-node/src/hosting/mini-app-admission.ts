import type { DatabaseSync } from 'node:sqlite';
import type { MiniAppDeliveryHint } from '@myagentroam/protocol';
type Target = MiniAppDeliveryHint & { userId: number; conversationId: string };
/** Admission and expiry race on one SQLite primary key. Only a not-yet-started
 * item carries recoverable text. Model configuration and credentials are never journaled. */
export class MiniAppAdmission {
  private readonly active = new Set<string>();
  constructor(private readonly db: DatabaseSync) {}
  private read(t: Target) {
    const row = this.db
      .prepare('SELECT * FROM hosted_mini_app_inputs WHERE delivery_id=?')
      .get(t.deliveryId);
    if (
      row &&
      (row.user_id !== t.userId ||
        row.conversation_id !== t.conversationId ||
        row.app_id !== t.appId ||
        row.deadline !== t.deadline ||
        !!row.callback !== t.callback)
    )
      throw Error('APP_DELIVERY_INVALID');
    return row;
  }
  private record(t: Target, state: string, prompt: string | null, now: number) {
    this.db
      .prepare('INSERT OR IGNORE INTO hosted_mini_app_inputs VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        t.deliveryId,
        t.userId,
        t.conversationId,
        t.appId,
        t.deadline,
        Number(t.callback),
        state,
        prompt,
        now
      );
  }
  admit(t: Target, prompt: string, now: number) {
    if (!t.recover) {
      if (now >= t.deadline) {
        this.record(t, 'rejected', null, now);
        throw Error('ACCEPTANCE_REJECTED');
      }
      this.record(t, 'queued', prompt, now);
    }
    const row = this.read(t);
    if (row?.state !== 'queued' || this.active.has(t.deliveryId))
      throw Error('APP_DELIVERY_INVALID');
    this.active.add(t.deliveryId);
    return String(row.prompt);
  }
  start(id: string, now: number) {
    const change = this.db
      .prepare(
        "UPDATE hosted_mini_app_inputs SET state='started',prompt=NULL,updated_at=? WHERE delivery_id=? AND state='queued'"
      )
      .run(now, id);
    if (!change.changes) throw Error('APP_DELIVERY_INVALID');
  }
  finish(id: string, state: 'failed' | 'cancelled' | 'missing_callback' | 'unknown', now: number) {
    this.active.delete(id);
    this.db
      .prepare(
        "UPDATE hosted_mini_app_inputs SET state=?,prompt=NULL,updated_at=? WHERE delivery_id=? AND state IN ('queued','started')"
      )
      .run(state, now, id);
  }
  probe(t: Target, now: number) {
    if (now >= t.deadline) this.record(t, 'rejected', null, now);
    const row = this.read(t);
    if (!row) return 'waiting';
    if (row.state === 'queued') return this.active.has(t.deliveryId) ? 'accepted' : 'recover';
    if (row.state === 'started') {
      if (this.active.has(t.deliveryId)) return 'accepted';
      const message = this.db
        .prepare(
          'SELECT status FROM hosted_conversation_messages WHERE conversation_id=? AND client_message_id=?'
        )
        .get(t.conversationId, t.deliveryId);
      const status =
        message?.status === 'SUCCEEDED'
          ? 'missing_callback'
          : message?.status === 'FAILED'
            ? 'failed'
            : message?.status === 'INTERRUPTED'
              ? 'cancelled'
              : 'unknown';
      this.finish(t.deliveryId, status, now);
      return status;
    }
    return String(row.state);
  }
}
