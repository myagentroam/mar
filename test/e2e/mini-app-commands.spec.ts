import { CORE_MYSQL_MIGRATIONS } from '../../packages/server-core/src/mysql-schema.js';
import {
  prepareMiniAppPackage,
  exportMiniAppPackage
} from '../../packages/server-core/src/mini-apps/mini-app-package.js';
import { miniAppConflict } from '../../packages/server-core/src/mini-apps/mini-app-routes.js';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { MiniAppAdmission } from '../../mar-node/src/hosting/mini-app-admission.js';
import { MiniAppAccess } from '../../packages/server-core/src/mini-apps/mini-app-access.js';
import { miniAppPolicySchema } from '../../packages/server-core/src/mini-apps/mini-app-organization-policy.js';
import {
  miniAppShareSchema,
  MiniAppShares
} from '../../packages/server-core/src/mini-apps/mini-app-shares.js';
import { createMiniAppMembership } from '../../packages/server-core/src/mini-apps/mini-app-membership.js';
import {
  MiniAppDeliveries,
  type MiniAppDispatch
} from '../../packages/server-core/src/mini-apps/mini-app-deliveries.js';
import { miniAppDeliverySchema } from '../../packages/server-core/src/mini-apps/mini-app-delivery-schema.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import mysql from 'mysql2/promise';
import type { MiniAppCommand } from '../../packages/protocol/src/index.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';
import { miniAppMysqlSchema } from '../../packages/server-core/src/mini-apps/mini-app-mysql-schema.js';
import { createMiniAppCommands } from '../../packages/server-core/src/mini-apps/mini-app-commands.js';
import { MiniAppDataStore } from '../../packages/server-core/src/mini-apps/mini-app-data-store.js';
import { MiniAppSettingsRepository } from '../../packages/server-core/src/mini-apps/mini-app-settings-repository.js';
import { MiniAppSnapshotRepository } from '../../packages/server-core/src/mini-apps/mini-app-snapshot-repository.js';

test('Chat commands share reviewed snapshots and fenced data across conversations', async () => {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw Error('MAR_TEST_RUN_ID_REQUIRED');
  const database = resolvePlaywrightTestDatabase(`apps-${runId}-${randomUUID()}`);
  await createPlaywrightTestDatabase(database);
  const pool = mysql.createPool(database.databaseUrl);
  try {
    await pool.query(
      'CREATE TABLE users (id BIGINT PRIMARY KEY, enabled TINYINT DEFAULT 1) ENGINE=InnoDB'
    );
    await pool.query('INSERT INTO users(id) VALUES (1),(2)');
    for (const sql of Object.values({
      ...miniAppMysqlSchema,
      ...miniAppDeliverySchema,
      ...miniAppPolicySchema,
      ...miniAppShareSchema
    }))
      await pool.query(sql);
    const migration = CORE_MYSQL_MIGRATIONS.find((m) => Number(m.version) === 71)!;
    const connection = await pool.getConnection();
    try {
      await migration.up(connection);
      await migration.up(connection);
      await CORE_MYSQL_MIGRATIONS.find((m) => Number(m.version) === 73)!.up(connection);
    } finally {
      connection.release();
    }
    const personalAccess = new MiniAppAccess();
    const snapshots = new MiniAppSnapshotRepository(pool, Date.now, () => false, personalAccess);
    const changes: string[] = [];
    const store = new MiniAppDataStore(pool, Date.now, (_, e) => changes.push(e.key));
    const invoke = createMiniAppCommands(snapshots, store, async () => {
      throw Error('Unexpected preview');
    });
    const creationId = randomUUID();
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const bundle = (html: string) =>
      exportMiniAppPackage({
        files: new Map([
          ['index.html', Buffer.from(html)],
          ['style.css', Buffer.from('body{}')],
          ['app.js', Buffer.from('void 0')],
          ['icon.png', png],
          [
            'app.json',
            Buffer.from(JSON.stringify({ chat: true, settings: { token: { type: 'secret' } } }))
          ]
        ])
      });
    const call = (command: MiniAppCommand, userId = 1, conversationId = 'a', zip = bundle('one')) =>
      invoke(
        { userId, conversationId, templateId: 't', command },
        command.action === 'upload' ? zip : undefined
      );
    const create = { action: 'upload' as const, creationId };
    const first = (await call(create)) as { appId: string; snapshotId: string };
    const { appId, snapshotId } = first;
    expect(await call(create)).toEqual(first);
    await expect(call(create, 1, 'a', bundle('different'))).rejects.toThrow(
      'APP_CREATION_CONFLICT'
    );
    await expect(call({ action: 'download', appId }, 2)).rejects.toThrow('APP_NOT_FOUND');
    const read = (await call({ action: 'download', appId }, 1, 'b')) as {
      zip: Buffer;
      metadata: { snapshotId: string };
    };
    expect(prepareMiniAppPackage(read.zip).files).toEqual(
      prepareMiniAppPackage(bundle('one')).files
    );
    const update = {
      action: 'upload' as const,
      appId,
      expectedDraftSnapshotId: read.metadata.snapshotId
    };
    const edited = (await call(update, 1, 'b', bundle('two'))) as { snapshotId: string };
    expect(await call({ action: 'info', appId, snapshotId })).toMatchObject({
      snapshotId,
      draftSnapshotId: edited.snapshotId
    });
    const original = (await call({ action: 'download', appId, snapshotId })) as { zip: Buffer };
    expect(prepareMiniAppPackage(original.zip).files.get('index.html')?.toString()).toBe('one');
    await expect(call(update)).rejects.toThrow('APP_CONFLICT');
    const stale = await call(update).catch(miniAppConflict);
    expect(stale).toEqual({
      code: 'APP_CONFLICT',
      parameters: { draftSnapshotId: edited.snapshotId, publishedSnapshotId: '' }
    });
    const key = randomBytes(32);
    const settings = new MiniAppSettingsRepository(pool, key, personalAccess);
    const secret = randomUUID();
    await settings.settings(1, appId, true, {
      revision: 0,
      snapshotId: edited.snapshotId,
      changes: { token: secret }
    });
    const [rows] = await pool.query('SELECT settings FROM mini_app_users');
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(
      await new MiniAppSettingsRepository(pool, key, personalAccess).config(
        { userId: 1, appId, snapshotId },
        'token'
      )
    ).toEqual({ value: secret });
    const put = { action: 'data.set' as const, appId, key: 'keep', ifRevision: 0, value: null };
    const writes = await Promise.allSettled([call(put), call(put, 1, 'b')]);
    expect(writes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(miniAppConflict(writes.find((r) => r.status === 'rejected')!.reason)).toEqual({
      code: 'REVISION_CONFLICT',
      parameters: { currentRevision: '1' }
    });
    expect(changes).toEqual(['keep']);
    await expect(call(put, 2)).rejects.toThrow('APP_NOT_FOUND');
    await call({ ...put, key: 'remove' });
    const scope = { appId, userId: 1 };
    const old = await store.get(scope, 'remove');
    // Seed a consistent near-threshold state without 2,046 network round trips.
    await pool.query(
      'INSERT INTO mini_app_data(user_id,app_id,data_key,value_json,revision,updated_at) VALUES ?',
      [Array.from({ length: 1023 }, (_, n) => [1, appId, 'dead/' + n, null, n + 3, 0])]
    );
    await pool.execute('UPDATE mini_app_users SET revision=1025 WHERE app_id=?', [appId]);
    await call({ action: 'data.delete', appId, key: 'remove', ifRevision: old.revision });
    const absent = await store.get(scope, 'dead/0');
    expect(absent).toMatchObject({ exists: false, revision: 1027 });
    await expect(call({ ...put, key: 'dead/0', ifRevision: 3 })).rejects.toThrow(
      'REVISION_CONFLICT'
    );
    await expect(call({ ...put, key: 'new' })).rejects.toThrow('REVISION_CONFLICT');
    await call({ ...put, key: 'new', ifRevision: absent.revision });
    await call({ ...put, ifRevision: 1, value: 'still live' });
    const chat = { nodeId: 'node', conversationId: 'chat' };
    await settings.settings(1, appId, true, {
      revision: 1,
      changes: {},
      snapshotId: edited.snapshotId,
      chat
    });
    const plain = await snapshots.create(
      1,
      randomUUID(),
      exportMiniAppPackage({ files: new Map([['index.html', Buffer.from('plain')]]) })
    );
    await expect(
      settings.settings(1, plain.appId, true, {
        revision: 0,
        changes: {},
        snapshotId: plain.draftSnapshotId,
        chat
      })
    ).rejects.toThrow('CONFIG_UNDECLARED');
    expect(await settings.settings(1, plain.appId, true)).not.toHaveProperty('chat');
    expect(await settings.settings(1, appId, true)).toMatchObject({ chat });
    const sent: MiniAppDispatch[] = [];
    const notices: unknown[] = [];
    let now = Date.now();
    const deliveries = new MiniAppDeliveries(
      pool,
      () => now,
      async (target) => {
        sent.push(target);
        throw Error('lost acknowledgement');
      },
      (_, e) => notices.push(e),
      personalAccess
    );
    const input = { requestId: 'req-1', text: 'private message', callback: true };
    const concurrent = await Promise.allSettled(
      Array.from({ length: 8 }, () => deliveries.send(scope, input))
    );
    expect(sent).toHaveLength(1);
    expect(
      concurrent.map((c) =>
        c.status === 'rejected' ? (c.reason.code ?? c.reason.message) : 'accepted'
      )
    ).toEqual(Array(8).fill('ACCEPTANCE_UNCONFIRMED'));
    const [ledger] = await pool.query('SELECT * FROM mini_app_deliveries');
    expect(JSON.stringify(ledger)).not.toContain(input.text);
    await expect(deliveries.send(scope, { ...input, text: 'other' })).rejects.toThrow(
      'REQUEST_ID_CONFLICT'
    );
    const ack = { status: 'success' as const, data: { ok: true } };
    await expect(deliveries.settle({ ...sent[0]!, conversationId: 'wrong' }, ack)).rejects.toThrow(
      'APP_REQUEST_NOT_FOUND'
    );
    await deliveries.settle(sent[0]!, ack);
    await deliveries.settle(sent[0]!, ack);
    await deliveries.settle(sent[0]!, 'accepted');
    await expect(deliveries.settle(sent[0]!, { status: 'failed' })).rejects.toThrow(
      'APP_CALLBACK_CONFLICT'
    );
    expect(notices).toHaveLength(1);
    expect(await deliveries.get(scope, input.requestId)).toEqual({ ...ack, requestId: 'req-1' });
    await deliveries.send(scope, input);
    expect(sent).toHaveLength(1);
    await expect(
      deliveries.send(scope, { ...input, requestId: 'req-2', callback: false })
    ).rejects.toThrow('ACCEPTANCE_UNCONFIRMED');
    const recovered = new MiniAppDeliveries(
      pool,
      () => now,
      async () => {
        throw Error('must never resend');
      },
      (_, e) => notices.push(e),
      personalAccess
    );
    await recovered.reconcile(async () => 'accepted');
    expect(await recovered.get(scope, 'req-2')).toEqual({ requestId: 'req-2', status: 'accepted' });
    expect(await recovered.unfinishedNodes()).toEqual(['node']);
    const acceptedCount = notices.length;
    await recovered.reconcile(async (target) => {
      expect(target.deliveryId).toBe(sent[1]!.deliveryId);
      return 'drained';
    });
    expect(notices).toHaveLength(acceptedCount);
    expect(await recovered.unfinishedNodes()).toEqual([]);
    expect(await recovered.get(scope, 'req-2')).toMatchObject({ status: 'accepted' });
    now += 86400001;
    await recovered.reconcile(async () => undefined);
    await expect(recovered.get(scope, 'req-1')).rejects.toThrow('APP_RECEIPT_EXPIRED');
    await deliveries.send(scope, input);
    expect(sent).toHaveLength(2);
    for (const stage of ['registered', 'received', 'queued', 'callback'])
      await test.step('process loss: ' + stage, async () => {
        const file = test.info().outputPath(stage + '.sqlite');
        const child = fork('test/e2e/support/mini-app-delivery-crash.ts', [], {
          execArgv: ['--import', 'tsx'],
          timeout: 15000
        });
        const exit = once(child, 'exit');
        child.send({ file, databaseUrl: database.databaseUrl, appId, stage });
        expect((await exit)[0]).toBe(71);
        const db = new DatabaseSync(file);
        try {
          const journal = new MiniAppAdmission(db);
          const key = { requestId: stage, text: 'queue-only body', callback: true };
          await pool.execute(
            "UPDATE mini_app_bindings SET conversation_id='new-binding' WHERE app_id=?",
            [appId]
          );
          let replays = 0;
          const restarted = new MiniAppDeliveries(
            pool,
            Date.now,
            async () => {
              replays++;
            },
            () => {},
            personalAccess
          );
          if (stage === 'registered' || stage === 'received')
            await expect(restarted.get(scope, stage)).rejects.toThrow('ACCEPTANCE_UNCONFIRMED');
          if (stage === 'queued')
            expect((await restarted.get(scope, stage)).status).toBe('pending');
          const facts = new Set<string>();
          const check = () =>
            restarted.reconcile(async (target) => {
              expect(target.conversationId).toBe('chat');
              const fact = journal.probe(target, target.deadline + 1);
              facts.add(fact);
              if (fact === 'rejected') return 'rejected';
              if (fact === 'recover') {
                expect(
                  journal.admit({ ...target, recover: true }, 'replacement', target.deadline + 1)
                ).toBe(key.text);
                journal.finish(target.deliveryId, 'cancelled', target.deadline + 2);
              }
              return { status: 'cancelled' };
            });
          await Promise.all([check(), check()]);
          if (stage === 'registered') {
            expect(facts.has('rejected')).toBe(true);
            await expect(restarted.send(scope, key)).rejects.toThrow('ACCEPTANCE_REJECTED');
          } else {
            if (stage === 'callback') expect(facts.size).toBe(0);
            else expect(facts.has('recover')).toBe(true);
            expect(await restarted.get(scope, stage)).toMatchObject(
              stage === 'callback'
                ? { status: 'success', data: { recorded: true } }
                : { status: 'cancelled' }
            );
            await restarted.send(scope, key);
          }
          expect(replays).toBe(0);
          expect(await restarted.unfinishedNodes()).toEqual([]);
        } finally {
          db.close();
          await pool.execute("UPDATE mini_app_bindings SET conversation_id='chat' WHERE app_id=?", [
            appId
          ]);
        }
      });
    await settings.preferences(1, appId, { enabled: false });
    await expect(call({ action: 'data.get', appId, key: 'keep' })).rejects.toThrow('APP_DISABLED');
    expect(await call({ action: 'info', appId })).toMatchObject({ snapshotId: edited.snapshotId });
    await test.step('organization distribution keeps source, overrides, secrets and grants separate', async () => {
      let time = Date.now();
      const now = () => time;
      const granted: string[] = [];
      const access = new MiniAppAccess(async (user) => ({
        granted,
        member: 7,
        managed: user === 1 ? [7] : []
      }));
      const repository = new MiniAppSnapshotRepository(pool, now, () => false, access);
      const prefs = new MiniAppSettingsRepository(pool, key, access);
      const grants = new MiniAppShares(pool, key, now, access);
      const membership = createMiniAppMembership(pool, prefs, now);
      const pack = exportMiniAppPackage({
        files: new Map([
          ['index.html', Buffer.from('org')],
          [
            'app.json',
            Buffer.from(
              JSON.stringify({ settings: { key: { type: 'secret' }, flag: { type: 'boolean' } } })
            )
          ]
        ])
      });
      await expect(repository.create(2, randomUUID(), pack, 7)).rejects.toThrow('APP_NOT_FOUND');
      const { appId: id, draftSnapshotId: version } = await repository.create(
        1,
        randomUUID(),
        pack,
        7
      );
      await expect(repository.list(2, id)).rejects.toThrow('APP_NOT_FOUND');
      await expect(
        repository.changeRelease(1, id, 'publish', version, null, 'agent')
      ).rejects.toThrow('APP_REQUEST_INVALID');
      await repository.changeRelease(1, id, 'publish', version, null);
      await expect(repository.list(2, id)).rejects.toThrow('APP_NOT_FOUND');
      granted.push(id);
      await repository.save(1, id, version, bundle('hidden'));
      expect((await repository.list(2, id))[0]).toMatchObject({
        canManage: false,
        draftSnapshotId: version,
        canShare: false
      });
      await expect(repository.read(2, id)).rejects.toThrow('APP_NOT_FOUND');
      await expect(grants.create(2, id, version, 1, false)).rejects.toThrow('APP_NOT_FOUND');
      const defaults = {
        defaultEnabled: true,
        externalSharing: true,
        revision: 0,
        snapshotId: version,
        changes: { flag: false }
      };
      await expect(
        prefs.defaults(1, id, { ...defaults, changes: { key: 'forbidden' } })
      ).rejects.toThrow('CONFIG_INVALID');
      await prefs.defaults(1, id, defaults);
      await expect(prefs.defaults(1, id, defaults)).rejects.toThrow('REVISION_CONFLICT');
      const target = { appId: id, snapshotId: version, userId: 2 };
      expect(await prefs.config(target, 'flag')).toEqual({ value: false });
      await prefs.settings(2, id, false, {
        revision: 0,
        snapshotId: version,
        changes: { flag: true, key: 'private' }
      });
      expect(await prefs.config({ ...target, userId: 1 }, 'flag')).toEqual({ value: false });
      const link = await grants.create(2, id, version, 1, false);
      const invalid = link.password === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i++)
        await expect(grants.authenticate(id, link.id, invalid, 'guest')).rejects.toThrow(
          'APP_SHARE_INVALID'
        );
      await expect(grants.authenticate(id, link.id, link.password!, 'guest')).rejects.toThrow(
        'APP_SHARE_RATE_LIMITED'
      );
      const open = await grants.create(2, id, version, 1, true);
      expect((await grants.authenticate(id, open.id, undefined, 'guest')).userId).toBe(2);
      time += 600001;
      expect((await grants.authenticate(id, link.id, link.password!, 'guest')).userId).toBe(2);
      time += 86400000;
      await expect(grants.authenticate(id, open.id, undefined, 'guest')).rejects.toThrow(
        'APP_SHARE_INVALID'
      );
      const ongoing = await grants.create(2, id, version, 1, false);
      await pool.execute('UPDATE users SET enabled=0 WHERE id=2');
      expect(await repository.available(2, id, 'share')).toBe(false);
      await pool.execute('UPDATE users SET enabled=1 WHERE id=2');
      await prefs.preferences(2, id, { enabled: false });
      await prefs.defaults(1, id, { ...defaults, revision: 1 });
      expect(await repository.available(2, id, 'share')).toBe(false);
      await prefs.preferences(2, id, { enabled: null });
      expect(await repository.available(2, id, 'share')).toBe(true);
      const db = await pool.getConnection();
      try {
        await db.beginTransaction();
        await membership.reconcile(db, 2, [id], []);
        await db.commit();
        expect(await grants.active(ongoing.id)).toBe(false);
        await db.beginTransaction();
        await membership.reconcile(db, 2, [], [id]);
        await db.commit();
        expect(await prefs.config(target, 'key')).toEqual({ value: null });
        expect(await prefs.config(target, 'flag')).toEqual({ value: true });
        await db.beginTransaction();
        await membership.reconcile(db, 2, [id], []);
        await db.commit();
        time += 31 * 86400000;
        await membership.sweep();
        expect(await prefs.config(target, 'flag')).toEqual({ value: false });
      } finally {
        db.release();
      }
    });
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(database);
  }
});
