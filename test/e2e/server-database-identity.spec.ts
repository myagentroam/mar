import { ConnectorUploadService } from '../../packages/server-core/src/connector-upload-service.js';
import { ConnectorConfigurationService } from '../../packages/server-core/src/connector-configuration-service.js';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';
import { connectorAccess } from '../../ee/server/src/rbac/connector-access.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import { MailTemplateService } from '../../packages/server-core/src/mail-template-service.js';
import { expect, test } from '@playwright/test';
import mysql from 'mysql2/promise';
import { createHash, randomUUID } from 'node:crypto';
import {
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA,
  validateCoreMysqlDatabase
} from '../../packages/server-core/src/mysql-schema.js';
import { runServerMysqlMigrations } from '../../packages/server-core/src/mysql-migrations.js';
import { prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import {
  ENTERPRISE_MYSQL_MIGRATIONS,
  validateEnterpriseMysqlDatabase
} from '../../ee/server/src/mysql/enterprise-migrations.js';
import { OrganizationService } from '../../ee/server/src/rbac/organization-service.js';
import { lockOrganizationReference } from '../../ee/server/src/rbac/organization-reference.js';
import type { AuthorizationProvider } from '../../ee/server/src/product/product-policy.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

async function withDatabase(
  suffix: string,
  run: (pool: mysql.Pool, databaseUrl: string) => Promise<void>
) {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const target = resolvePlaywrightTestDatabase(`${runId}-${suffix}-${randomUUID()}`);
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await run(pool, target.databaseUrl);
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
}

const personalPlan = {
  edition: 'personal' as const,
  core: CORE_MYSQL_MIGRATIONS,
  validate: validateCoreMysqlDatabase
};

// The test database allocator produces unique lowercase ASCII schema names.
function migrationLock(databaseUrl: string) {
  return createHash('sha256')
    .update('myagentroam:server:migrations:' + new URL(databaseUrl).pathname.slice(1))
    .digest('hex');
}

test('Core installation seeds both mail locales once and preserves them on retry', async () => {
  await withDatabase('mail-baseline', async (pool) => {
    const templates = new MailTemplateService({ raw: pool });
    const baseline = CORE_MYSQL_MIGRATIONS[0];
    const connection = await pool.getConnection();
    try {
      await baseline.up(connection);
      expect((await templates.list()).map(({ id, revision }) => [id, revision]).sort()).toEqual([
        ['notification-en-US', 2],
        ['notification-zh-CN', 2],
        ['test-en-US', 1],
        ['test-zh-CN', 1]
      ]);
      for (const locale of ['en-US', 'zh-CN']) {
        const rendered = await templates.render(`notification-${locale}`, 'NOTIFICATION', {
          title: 'subject-marker',
          message: 'body-marker',
          userName: '',
          workspaceName: '',
          email: ''
        });
        expect(rendered.subject).toContain('subject-marker');
        expect(rendered.text).toBe('body-marker');
      }
      await connection.execute("UPDATE mail_templates SET revision=7 WHERE id='test-en-US'");
      await baseline.up(connection);
      expect((await templates.get('test-en-US')).revision).toBe(7);
    } finally {
      connection.release();
    }
  });
});

test('Migration locks exclude other sessions in the same database without blocking another database', async () => {
  await withDatabase('lock-a', async (first, url) => {
    await withDatabase('lock-b', async (second, otherUrl) => {
      const core = [
        { version: 1, name: 'lock_probe', checksum: 'a'.repeat(64), up: async () => {} }
      ];
      const probe = await mysql.createConnection(url);
      const key = migrationLock(url);
      try {
        await runServerMysqlMigrations(first, {
          edition: 'personal',
          core,
          validate: async () => {
            const [rows] = await probe.execute<mysql.RowDataPacket[]>(
              'SELECT GET_LOCK(?, 0) AS acquired',
              [key]
            );
            expect(rows[0]?.['acquired']).toBe(0);
            await runServerMysqlMigrations(second, {
              edition: 'personal',
              core,
              validate: async () => {
                const [held] = await probe.execute<mysql.RowDataPacket[]>(
                  'SELECT IS_USED_LOCK(?) AS owner_a, IS_USED_LOCK(?) AS owner_b',
                  [key, migrationLock(otherUrl)]
                );
                expect(held[0]?.['owner_a']).toEqual(expect.any(Number));
                expect(held[0]?.['owner_b']).toEqual(expect.any(Number));
                expect(held[0]?.['owner_a']).not.toBe(held[0]?.['owner_b']);
              }
            });
          }
        });
        const [free] = await probe.execute<mysql.RowDataPacket[]>(
          'SELECT IS_FREE_LOCK(?) AS free_a, IS_FREE_LOCK(?) AS free_b',
          [key, migrationLock(otherUrl)]
        );
        expect(free[0]).toMatchObject({ free_a: 1, free_b: 1 });
      } finally {
        await probe.end();
      }
    });
  });
});

test('Core baseline preserves Media Tools settings and rejects conflicting owners', async () => {
  await withDatabase('media-tools', async (pool) => {
    const connection = await pool.getConnection();
    try {
      const step = CORE_MYSQL_MIGRATIONS[0];
      await step.up(connection);
      await connection.execute(`INSERT INTO mar_agent_image_models
        (id,name,owner_type,owner_user_id,package_id,config_version,config,enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at)
        VALUES ('saved','connectors.mediaTools.name','PERSONAL',7,'media-tools',1,JSON_OBJECT('voice','cedar'),0,0,3,2,7,1,1)`);
      await expect(
        connection.execute(`INSERT INTO mar_agent_image_models
        (id,name,owner_type,owner_user_id,package_id,config_version,config,created_by,created_at,updated_at)
        VALUES ('conflict','other','PERSONAL',7,'media-tools',1,JSON_OBJECT(),7,1,1)`)
      ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      await step.up(connection);
      expect(
        (
          await connection.query(
            "SELECT id,revision,binding_revision,config->>'$.voice' AS voice FROM mar_agent_image_models"
          )
        )[0]
      ).toEqual([{ id: 'saved', revision: 3, binding_revision: 2, voice: 'cedar' }]);
    } finally {
      connection.release();
    }
  });
});

test('Core baseline preserves work and conversation instructions on retry', async () => {
  await withDatabase('conversation-scope', async (pool) => {
    const connection = await pool.getConnection();
    try {
      await connection.query(CORE_MYSQL_SCHEMA.user_personal_instructions!);
      await connection.execute(
        "INSERT INTO user_personal_instructions VALUES (7,'COMMON','Work',1)"
      );
      const step = CORE_MYSQL_MIGRATIONS[0];
      await step.up(connection);
      await connection.execute(
        "INSERT INTO user_personal_instructions VALUES (7,'CONVERSATION','Chat',2)"
      );
      await step.up(connection);
      const [rows] = await connection.query(
        'SELECT scope,content FROM user_personal_instructions ORDER BY scope'
      );
      expect(rows).toEqual([
        { scope: 'COMMON', content: 'Work' },
        { scope: 'CONVERSATION', content: 'Chat' }
      ]);
    } finally {
      connection.release();
    }
  });
});

test('Core v70 drops only legacy notes, including after an interrupted DDL', async () => {
  await withDatabase('retire-notes', async (pool) => {
    await runServerMysqlMigrations(pool, {
      ...personalPlan,
      core: CORE_MYSQL_MIGRATIONS.filter((step) => step.version < 70),
      validate: async () => {}
    });
    await pool.execute(
      "INSERT INTO users(id,username,enabled,must_change_password,notification_preferences,workbench_notes,created_at,updated_at) VALUES(61,'previous',TRUE,FALSE,JSON_OBJECT('push',TRUE),JSON_OBJECT('scratchpad','obsolete'),1,1)"
    );
    await runServerMysqlMigrations(pool, {
      ...personalPlan,
      core: CORE_MYSQL_MIGRATIONS.filter((step) => step.version <= 70),
      validate: async () => {}
    });
    const connection = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS.find((step) => step.version === 70)!.up(connection);
    } finally {
      connection.release();
    }
    await runServerMysqlMigrations(pool, personalPlan);
    const current = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS.find((step) => step.version === 75)!.up(current);
    } finally {
      current.release();
    }
    const [rows] = await pool.query<mysql.RowDataPacket[]>('SELECT * FROM users WHERE id=61');
    expect(rows[0]).not.toHaveProperty('workbench_notes');
    expect(rows[0]).toMatchObject({
      username: 'previous',
      access_invalid_before: 0,
      notification_preferences: { push: true }
    });
  });
});

for (const reference of ['valid', 'owner', 'Node', 'Workspace', 'Workspace on another Node']) {
  test(`Enterprise startup validates Session share ${reference} references without changing share data`, async () => {
    await withDatabase(`share-${reference}`, async (pool) => {
      await prepareMysqlDatabase(pool);
      await pool.execute(
        "INSERT INTO users(id,username,created_at,updated_at) VALUES (42,'share-owner',1,1)"
      );
      await pool.execute(`INSERT INTO nodes
        (id,owner_type,owner_user_id,registered_address,metadata,created_at,updated_at)
        VALUES ('share-node','PERSONAL',42,'test','{}',1,1),
               ('other-node','PERSONAL',42,'test','{}',1,1)`);
      await pool.execute(`INSERT INTO workspaces
        (workspace_id,display_name,node_id,owner_type,owner_user_id,registered_at)
        VALUES ('share-workspace','Share','share-node','PERSONAL',42,1),
               ('other-workspace','Other','other-node','PERSONAL',42,1)`);
      await pool.execute(
        `INSERT INTO session_shares
        (id,user_id,node_id,workspace_id,session_id,password_hash,access_credential,created_at)
        VALUES (?,?,?,?,?,'fixture-hash','fixture-credential',1)`,
        [
          randomUUID(),
          reference === 'owner' ? 43 : 42,
          reference === 'Node' ? 'missing-node' : 'share-node',
          reference === 'Workspace'
            ? 'missing-workspace'
            : reference === 'Workspace on another Node'
              ? 'other-workspace'
              : 'share-workspace',
          'node-owned-session'
        ]
      );
      const [before] = await pool.query<mysql.RowDataPacket[]>('SELECT * FROM session_shares');
      expect(before).toHaveLength(1);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (reference === 'valid') {
          await expect(prepareMysqlDatabase(pool)).resolves.toBeUndefined();
        } else {
          await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
            'SERVER_DATABASE_REFERENCE_INVALID'
          );
        }
        const [after] = await pool.query<mysql.RowDataPacket[]>('SELECT * FROM session_shares');
        expect(after).toEqual(before);
      }
    });
  });
}

test('Organization deletion waits for referencing transactions, rejects new-member deletion, and preserves resources under their new owner', async () => {
  await withDatabase('organization-integrity', async (pool) => {
    await prepareMysqlDatabase(pool);
    const database = new MysqlServerDatabase(pool);
    await database.initialize();
    await pool.query(
      "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (2,'Child',1,1,1)"
    );
    const service = new OrganizationService(database, {
      authorize: async () => ({ allowed: true })
    } as unknown as AuthorizationProvider);
    const writer = await pool.getConnection();
    let deletion: Promise<{ error?: unknown }> | undefined;
    try {
      await writer.beginTransaction();
      await lockOrganizationReference(writer, 2);
      deletion = service.remove(1, 2).then(
        () => ({}),
        (error: unknown) => ({ error })
      );
      await writer.query(
        "INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES (2,'member','MEMBER',2,1,1)"
      );
      await writer.commit();
      expect((await deletion).error).toMatchObject({ message: 'ORGANIZATION_NOT_EMPTY' });
    } finally {
      await writer.rollback();
      writer.release();
      await deletion;
    }
    // Retired members and only redeemable tokens block a transfer. The preview never returns hashes.
    await pool.execute('UPDATE users SET enabled=FALSE WHERE id=2');
    await pool.execute(`INSERT INTO node_registration_tokens(token_hash,created_by_user_id,owner_type,owner_organization_id,created_at,expires_at,used_at) VALUES
      ('first',1,'ORGANIZATION',2,1,3000,NULL),('last',1,'ORGANIZATION',2,1,5000,NULL),
      ('expired',1,'ORGANIZATION',2,1,2000,NULL),('redeemed',1,'ORGANIZATION',2,1,9000,1000)`);
    let now = 2000;
    const review = new OrganizationService(
      database,
      { authorize: async () => ({ allowed: true }) } as unknown as AuthorizationProvider,
      () => now
    );
    expect(await review.deletionSummary(1, 2)).toEqual({
      organizationId: 2,
      name: 'Child',
      blockers: { children: 0, members: 1, providers: 0, apps: 0, tokens: 2, latestExpiry: 5000 }
    });
    now = 5000;
    expect(await review.deletionSummary(1, 2)).toMatchObject({
      blockers: { members: 1, tokens: 0 }
    });
    await pool.query('DELETE FROM users WHERE id=2');
    await pool.query(`INSERT INTO environment_secrets
      (id,name,secret_value,scope,owner_user_id,organization_id,visibility,node_id,owner_key,created_at,updated_at)
      VALUES ('org-secret','EXAMPLE','fixture-only','ORGANIZATION',NULL,2,'PRIVATE',NULL,'ORGANIZATION:2',1,1)`);
    await pool.query(`INSERT INTO skill_sources
      (id,kind,scope,owner_organization_id,owner_user_id,name,locator,enabled,built_in,status,last_error_code,created_by_user_id,created_at,updated_at,owner_key)
      VALUES ('org-source','REPOSITORY','ORGANIZATION',2,NULL,'Org source','https://example.invalid/repo',TRUE,FALSE,'READY',NULL,1,1,1,'ORGANIZATION:2:')`);
    await pool.query(`INSERT INTO skill_favorites
      (id,source_id,scope,owner_organization_id,owner_user_id,repository_url,repository_identity,skill_path,normalized_name,current_version_id,created_by_user_id,created_at,updated_at,owner_key)
      VALUES ('org-favorite','org-source','ORGANIZATION',2,NULL,'https://example.invalid/repo','example/repo','skill','skill',NULL,1,1,1,'ORGANIZATION:2:')`);
    await pool.query(`INSERT INTO mar_agent_models
      (id,name,normalized_name,protocol,base_url,credential,model_id,context_window_tokens,max_output_tokens,
       input_capabilities,output_capabilities,reasoning_efforts,default_reasoning_effort,owner_type,owner_user_id,owner_organization_id,created_by,created_at,updated_at)
      VALUES ('org-model','Org model','org model','OPENAI_RESPONSES','https://example.invalid',JSON_OBJECT('type','INLINE_API_KEY','value','fixture-key'),'test',1000,100,
       JSON_ARRAY('TEXT'),JSON_ARRAY('TEXT'),JSON_ARRAY('medium'),'medium','ORGANIZATION',NULL,2,1,1,1),
       ('unrelated-model','Other model','other model','OPENAI_RESPONSES','https://example.invalid',JSON_OBJECT('type','INLINE_API_KEY','value','fixture-key'),'test',1000,100,
       JSON_ARRAY('TEXT'),JSON_ARRAY('TEXT'),JSON_ARRAY('medium'),'medium','PERSONAL',1,NULL,1,1,1)`);
    await pool.query(`INSERT INTO system_settings(setting_key,setting_value,updated_at) VALUES
      ('mar_agent_model_config:org-model',JSON_OBJECT('version',1,'hostedWebSearch',FALSE,'responsesPreviousResponseId',FALSE),1),
      ('mar_agent_resource_input:model:org-model',JSON_OBJECT('useResourceUrl',TRUE),1),
      ('mar_agent_model_config:unrelated-model',JSON_OBJECT('version',1,'hostedWebSearch',FALSE,'responsesPreviousResponseId',FALSE),1)`);
    const summary = await service.deletionSummary(1, 2);
    await expect(service.remove(1, 2)).rejects.toThrow('ORGANIZATION_TRANSFER_CHANGED');
    const authorization = new AuthorizationService(database);
    const credentials = new CodexCredentialService(database, { authorization });
    const access = connectorAccess(
      database,
      new ResourceAccessService(database, authorization, Date.now, credentials),
      credentials
    );
    const upload = new ConnectorUploadService(pool, access);
    const instances = new ConnectorConfigurationService(database, { catalog: [], access });
    const bundle = (version: string) =>
      zip([
        [
          'connector.json',
          JSON.stringify({
            id: 'demo',
            name: 'Demo',
            version,
            manifestVersion: 1,
            configVersion: 1,
            runtimeApiVersion: 1,
            scenes: ['RUN'],
            scripts: [{ name: 'custom-hello', file: 'scripts/hello.sh' }]
          })
        ],
        ['scripts/hello.sh', '#!/bin/sh\necho hello'],
        ['SKILL.md', 'Setup']
      ]);
    const parent = { ownerType: 'ORGANIZATION' as const, ownerOrganizationId: 1 };
    const child = await upload.publish(1, bundle('1.0.0'), { ...parent, ownerOrganizationId: 2 });
    const reviewed = await service.deletionSummary(1, 2);
    const duplicate = await upload.publish(1, bundle('1.0.0'), parent);
    expect(duplicate.packageId).not.toBe(child.packageId);
    await expect(service.deletionSummary(1, 2)).rejects.toThrow('ORGANIZATION_TRANSFER_CONFLICT');
    await expect(service.remove(1, 2, reviewed)).rejects.toThrow('ORGANIZATION_TRANSFER_CONFLICT');
    await instances.delete(1, duplicate.instanceId, 1);
    await expect(service.remove(1, 2, summary)).rejects.toThrow('ORGANIZATION_TRANSFER_CHANGED');
    await service.remove(1, 2, reviewed);
    const [uploads] = await pool.query(
      'SELECT owner_key,package_id FROM connector_uploads JOIN mar_agent_image_models ON instance_id=id WHERE instance_id=?',
      [child.instanceId]
    );
    expect(uploads).toEqual([{ owner_key: 'ORGANIZATION:1', package_id: child.packageId }]);
    expect(await upload.publish(1, bundle('1.1.0'), child.instanceId)).toMatchObject({
      packageId: child.packageId,
      version: '1.1.0',
      ownership: parent,
      pendingConfiguration: true
    });
    await expect(upload.publish(1, bundle('1.0.0'), parent)).rejects.toThrow(
      'CONNECTOR_ALREADY_CONFIGURED'
    );
    await instances.delete(1, child.instanceId, 1);
    expect((await upload.publish(1, bundle('1.0.0'), parent)).instanceId).not.toBe(
      child.instanceId
    );
    const [settingsAfterOrganizationDeletion] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT setting_key FROM system_settings WHERE setting_key IN ('mar_agent_model_config:org-model','mar_agent_resource_input:model:org-model','mar_agent_model_config:unrelated-model') ORDER BY setting_key"
    );
    expect(settingsAfterOrganizationDeletion).toEqual([
      { setting_key: 'mar_agent_model_config:org-model' },
      { setting_key: 'mar_agent_model_config:unrelated-model' },
      { setting_key: 'mar_agent_resource_input:model:org-model' }
    ]);
    await validateEnterpriseMysqlDatabase(pool);
    for (const table of ['environment_secrets', 'skill_favorites', 'skill_sources']) {
      const column = table === 'environment_secrets' ? 'organization_id' : 'owner_organization_id';
      const [rows] = await pool.query(`SELECT id FROM ${table} WHERE ${column}=2`);
      expect(rows).toEqual([]);
      const [moved] = await pool.query(
        `SELECT owner_key FROM ${table} WHERE ${column}=1 AND id LIKE 'org-%'`
      );
      expect(moved).toEqual([
        { owner_key: table === 'environment_secrets' ? 'ORGANIZATION::1:' : 'ORGANIZATION:1:' }
      ]);
    }
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await expect(lockOrganizationReference(connection, 2)).rejects.toThrow(
        'ORGANIZATION_NOT_FOUND'
      );
    } finally {
      await connection.rollback();
      connection.release();
    }
  });
});

test('Core-only schema expansion preserves shared data and the ledger while rejecting a downgrade to the legacy Core layout', async () => {
  await withDatabase('identity-upgrade', async (pool) => {
    await runServerMysqlMigrations(pool, personalPlan);
    const [tables] = await pool.query<mysql.RowDataPacket[]>('SHOW TABLES');
    expect(tables).toHaveLength(Object.keys(CORE_MYSQL_SCHEMA).length + 1);
    const [columns] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='high_density_compaction'"
    );
    expect(columns).toHaveLength(0);
    await pool.query(
      "INSERT INTO system_settings VALUES ('identity-fixture',JSON_OBJECT('marker','preserved'),1)"
    );
    await pool.execute(
      "INSERT INTO users(id,username,is_fixed_admin,created_at,updated_at) VALUES(1,'admin',TRUE,1,1)"
    );
    const [before] = await pool.query("SELECT * FROM schema_migrations WHERE namespace='core'");
    await prepareMysqlDatabase(pool);
    await prepareMysqlDatabase(pool);
    const [roots] = await pool.query(
      'SELECT id,parent_organization_id FROM organizations WHERE id=1'
    );
    expect(roots).toEqual([{ id: 1, parent_organization_id: null }]);
    const [admins] = await pool.query(
      'SELECT role,organization_id FROM users WHERE is_fixed_admin=TRUE'
    );
    expect(admins).toEqual([{ role: 'ADMIN', organization_id: 1 }]);
    const [after] = await pool.query("SELECT * FROM schema_migrations WHERE namespace='core'");
    expect(after).toEqual(before);
    const [data] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT setting_value FROM system_settings WHERE setting_key='identity-fixture'"
    );
    expect(data[0]?.['setting_value']).toEqual({ marker: 'preserved' });
    await expect(runServerMysqlMigrations(pool, personalPlan)).rejects.toThrow(
      'SERVER_DATABASE_EDITION_MISMATCH'
    );
    const [ledgerBefore] = await pool.query(
      'SELECT * FROM schema_migrations ORDER BY namespace,version'
    );
    await pool.query(
      `UPDATE schema_migrations SET version=99 WHERE namespace='enterprise' AND version=${ENTERPRISE_MYSQL_MIGRATIONS.at(-1)!.version}`
    );
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
      'SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED'
    );
    await pool.query(
      `UPDATE schema_migrations SET version=${ENTERPRISE_MYSQL_MIGRATIONS.at(-1)!.version} WHERE namespace='enterprise' AND version=99`
    );
    const [ledgerAfter] = await pool.query(
      'SELECT * FROM schema_migrations ORDER BY namespace,version'
    );
    expect(ledgerAfter).toEqual(ledgerBefore);
  });
});

test('Legacy monolithic ledgers are rejected without rewriting the database', async () => {
  await withDatabase('identity-legacy-ledger', async (pool) => {
    await pool.query(`CREATE TABLE schema_migrations (
      version INT NOT NULL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      checksum CHAR(64) NOT NULL,
      status ENUM('STARTED','COMPLETED','FAILED') NOT NULL,
      started_at BIGINT NOT NULL,
      completed_at BIGINT NULL,
      error_summary VARCHAR(512) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await pool.query('CREATE TABLE users (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB');
    await pool.query('INSERT INTO users(id) VALUES (7)');
    await pool.query(`INSERT INTO schema_migrations
      (version,name,checksum,status,started_at,completed_at,error_summary)
      VALUES (49,'legacy_final',REPEAT('a',64),'COMPLETED',1,1,NULL)`);

    const [tablesBefore] = await pool.query<mysql.RowDataPacket[]>(
      'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME'
    );
    const [historyBefore] = await pool.query('SELECT * FROM schema_migrations');
    const [usersBefore] = await pool.query('SELECT * FROM users');

    await expect(prepareMysqlDatabase(pool)).rejects.toThrow('SERVER_DATABASE_LEDGER_UNSUPPORTED');

    const [tablesAfter] = await pool.query<mysql.RowDataPacket[]>(
      'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME'
    );
    const [historyAfter] = await pool.query('SELECT * FROM schema_migrations');
    const [usersAfter] = await pool.query('SELECT * FROM users');
    expect(tablesAfter).toEqual(tablesBefore);
    expect(historyAfter).toEqual(historyBefore);
    expect(usersAfter).toEqual(usersBefore);
  });
});

test('A failed namespace migration resumes with the same checksum without writing the raw error to the ledger', async () => {
  await withDatabase('identity-retry', async (pool, databaseUrl) => {
    await prepareMysqlDatabase(pool);
    let fail = true;
    const migration = {
      version: CORE_MYSQL_MIGRATIONS.at(-1)!.version + 1,
      name: 'core_retry_fixture',
      checksum: 'f'.repeat(64),
      up: async (
        connection: Parameters<Parameters<typeof runServerMysqlMigrations>[1]['validate']>[0]
      ) => {
        await connection.query(
          "INSERT INTO system_settings VALUES ('retry-fixture',JSON_OBJECT('marker','preserved'),1) ON DUPLICATE KEY UPDATE setting_key=setting_key"
        );
        if (fail) throw new Error('PRIVATE_FIXTURE_VALUE');
      }
    };
    const plan = {
      edition: 'enterprise' as const,
      core: [...CORE_MYSQL_MIGRATIONS, migration],
      enterprise: ENTERPRISE_MYSQL_MIGRATIONS,
      validate: validateEnterpriseMysqlDatabase
    };
    await expect(runServerMysqlMigrations(pool, plan)).rejects.toThrow('PRIVATE_FIXTURE_VALUE');
    const [failed] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT status,error_summary FROM schema_migrations WHERE namespace='core' AND version=${migration.version}`
    );
    expect(failed[0]).toMatchObject({
      status: 'FAILED',
      error_summary: 'SERVER_DATABASE_MIGRATION_STEP_FAILED'
    });
    fail = false;
    const step = "WHERE namespace='core' AND version=?";
    const readStep = async () =>
      (await pool.execute(`SELECT * FROM schema_migrations ${step}`, [migration.version]))[0];
    for (const damage of ['completed_at=1', "status='STARTED',completed_at=NULL"]) {
      await pool.execute(`UPDATE schema_migrations SET ${damage} ${step}`, [migration.version]);
      const damaged = await readStep();
      await expect(runServerMysqlMigrations(pool, plan)).rejects.toThrow(
        'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
      );
      expect(await readStep()).toEqual(damaged);
    }
    await pool.execute(
      `UPDATE schema_migrations SET status='FAILED',completed_at=NULL,error_summary='SERVER_DATABASE_MIGRATION_STEP_FAILED' ${step}`,
      [migration.version]
    );
    await runServerMysqlMigrations(pool, plan);
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
      'SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED'
    );
    const lockProbe = await mysql.createConnection(databaseUrl);
    try {
      const [locks] = await lockProbe.execute<mysql.RowDataPacket[]>(
        'SELECT IS_FREE_LOCK(?) AS available',
        [migrationLock(databaseUrl)]
      );
      expect(Number(locks[0]?.['available'])).toBe(1);
    } finally {
      await lockProbe.end();
    }
  });
});

// The published and compact installations share the same physical tables.
test('Released 0.17.0 ledgers compact atomically and reopen without rewriting business data', async () => {
  await withDatabase('baseline-017', async (pool) => {
    await prepareMysqlDatabase(pool);
    await pool.query(
      "INSERT INTO system_settings VALUES ('baseline-marker',JSON_OBJECT('marker','preserved'),1)"
    );
    for (const [namespace, baseline] of [
      ['core', CORE_MYSQL_MIGRATIONS[0]],
      ['enterprise', ENTERPRISE_MYSQL_MIGRATIONS[0]]
    ] as const) {
      await pool.execute('DELETE FROM schema_migrations WHERE namespace=? AND version=?', [
        namespace,
        baseline.version
      ]);
      for (const row of baseline.releasedHistory)
        await pool.execute(
          "INSERT INTO schema_migrations(namespace,version,name,checksum,status,started_at,completed_at) VALUES (?,?,?,?,'COMPLETED',?,?)",
          [namespace, row.version, row.name, row.checksum, row.version * 2, row.version * 2 + 1]
        );
    }
    const ledger = async () =>
      (
        await pool.query<mysql.RowDataPacket[]>(
          'SELECT * FROM schema_migrations ORDER BY namespace,version'
        )
      )[0];
    const before = await ledger();
    await pool.execute("UPDATE mail_templates SET revision=9 WHERE id='test-en-US'");
    await pool.query(
      "UPDATE schema_migrations SET checksum=REPEAT('0',64) WHERE namespace='core' AND version=52"
    );
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
      'SERVER_DATABASE_MIGRATION_CHECKSUM_MISMATCH'
    );
    await pool.execute(
      "UPDATE schema_migrations SET checksum=? WHERE namespace='core' AND version=52",
      [before.find((r) => r.namespace === 'core' && r.version === 52)!.checksum]
    );
    await pool.query(
      "UPDATE schema_migrations SET status='FAILED' WHERE namespace='enterprise' AND version=10"
    );
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
      'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
    );
    await pool.query(
      "UPDATE schema_migrations SET status='COMPLETED' WHERE namespace='enterprise' AND version=10"
    );
    for (const [namespace, version, damage] of [
      ['core', 52, 'completed_at=NULL'],
      ['enterprise', 10, "error_summary='SERVER_DATABASE_MIGRATION_STEP_FAILED'"]
    ] as const) {
      await pool.execute(`UPDATE schema_migrations SET ${damage} WHERE namespace=? AND version=?`, [
        namespace,
        version
      ]);
      const damaged = await ledger();
      await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
        'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
      );
      expect(await ledger()).toEqual(damaged);
      await pool.execute(
        'UPDATE schema_migrations SET completed_at=?,error_summary=NULL WHERE namespace=? AND version=?',
        [version * 2 + 1, namespace, version]
      );
    }
    await pool.query('ALTER TABLE users ADD COLUMN unexpected int');
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
    expect(await ledger()).toEqual(before);
    await pool.query('ALTER TABLE users DROP COLUMN unexpected');
    await pool.query(`CREATE TABLE ledger_dependents (
      namespace varchar(32) NOT NULL, version int NOT NULL,
      FOREIGN KEY (namespace,version) REFERENCES schema_migrations(namespace,version) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await pool.query("INSERT INTO ledger_dependents VALUES ('core',52)");
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow(
      'SERVER_DATABASE_FOREIGN_KEYS_UNSUPPORTED'
    );
    expect(await ledger()).toEqual(before);
    expect((await pool.query('SELECT version FROM ledger_dependents'))[0]).toEqual([
      { version: 52 }
    ]);
    await pool.query('DROP TABLE ledger_dependents');
    await prepareMysqlDatabase(pool);
    const after = await ledger();
    expect(after.map((row) => [row.namespace, row.version])).toEqual([
      ...CORE_MYSQL_MIGRATIONS.map((m) => ['core', m.version]),
      ...ENTERPRISE_MYSQL_MIGRATIONS.map((m) => ['enterprise', m.version])
    ]);
    for (const row of after) {
      const original = before.find(
        (entry) => entry.namespace === row.namespace && entry.version === row.version
      );
      if (original)
        expect(row).toMatchObject({
          started_at: original.started_at,
          completed_at: original.completed_at
        });
    }
    await prepareMysqlDatabase(pool);
    expect(await ledger()).toEqual(after);
    expect((await new MailTemplateService({ raw: pool }).get('test-en-US')).revision).toBe(9);
    expect(
      (
        await pool.query(
          "SELECT setting_value FROM system_settings WHERE setting_key='baseline-marker'"
        )
      )[0]
    ).toEqual([{ setting_value: { marker: 'preserved' } }]);
  });
});

test('Missing Enterprise ledger cannot turn existing enterprise tables into a Core-only upgrade', async () => {
  await withDatabase('missing-ee-history', async (pool) => {
    await prepareMysqlDatabase(pool);
    await pool.query("DELETE FROM schema_migrations WHERE namespace='enterprise'");
    await pool.query('DELETE FROM organizations WHERE id=1');
    const ledger = async () =>
      (await pool.query('SELECT * FROM schema_migrations ORDER BY namespace,version'))[0];
    const before = await ledger();
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow('SERVER_DATABASE_IDENTITY_INVALID');
    expect(await ledger()).toEqual(before);
    expect((await pool.query('SELECT id FROM organizations'))[0]).toEqual([]);
  });
});

test('Enterprise v10 upgrades proxy grants and retries committed v11 DDL without data loss', async () => {
  await withDatabase('proxy-upgrade', async (pool) => {
    const connection = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS[0].up(connection);
      const [baseline, upgrade] = ENTERPRISE_MYSQL_MIGRATIONS;
      await baseline.up(connection);
      await connection.query(
        "INSERT INTO system_settings VALUES ('proxy-marker',JSON_OBJECT('kept',1),1)"
      );
      await upgrade.up(connection);
      await upgrade.up(connection);
      const [columns] = await connection.query(
        "SHOW COLUMNS FROM resource_grants LIKE 'network_proxy_id'"
      );
      expect(columns).toHaveLength(1);
      const [marker] = await connection.query(
        "SELECT setting_value FROM system_settings WHERE setting_key='proxy-marker'"
      );
      expect(marker).toEqual([{ setting_value: { kept: 1 } }]);
    } finally {
      connection.release();
    }
  });
});

test('Enterprise v13 transfers organization subscriptions to the fixed admin exactly once', async () => {
  await withDatabase('subscription-owner', async (pool) => {
    await prepareMysqlDatabase(pool);
    await pool.query("DELETE FROM schema_migrations WHERE namespace='enterprise' AND version=13");
    const base = {
      type: 'CODEX_OAUTH',
      status: 'ACTIVE',
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      accountId: 'fixture-account',
      accessTokenExpiresAt: 5000,
      lastRefreshAt: null,
      lastCheckedAt: null,
      proxy: 'socks5://localhost:1080',
      revision: 3,
      createdAt: 1,
      updatedAt: 2
    };
    const admin = { ownerType: 'PERSONAL', ownerUserId: 42 };
    const org = { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 };
    const longName = 'a'.repeat(126) + '😀';
    const credentials = [
      { ...base, id: 'root', name: 'TEAM', ownership: org },
      { ...base, id: 'admin', name: 'Team', ownership: admin },
      { ...base, id: 'other', name: 'Team', ownership: { ownerType: 'PERSONAL', ownerUserId: 7 } },
      { ...base, id: 'unique', name: 'TEAM (2)', ownership: org },
      { ...base, id: 'long', name: longName, ownership: admin },
      {
        ...base,
        id: 'child',
        name: longName,
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
        type: 'XAI_OAUTH',
        xai: { subject: 'fixture', scopes: ['read'] }
      }
    ];
    const original = { version: 3, credentials };
    const save = async (document: unknown) =>
      pool.execute(
        "REPLACE INTO system_settings VALUES ('mar_agent_credentials',CAST(? AS JSON),1)",
        [JSON.stringify(document)]
      );
    const read = async () => {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT setting_value FROM system_settings WHERE setting_key='mar_agent_credentials'"
      );
      return rows[0]!['setting_value'];
    };
    await save(original);
    await pool.query(
      "INSERT INTO users(id,username,is_fixed_admin,role,organization_id,created_at,updated_at) VALUES(7,'manager',FALSE,'ADMIN',1,1,1)"
    );
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow('SERVER_DATABASE_FIXED_ADMIN_INVALID');
    expect(await read()).toEqual(original);
    await pool.query(
      "INSERT INTO users(id,username,is_fixed_admin,role,organization_id,created_at,updated_at) VALUES(42,'admin',TRUE,'ADMIN',1,1,1)"
    );
    await prepareMysqlDatabase(pool);
    const migrated = await read();
    expect(migrated.credentials).toEqual(
      credentials.map((entry) =>
        entry.ownership.ownerType === 'PERSONAL'
          ? entry
          : {
              ...entry,
              ownership: admin,
              revision: 4,
              updatedAt: expect.any(Number),
              name:
                entry.id === 'root'
                  ? 'TEAM (3)'
                  : entry.id === 'child'
                    ? 'a'.repeat(124) + ' (2)'
                    : entry.name
            }
      )
    );
    await pool.query("DELETE FROM schema_migrations WHERE namespace='enterprise' AND version=13");
    await prepareMysqlDatabase(pool);
    expect(await read()).toEqual(migrated);
    await save(original);
    await prepareMysqlDatabase(pool);
    expect(await read()).toEqual(original);
  });
});

test('Enterprise v12 migrates legacy member releases once without restoring revoked grants', async () => {
  await withDatabase('mini-app-grants', async (pool) => {
    const connection = await pool.getConnection();
    try {
      for (const migration of CORE_MYSQL_MIGRATIONS) await migration.up(connection);
      const [baseline, proxies, apps] = ENTERPRISE_MYSQL_MIGRATIONS;
      await baseline.up(connection);
      await proxies.up(connection);
      const member = randomUUID(),
        managers = randomUUID();
      for (const id of [member, managers]) {
        await connection.execute(
          `INSERT INTO mini_apps (id,organization_id,creation_id,creator_id,creation_digest,initial_id,draft_id,published_id,created_at,updated_at)
          VALUES (?,1,?,1,'digest',?,?,?,1,1)`,
          [id, id, id, id, id]
        );
        await connection.execute('INSERT INTO mini_app_policies(app_id,members) VALUES (?,?)', [
          id,
          id === member
        ]);
      }
      await expect(apps.up(connection)).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' });
      expect(
        (await connection.query('SELECT app_id FROM mini_app_policies WHERE members=1'))[0]
      ).toEqual([{ app_id: member }]);
      await connection.query(
        "INSERT INTO users(id,username,is_fixed_admin,role,organization_id,created_at,updated_at) VALUES(1,'admin',TRUE,'ADMIN',1,1,1)"
      );
      await apps.up(connection);
      await apps.up(connection);
      const grants = async () =>
        (
          await connection.query(
            'SELECT resource_key,target_key,grant_scope_organization_id FROM resource_grants'
          )
        )[0];
      expect(await grants()).toEqual([
        {
          resource_key: 'MINI_APP:' + member,
          target_key: 'ORGANIZATION:1',
          grant_scope_organization_id: 1
        }
      ]);
      await connection.execute('DELETE FROM resource_grants WHERE mini_app_id=?', [member]);
      await apps.up(connection);
      expect(await grants()).toEqual([]);
    } finally {
      connection.release();
    }
  });
});

test('Node directory isolates personal workspaces and batches access projections', async () => {
  await withDatabase('node-directory', async (pool) => {
    await prepareMysqlDatabase(pool);
    let queries = 0;
    const db = new MysqlServerDatabase(
      new Proxy(pool, {
        get(target, key) {
          if (key !== 'execute' && key !== 'query') return Reflect.get(target, key);
          return (...args: unknown[]) => {
            queries++;
            return Reflect.apply(target[key], target, args);
          };
        }
      })
    );
    await db.initialize();
    const resources = new ResourceAccessService(db, new AuthorizationService(db));
    const read = async (userId = 2) => {
      queries = 0;
      const nodes = (await resources.listVisibleNodes(userId)).map(({ node, ...access }) => ({
        id: node.id,
        ...access
      }));
      return { nodes, queries };
    };
    const users = Array.from({ length: 20 }, (_, i) => i + 2);
    await pool.query(
      "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (2,'Team',1,1,1)"
    );
    await pool.query(
      'INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES ?',
      [users.map((id) => [id, 'member' + id, 'MEMBER', 2, 1, 1])]
    );
    await pool.query(
      'INSERT INTO nodes(id,owner_type,owner_user_id,registered_address,metadata,created_at,updated_at) VALUES ?',
      [users.map((id) => ['p' + id, 'PERSONAL', id, 'test', '{}', 1, 1])]
    );
    let previous = 0;
    const counts = [];
    for (const size of [1, 5, 10, 100]) {
      await pool.query(
        'INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_user_id,registered_at) VALUES ?',
        [
          users.flatMap((id) =>
            Array.from({ length: size - previous }, (_, i) => [
              'w' + id + '-' + (previous + i),
              'Workspace',
              'p' + id,
              'PERSONAL',
              id,
              1
            ])
          )
        ]
      );
      previous = size;
      const result = await read();
      expect(result.nodes).toMatchObject([
        {
          id: 'p2',
          manageable: true,
          usable: true,
          secretManageable: true,
          workspaceCreatable: true
        }
      ]);
      counts.push(result.queries);
    }
    expect(new Set(counts).size).toBe(1);
    expect(counts[0]).toBeLessThan(users.length);
    queries = 0;
    expect(await resources.canAccessNodeContainer(2, 'p3')).toBe(false);
    expect(queries).toBe(1);
    await pool.query(`INSERT INTO nodes(id,owner_type,owner_organization_id,registered_address,metadata,created_at,updated_at) VALUES
      ('direct','ORGANIZATION',1,'test','{}',2,1),('shared','ORGANIZATION',1,'test','{}',3,1),
      ('container','ORGANIZATION',1,'test','{}',4,1),('private','ORGANIZATION',2,'test','{}',5,1)`);
    await pool.execute(
      "INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_organization_id,registered_at) VALUES ('team','Team','container','ORGANIZATION',2,1)"
    );
    await pool.execute(`INSERT INTO resource_grants
      (id,resource_type,node_id,workspace_id,target_type,target_user_id,target_organization_id,grant_scope_organization_id,created_by_user_id,created_by_role,created_at,resource_key,target_key) VALUES
      ('a','NODE','direct',NULL,'USER',2,NULL,1,1,'ADMIN',1,'NODE:direct:','USER:2'),
      ('b','NODE','shared',NULL,'ORGANIZATION',NULL,1,1,1,'ADMIN',1,'NODE:shared:','ORGANIZATION:1'),
      ('c','WORKSPACE','container','team','USER',2,NULL,1,1,'ADMIN',1,'WORKSPACE:container:team','USER:2')`);
    const mixed = await read();
    expect(mixed.queries).toBe(counts[0]);
    expect(mixed.nodes).toMatchObject([
      { id: 'p2', ownership: { ownerType: 'PERSONAL', ownerUserId: 2 } },
      {
        id: 'direct',
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
        manageable: false,
        usable: true,
        workspaceCreatable: true,
        secretManageable: true
      },
      {
        id: 'shared',
        manageable: false,
        usable: true,
        workspaceCreatable: false,
        secretManageable: false
      },
      {
        id: 'container',
        manageable: false,
        usable: false,
        workspaceCreatable: false,
        secretManageable: false
      }
    ]);
    await pool.execute("DELETE FROM resource_grants WHERE id='c'");
    await pool.execute("UPDATE nodes SET disabled=1 WHERE id='direct'");
    expect((await read()).nodes).toMatchObject([{ id: 'p2' }, { id: 'shared' }]);
    // A descendant workspace opens its parent container to the subtree admin.
    await pool.execute("UPDATE users SET role='ORG_ADMIN' WHERE id=3");
    expect((await read(3)).nodes).toMatchObject([
      { id: 'p3' },
      { id: 'shared', manageable: false },
      { id: 'container', usable: false },
      { id: 'private', usable: true, manageable: true }
    ]);
    // Move the actor after role resolution. A directory must not combine the old
    // managed subtree with a grant inherited only in the new organization.
    await pool.execute(
      "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (3,'Other',1,1,1)"
    );
    await pool.execute(
      "UPDATE resource_grants SET target_organization_id=3,target_key='ORGANIZATION:3' WHERE id='b'"
    );
    class MovingActor extends AuthorizationService {
      override async nodeDirectoryScope(userId: number) {
        const scope = await super.nodeDirectoryScope(userId);
        await pool.execute('UPDATE users SET organization_id=3 WHERE id=?', [userId]);
        return scope;
      }
    }
    const moving = new ResourceAccessService(db, new MovingActor(db));
    expect((await moving.listVisibleNodes(3)).map(({ node }) => node.id)).toEqual([
      'p3',
      'container',
      'private'
    ]);
    expect((await read(3)).nodes).toMatchObject([{ id: 'p3' }, { id: 'shared' }]);
    expect(await resources.canManageNode(1, 'p2')).toBe(true);
    expect(await resources.canUseNode(1, 'p2')).toBe(false);
    expect((await read(1)).nodes).toMatchObject([
      { id: 'shared' },
      { id: 'container' },
      { id: 'private' }
    ]);
    const community = new ResourceAccessService(
      db,
      new AuthorizationService(db, undefined, async () => true)
    );
    await pool.execute(
      "INSERT INTO nodes(id,owner_type,owner_user_id,registered_address,metadata,created_at,updated_at) VALUES ('admin','PERSONAL',1,'test','{}',1,1)"
    );
    expect(await community.listVisibleNodes(1)).toMatchObject([
      { node: { id: 'admin' }, usable: true, manageable: true }
    ]);
    expect(await community.listVisibleNodes(2)).toEqual([]);
    await pool.execute('UPDATE users SET enabled=0 WHERE id=2');
    expect(await resources.listVisibleNodes(2)).toEqual([]);
  });
});
