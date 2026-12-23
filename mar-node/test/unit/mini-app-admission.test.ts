import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { NODE_SCHEMA_V32 } from '../../src/migrations/v032.js';
import { miniAppAdmissionMigration } from '../../src/migrations/v033.js';
import { MiniAppAdmission } from '../../src/hosting/mini-app-admission.js';
function target() {
  return {
    deliveryId: randomUUID(),
    appId: randomUUID(),
    userId: 1,
    conversationId: 'chat',
    deadline: 100,
    callback: true
  };
}
it('fences late arrivals and restores only queued text after a restart', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(NODE_SCHEMA_V32);
    db.exec(miniAppAdmissionMigration.sql);
    miniAppAdmissionMigration.assert(db);
    const first = new MiniAppAdmission(db);
    const lost = target();
    expect(first.probe(lost, 99)).toBe('waiting');
    expect(first.probe(lost, 100)).toBe('rejected');
    expect(() => first.admit(lost, 'late', 99)).toThrow();
    const queued = target();
    expect(first.admit(queued, 'original', 98)).toBe('original');
    expect(first.probe(queued, 110)).toBe('accepted');
    expect(() => first.admit(queued, 'dup', 99)).toThrow();
    const second = new MiniAppAdmission(db);
    expect(second.probe(queued, 200)).toBe('recover');
    expect(second.admit({ ...queued, recover: true }, 'untrusted', 200)).toBe('original');
    second.start(queued.deliveryId, 200);
    expect(() => second.start(queued.deliveryId, 201)).toThrow();
    expect(() => second.probe({ ...queued, userId: 2 }, 202)).toThrow();
    const third = new MiniAppAdmission(db);
    expect(third.probe(queued, 203)).toBe('unknown');
    expect(() => third.admit({ ...queued, recover: true }, 'again', 205)).toThrow();
    expect(
      db.prepare('SELECT prompt FROM hosted_mini_app_inputs WHERE prompt IS NOT NULL').all()
    ).toHaveLength(0);
  } finally {
    db.close();
  }
});

it.each([true, false])(
  'reopens a durable delivery journal without replay (callback=%s)',
  (callback) => {
    const root = mkdtempSync(join(tmpdir(), 'mar-admission-'));
    const path = join(root, 'node.sqlite');
    const open = (run: (journal: MiniAppAdmission, db: DatabaseSync) => void) => {
      const db = new DatabaseSync(path);
      try {
        run(new MiniAppAdmission(db), db);
      } finally {
        db.close();
      }
    };
    const delivery = () => ({ ...target(), callback });
    const queued = delivery(),
      started = delivery(),
      cancelled = delivery(),
      neverSent = delivery();
    try {
      open((j, db) => {
        db.exec(NODE_SCHEMA_V32);
        db.exec(miniAppAdmissionMigration.sql);
        expect(j.probe(neverSent, 98)).toBe('waiting');
        j.admit(queued, 'queued text', 98);
        j.admit(started, 'started text', 98);
        j.start(started.deliveryId, 99);
        j.admit(cancelled, 'cancelled text', 98);
        j.finish(cancelled.deliveryId, 'cancelled', 99);
      });
      open((j, db) => {
        miniAppAdmissionMigration.assert(db);
        expect(j.probe(neverSent, 101)).toBe('rejected');
        expect(j.probe(queued, 101)).toBe('recover');
        for (const changed of [
          { callback: !callback },
          { conversationId: 'other' },
          { appId: randomUUID() }
        ])
          expect(() => j.probe({ ...queued, ...changed }, 101)).toThrow('APP_DELIVERY_INVALID');
        expect(j.admit({ ...queued, recover: true }, 'replacement', 102)).toBe('queued text');
        expect(() => j.admit({ ...queued, recover: true }, 'duplicate', 102)).toThrow(
          'APP_DELIVERY_INVALID'
        );
        j.start(queued.deliveryId, 103);
        j.finish(queued.deliveryId, 'missing_callback', 104);
        expect(j.probe(started, 105)).toBe('unknown');
        j.finish(cancelled.deliveryId, 'failed', 105);
      });
      open((j, db) => {
        for (const [t, status] of [
          [neverSent, 'rejected'],
          [started, 'unknown'],
          [queued, 'missing_callback'],
          [cancelled, 'cancelled']
        ] as const) {
          expect(j.probe(t, 106)).toBe(status);
          expect(() => j.admit({ ...t, recover: true }, 'late', 106)).toThrow(
            'APP_DELIVERY_INVALID'
          );
        }
        expect(
          db.prepare('SELECT prompt FROM hosted_mini_app_inputs WHERE prompt IS NOT NULL').all()
        ).toHaveLength(0);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
