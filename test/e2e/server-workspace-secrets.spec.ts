import { expect, test } from '@playwright/test';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { ResourceMutationService } from '../../ee/server/src/rbac/resource-mutation-service.js';
import { createTestMysqlEnvironmentSecretService } from '../support/mysql-environment-secret-service.js';
import type { MysqlEnvironmentSecretService } from '../../ee/server/src/mysql/environment-secret-service.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

const admin = { userId: 1, isAdmin: true } as const;
const member = { userId: 7, isAdmin: false } as const;

async function withWorkspaceDatabase(
  suffix: string,
  options: { readonly connectionLimit?: number } = {},
  run: (pool: Pool, auditPool: Pool) => Promise<void>
): Promise<void> {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const target = resolvePlaywrightTestDatabase(`${runId}-${suffix}-${randomUUID()}`);
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool({
    uri: target.databaseUrl,
    connectionLimit: options.connectionLimit ?? 10,
    waitForConnections: options.connectionLimit !== 1
  });
  const auditPool = mysql.createPool({ uri: target.databaseUrl, connectionLimit: 1 });
  try {
    await prepareMysqlDatabase(pool);
    const connection = await pool.getConnection();
    try {
      await seedDatabase(connection);
    } finally {
      connection.release();
    }
    await run(pool, auditPool);
  } finally {
    await auditPool.end();
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
}

async function seedDatabase(pool: Pool | PoolConnection): Promise<void> {
  await pool.execute(
    `INSERT INTO users
      (id,username,password_hash,must_change_password,enabled,role,organization_id,is_fixed_admin,created_at,updated_at)
     VALUES
      (1,'admin',NULL,FALSE,TRUE,'ADMIN',1,TRUE,1,1),
      (7,'member',NULL,FALSE,TRUE,'MEMBER',11,FALSE,1,1)`
  );
  await pool.execute(
    "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (11,'Team',1,1,1)"
  );
  await pool.execute(
    `INSERT INTO nodes
      (id,registered_by_user_id,owner_type,owner_user_id,owner_organization_id,display_name,registered_address,metadata,disabled,created_at,updated_at)
     VALUES
      ('personal-node',1,'PERSONAL',1,NULL,'Personal Node','127.0.0.1',JSON_OBJECT('nodeAppVersion','0.1.4'),FALSE,1,1),
      ('enterprise-node',1,'ORGANIZATION',NULL,11,'Enterprise Node','127.0.0.1',JSON_OBJECT('nodeAppVersion','0.1.4'),FALSE,1,1)`
  );
  await pool.execute(
    `INSERT INTO workspaces
      (workspace_id,display_name,node_id,owner_type,owner_user_id,owner_organization_id,registered_at)
     VALUES
      ('personal-ws-a','Personal A','personal-node','PERSONAL',1,NULL,1),
      ('personal-ws-b','Personal B','personal-node','PERSONAL',1,NULL,1),
      ('enterprise-ws-a','Enterprise A','enterprise-node','ORGANIZATION',NULL,11,1),
      ('enterprise-ws-b','Enterprise B','enterprise-node','ORGANIZATION',NULL,11,1)`
  );
}

function createPersonalService(pool: Pool): MysqlEnvironmentSecretService {
  return createTestMysqlEnvironmentSecretService(
    new MysqlServerDatabase(pool),
    async (userId, nodeId) => userId === 1 && nodeId === 'personal-node',
    async (userId, nodeId) => userId === 1 && nodeId === 'personal-node',
    async () => [],
    async () => false,
    async (userId, nodeId, workspaceId) =>
      userId === 1 &&
      nodeId === 'personal-node' &&
      (workspaceId === 'personal-ws-a' || workspaceId === 'personal-ws-b'),
    async (userId, nodeId, workspaceId) =>
      userId === 1 &&
      nodeId === 'personal-node' &&
      (workspaceId === 'personal-ws-a' || workspaceId === 'personal-ws-b')
  );
}

function createEnterpriseService(pool: Pool): MysqlEnvironmentSecretService {
  return createTestMysqlEnvironmentSecretService(
    new MysqlServerDatabase(pool),
    async (userId, nodeId) => userId === 1 && nodeId === 'enterprise-node',
    async (userId, nodeId) => userId === 1 && nodeId === 'enterprise-node',
    async (userId) => (userId === 1 ? [11] : []),
    async (userId, organizationId) => userId === 1 && organizationId === 11,
    async (userId, nodeId, workspaceId) =>
      userId === 1 &&
      nodeId === 'enterprise-node' &&
      (workspaceId === 'enterprise-ws-a' || workspaceId === 'enterprise-ws-b'),
    async (userId, nodeId, workspaceId) =>
      userId === 7 && nodeId === 'enterprise-node' && workspaceId === 'enterprise-ws-a'
  );
}

test('Personal and enterprise Workspace secrets cover CRUD, isolation, permissions, and scope precedence', async ({
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Chromium-only MySQL schema coverage');
  await withWorkspaceDatabase('services', {}, async (pool, auditPool) => {
    const personal = createPersonalService(pool);
    const personalNodeOverride = await personal.create(admin, {
      scope: 'NODE',
      nodeId: 'personal-node',
      name: 'RESOLUTION_ORDER',
      value: 'node'
    });
    await personal.create(admin, {
      scope: 'PERSONAL',
      name: 'RESOLUTION_ORDER',
      value: 'personal'
    });
    const personalWorkspace = await personal.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'personal-node',
      workspaceId: 'personal-ws-a',
      name: 'RESOLUTION_ORDER',
      value: 'workspace-a'
    });
    await personal.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'personal-node',
      workspaceId: 'personal-ws-a',
      name: 'WORKSPACE_ONLY',
      value: 'workspace-only'
    });
    const personalOtherWorkspace = await personal.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'personal-node',
      workspaceId: 'personal-ws-b',
      name: 'RESOLUTION_ORDER',
      value: 'workspace-b'
    });
    const personalWithoutWorkspace = await personal.resolve(1, 'personal-node');
    expect(personalWithoutWorkspace.RESOLUTION_ORDER).toBe('personal');
    expect(personalWithoutWorkspace.WORKSPACE_ONLY).toBeUndefined();
    const personalWorkspaceEnvironment = await personal.resolve(
      1,
      'personal-node',
      'personal-ws-a'
    );
    expect(personalWorkspaceEnvironment.RESOLUTION_ORDER).toBe('personal');
    expect(personalWorkspaceEnvironment.WORKSPACE_ONLY).toBe('workspace-only');
    expect(
      (await personal.list(admin, 'personal-node', 'personal-ws-a')).map((secret) => secret.scope)
    ).toEqual(['WORKSPACE', 'WORKSPACE']);
    expect(
      (await personal.list(admin, 'personal-node', 'personal-ws-a'))
        .map((secret) => secret.name)
        .sort()
    ).toEqual(['RESOLUTION_ORDER', 'WORKSPACE_ONLY']);
    const personalReplacement = await personal.replace(
      admin,
      personalOtherWorkspace.id,
      'workspace-b-replaced'
    );
    expect(personalReplacement.workspaceId).toBe('personal-ws-b');
    expect(personalReplacement).not.toHaveProperty('value');
    await expect(personal.reveal(admin, personalOtherWorkspace.id)).resolves.toBe(
      'workspace-b-replaced'
    );
    expect(await personal.remove(admin, personalOtherWorkspace.id)).toBe(true);
    await expect(
      personal.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'personal-node',
        workspaceId: 'enterprise-ws-a',
        name: 'WRONG_OWNER',
        value: 'x'
      })
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    await expect(
      personal.create(admin, {
        scope: 'WORKSPACE',
        workspaceId: 'personal-ws-a',
        name: 'MISSING_NODE',
        value: 'x'
      })
    ).rejects.toThrow('SECRET_SCOPE_INVALID');
    await expect(
      personal.replace({ userId: 7, isAdmin: false }, personalWorkspace.id, 'x')
    ).rejects.toThrow('SECRET_NOT_FOUND');
    await expect(
      personal.reveal({ userId: 7, isAdmin: false }, personalWorkspace.id)
    ).rejects.toThrow('SECRET_NOT_FOUND');
    expect(personalNodeOverride.scope).toBe('NODE');

    const enterprise = createEnterpriseService(pool);
    const organizationSecret = await enterprise.create(admin, {
      scope: 'ORGANIZATION',
      organizationId: 11,
      name: 'ORG_ONLY',
      value: 'organization',
      visibility: 'PUBLIC'
    });
    await enterprise.create(admin, {
      scope: 'ORGANIZATION',
      organizationId: 11,
      name: 'RESOLUTION_ORDER',
      value: 'organization',
      visibility: 'PUBLIC'
    });
    await enterprise.create(admin, {
      scope: 'NODE',
      nodeId: 'enterprise-node',
      name: 'NODE_ONLY',
      value: 'node'
    });
    await enterprise.create(admin, {
      scope: 'NODE',
      nodeId: 'enterprise-node',
      name: 'RESOLUTION_ORDER',
      value: 'node'
    });
    const enterpriseWorkspace = await enterprise.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'enterprise-node',
      workspaceId: 'enterprise-ws-a',
      name: 'RESOLUTION_ORDER',
      value: 'workspace'
    });
    await enterprise.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'enterprise-node',
      workspaceId: 'enterprise-ws-a',
      name: 'WORKSPACE_ONLY',
      value: 'workspace-only'
    });
    const enterpriseOtherWorkspace = await enterprise.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'enterprise-node',
      workspaceId: 'enterprise-ws-b',
      name: 'RESOLUTION_ORDER',
      value: 'workspace-b'
    });
    const memberSecret = await enterprise.create(member, {
      scope: 'PERSONAL',
      name: 'RESOLUTION_ORDER',
      value: 'member-personal'
    });

    const resolved = await enterprise.resolve(7, 'enterprise-node', 'enterprise-ws-a');
    expect(resolved).toMatchObject({
      ORG_ONLY: 'organization',
      NODE_ONLY: 'node',
      WORKSPACE_ONLY: 'workspace-only',
      RESOLUTION_ORDER: 'member-personal'
    });
    const target = { nodeId: 'enterprise-node', workspaceId: 'enterprise-ws-a' };
    const scopes = await enterprise.resolveComposerScopes(7, target);
    expect(await enterprise.composerSecrets.list(7, target, scopes)).toEqual([
      { name: 'NODE_ONLY', scope: 'NODE' },
      { name: 'ORG_ONLY', scope: 'ORGANIZATION' },
      { name: 'RESOLUTION_ORDER', scope: 'PERSONAL' },
      { name: 'WORKSPACE_ONLY', scope: 'WORKSPACE' }
    ]);
    expect(await enterprise.resolveComposerScopes(7)).toEqual({ RESOLUTION_ORDER: 'PERSONAL' });
    await expect(
      enterprise.resolveComposerScopes(7, { ...target, workspaceId: 'enterprise-ws-b' })
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    await expect(enterprise.resolve(7, 'enterprise-node')).rejects.toThrow('NODE_FORBIDDEN');
    expect(enterpriseWorkspace).not.toHaveProperty('value');
    const workspaceSecrets = await enterprise.list(admin, 'enterprise-node', 'enterprise-ws-a');
    expect(
      workspaceSecrets.every(
        (secret) => secret.scope === 'WORKSPACE' && !Object.hasOwn(secret, 'value')
      )
    ).toBe(true);
    const page = await enterprise.listPage(admin, { page: '1', limit: '20' });
    expect(page.secrets).toContainEqual(organizationSecret);
    expect(page.secrets.every((secret) => !Object.hasOwn(secret, 'value'))).toBe(true);
    await expect(enterprise.reveal(admin, organizationSecret.id)).resolves.toBe('organization');
    await expect(enterprise.reveal(member, organizationSecret.id)).rejects.toThrow(
      'SECRET_NOT_FOUND'
    );
    await expect(enterprise.reveal(admin, memberSecret.id)).rejects.toThrow('SECRET_NOT_FOUND');
    await expect(enterprise.reveal(member, memberSecret.id)).resolves.toBe('member-personal');
    await expect(enterprise.reveal(member, enterpriseWorkspace.id)).rejects.toThrow(
      'SECRET_NOT_FOUND'
    );
    const workspaceListOnlyManager = createTestMysqlEnvironmentSecretService(
      new MysqlServerDatabase(pool),
      async () => false,
      async () => false,
      async () => [],
      async () => false,
      async (userId, nodeId, workspaceId) =>
        userId === 9 && nodeId === 'enterprise-node' && workspaceId === 'enterprise-ws-a',
      async () => false
    );
    expect(
      (
        await workspaceListOnlyManager.list(
          { userId: 9, isAdmin: false },
          'enterprise-node',
          'enterprise-ws-a'
        )
      )
        .map((secret) => secret.name)
        .sort()
    ).toEqual(['RESOLUTION_ORDER', 'WORKSPACE_ONLY']);
    await expect(
      workspaceListOnlyManager.reveal({ userId: 9, isAdmin: false }, enterpriseWorkspace.id)
    ).resolves.toBe('workspace');
    expect(
      (await enterprise.list(admin, 'enterprise-node')).some(
        (secret) => secret.scope === 'WORKSPACE'
      )
    ).toBe(false);
    await expect(enterprise.list(member, 'enterprise-node', 'enterprise-ws-a')).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    );
    await expect(
      enterprise.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'enterprise-node',
        workspaceId: 'missing-workspace',
        name: 'WRONG_OWNER',
        value: 'x'
      })
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    await expect(
      enterprise.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'enterprise-node',
        workspaceId: 'enterprise-ws-a',
        name: 'RESOLUTION_ORDER',
        value: 'duplicate'
      })
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    const enterpriseReplacement = await enterprise.replace(
      admin,
      enterpriseOtherWorkspace.id,
      'workspace-b-replaced'
    );
    expect(enterpriseReplacement.workspaceId).toBe('enterprise-ws-b');
    expect(enterpriseReplacement).not.toHaveProperty('value');
    await expect(enterprise.reveal(admin, enterpriseOtherWorkspace.id)).resolves.toBe(
      'workspace-b-replaced'
    );
    expect(await enterprise.remove(admin, enterpriseOtherWorkspace.id)).toBe(true);
    expect(await enterprise.remove(member, memberSecret.id)).toBe(true);
    expect((await enterprise.resolveComposerScopes(7, target)).RESOLUTION_ORDER).toBe('WORKSPACE');
    expect((await enterprise.resolve(7, target.nodeId, target.workspaceId)).RESOLUTION_ORDER).toBe(
      'workspace'
    );
    const database = new MysqlServerDatabase(pool, undefined, auditPool);
    const authorization = new AuthorizationService(database);
    const resources = new ResourceAccessService(database, authorization);
    await new ResourceMutationService(database, authorization, resources).unregisterWorkspace(
      1,
      'enterprise-node',
      'enterprise-ws-a'
    );
    const [workspaceRows] = await pool.query<RowDataPacket[]>(
      "SELECT id FROM environment_secrets WHERE workspace_id='enterprise-ws-a'"
    );
    expect(workspaceRows).toEqual([]);
    // Wait for the asynchronous audit before closing the fixture's pool.
    await expect
      .poll(async () => {
        const [events] = await auditPool.query<RowDataPacket[]>(
          "SELECT event_type FROM audit_events WHERE event_type='workspace.unregistered'"
        );
        return events.length;
      })
      .toBe(1);
    expect(enterpriseWorkspace.workspaceId).toBe('enterprise-ws-a');
  });
});

test('Workspace secrets enforce 16 KiB per value without aggregate count or byte limits', async ({
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Chromium-only MySQL schema coverage');
  await withWorkspaceDatabase('capacity-stored', {}, async (pool) => {
    const personal = createPersonalService(pool);
    const exact = 'x'.repeat(16 * 1024);
    await personal.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'personal-node',
      workspaceId: 'personal-ws-a',
      name: 'MAX_VALUE',
      value: exact
    });
    await expect(
      personal.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'personal-node',
        workspaceId: 'personal-ws-a',
        name: 'TOO_LARGE',
        value: `${exact}x`
      })
    ).rejects.toThrow('SECRET_VALUE_INVALID');
    for (let index = 0; index < 128; index++)
      await personal.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'personal-node',
        workspaceId: 'personal-ws-a',
        name: 'LIMIT_' + index,
        value: 'x'
      });
    expect(Object.keys(await personal.resolve(1, 'personal-node', 'personal-ws-a'))).toHaveLength(
      129
    );
  });

  await withWorkspaceDatabase('capacity-effective', {}, async (pool) => {
    const personal = createPersonalService(pool);
    const value = 'x'.repeat(16_378);
    for (let index = 0; index < 4; index++)
      await personal.create(admin, {
        scope: 'WORKSPACE',
        nodeId: 'personal-node',
        workspaceId: 'personal-ws-a',
        name: `BYTE_${index}`,
        value
      });
    expect(Object.keys(await personal.resolve(1, 'personal-node', 'personal-ws-a'))).toHaveLength(
      4
    );
    await personal.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'personal-node',
      workspaceId: 'personal-ws-a',
      name: 'BYTE_4',
      value: 'x'
    });
    expect(Object.keys(await personal.resolve(1, 'personal-node', 'personal-ws-a'))).toHaveLength(
      5
    );
  });
});

test('Workspace secret transactions create, update, and delete with a single-connection pool', async ({
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Chromium-only MySQL schema coverage');
  await withWorkspaceDatabase(
    'single-connection',
    { connectionLimit: 1 },
    async (pool, auditPool) => {
      const canManageWorkspace = async (userId: number, nodeId: string, workspaceId: string) => {
        const [rows] = await pool.execute<RowDataPacket[]>(
          'SELECT workspace_id FROM workspaces WHERE node_id=? AND workspace_id=?',
          [nodeId, workspaceId]
        );
        return userId === 1 && rows.length === 1;
      };
      const enterprise = createTestMysqlEnvironmentSecretService(
        new MysqlServerDatabase(pool, undefined, auditPool),
        async (userId, nodeId) => {
          const [rows] = await pool.execute<RowDataPacket[]>('SELECT id FROM nodes WHERE id=?', [
            nodeId
          ]);
          return userId === 1 && rows.length === 1;
        },
        async () => false,
        undefined,
        async (userId, organizationId) => {
          const [rows] = await pool.execute<RowDataPacket[]>(
            'SELECT id FROM organizations WHERE id=?',
            [organizationId]
          );
          return userId === 1 && rows.length === 1;
        },
        canManageWorkspace,
        canManageWorkspace
      );
      const personal = createPersonalService(pool);
      const cases = [
        {
          service: enterprise,
          input: { scope: 'WORKSPACE', nodeId: 'enterprise-node', workspaceId: 'enterprise-ws-a' }
        },
        {
          service: personal,
          input: { scope: 'WORKSPACE', nodeId: 'personal-node', workspaceId: 'personal-ws-a' }
        },
        { service: enterprise, input: { scope: 'NODE', nodeId: 'enterprise-node' } },
        { service: personal, input: { scope: 'NODE', nodeId: 'personal-node' } },
        { service: enterprise, input: { scope: 'ORGANIZATION', organizationId: 11 } },
        { service: enterprise, input: { scope: 'PERSONAL' } },
        { service: personal, input: { scope: 'PERSONAL' } }
      ] as const;
      for (const { service, input } of cases) {
        const secret = await service.create(admin, {
          ...input,
          name: 'SINGLE_POOL_TOKEN',
          value: 'fixture-value'
        });
        const updated = await service.replace(admin, secret.id, 'updated-fixture');
        expect(updated.scope).toBe(input.scope);
        expect(updated).not.toHaveProperty('value');
        await expect(service.reveal(admin, secret.id)).resolves.toBe('updated-fixture');
        expect(await service.remove(admin, secret.id)).toBe(true);
      }
    }
  );
});

test('Workspace secret writes reject ownership changes or deletion after authorized reads', async ({
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Chromium-only MySQL schema coverage');
  await withWorkspaceDatabase('ownership-race', {}, async (pool) => {
    const service = createEnterpriseService(pool);
    const secret = await service.create(admin, {
      scope: 'WORKSPACE',
      nodeId: 'enterprise-node',
      workspaceId: 'enterprise-ws-a',
      name: 'RACING_TOKEN',
      value: 'original-fixture'
    });
    let mode: 'MOVE' | 'DELETE' = 'MOVE';
    const racingService = createTestMysqlEnvironmentSecretService(
      new MysqlServerDatabase(pool),
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        if (mode === 'MOVE') {
          await pool.execute(
            "UPDATE environment_secrets SET workspace_id='enterprise-ws-b',owner_key='WORKSPACE:enterprise-ws-b' WHERE id=?",
            [secret.id]
          );
        } else {
          await pool.execute('DELETE FROM environment_secrets WHERE id=?', [secret.id]);
        }
        return true;
      }
    );
    await expect(racingService.replace(admin, secret.id, 'unauthorized-fixture')).rejects.toThrow(
      'SECRET_NOT_FOUND'
    );
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT workspace_id,secret_value FROM environment_secrets WHERE id=?',
      [secret.id]
    );
    expect(rows).toEqual([{ workspace_id: 'enterprise-ws-b', secret_value: 'original-fixture' }]);
    mode = 'DELETE';
    await expect(racingService.remove(admin, secret.id)).rejects.toThrow('SECRET_NOT_FOUND');
    const [auditRows] = await pool.execute<RowDataPacket[]>(
      "SELECT event_type FROM audit_events WHERE event_type IN ('environment_secret_replaced','environment_secret_deleted')"
    );
    expect(auditRows).toEqual([]);
  });
});

test('Temporary secrets keep configured precedence without an aggregate quota', async () => {
  await withWorkspaceDatabase('effective-quota', {}, async (pool) => {
    const store = createPersonalService(pool).composerSecrets;
    const target = { nodeId: 'personal-node', workspaceId: 'personal-ws-a' };
    const block = 'x'.repeat(16 * 1024);
    const effective = { A: block, B: block, C: block, D: block };
    await store.create(1, target, {}, { name: 'A', value: 'short' });
    await store.create(1, target, effective, { name: 'E', value: 'x' });
    await expect(
      store.create(1, target, effective, { name: 'OVER', value: block + 'x' })
    ).rejects.toThrow('SECRET_VALUE_INVALID');
    expect(await store.resolve(1, target, effective)).toEqual({ E: 'x' });
  });
});

test('Temporary environment survives service recreation, respects targets and expires without references', async () => {
  await withWorkspaceDatabase('temporary', {}, async (pool) => {
    const service = createPersonalService(pool);
    const target = { nodeId: 'personal-node', workspaceId: 'personal-ws-a' };
    const other = { ...target, workspaceId: 'personal-ws-b' };
    const lease = await service.composerSecrets.create(1, target, {}, { value: 'fixture-only' });
    expect(lease.name).toMatch(/^TMPKEY_[a-f0-9]{16}$/u);
    expect(lease.expiresAt - Date.now()).toBeGreaterThan(86390000);
    const store = createPersonalService(pool).composerSecrets;
    expect(await store.list(1, target, {})).toEqual([lease]);
    expect(await store.resolve(7, target, {})).toEqual({});
    expect(await store.resolve(1, other, {})).toEqual({});
    expect(await store.resolve(1, target, { [lease.name]: 'configured' })).toEqual({});
    expect(await store.list(1, target, { [lease.name]: 'NODE' })).toEqual([
      { name: lease.name, scope: 'NODE', shadowedTemporaryId: lease.temporaryId }
    ]);
    await store.remove(7, target, lease.temporaryId);
    await store.remove(1, other, lease.temporaryId);
    expect(await store.resolve(1, target, {})).toEqual({ [lease.name]: 'fixture-only' });
    await store.remove(1, target, lease.temporaryId);
    expect(await store.resolve(1, target, {})).toEqual({});
    const draftId = randomUUID();
    const chat = { nodeId: 'personal-node', conversationId: 'chat-a' };
    const item = await store.create(
      1,
      { draftId },
      {},
      { name: 'TEST_KEY', value: 'fixture-only' }
    );
    await store.bindDraft(1, draftId, chat);
    await store.bindDraft(1, draftId, { ...chat, conversationId: 'chat-b' });
    expect(await store.list(1, { draftId }, {})).toEqual([]);
    expect(await store.resolve(1, chat, {})).toEqual({ [item.name]: 'fixture-only' });
    expect(await store.resolve(1, { ...chat, conversationId: 'chat-b' }, {})).toEqual({});
    await expect(store.create(1, chat, {}, { name: item.name, value: 'other' })).rejects.toThrow(
      'SECRET_ALREADY_EXISTS'
    );
    await expect(store.create(1, chat, {}, { name: 'bad-name', value: 'other' })).rejects.toThrow(
      'SECRET_NAME_INVALID'
    );
    await pool.execute('UPDATE temporary_secrets SET expires_at=? WHERE id=?', [
      Date.now(),
      item.temporaryId
    ]);
    expect(await store.list(1, chat, {})).toEqual([]);
    expect(await store.resolve(1, chat, {})).toEqual({});
    await store.cleanup();
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT id FROM temporary_secrets WHERE id=?',
      [item.temporaryId]
    );
    expect(rows).toEqual([]);
  });
});
