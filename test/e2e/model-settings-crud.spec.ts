import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import { expect, test } from '@playwright/test';
import mysql from 'mysql2/promise';
import { MarAgentModelService } from '../../packages/server-core/src/mar-agent-model-service.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { MarAgentModelService as EnterpriseMarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';

test('enterprise model summaries preserve Subagent usage after saving and reloading', async () => {
  const server = await createEnterpriseTestServer('model-subagent-usage');
  const pool = mysql.createPool(server.databaseUrl);
  const database = { raw: pool } as MysqlServerDatabase;
  const models = new EnterpriseMarAgentModelService(database, Date.now, () => 'subagent-model');
  try {
    const [users] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT id FROM users WHERE is_fixed_admin=TRUE'
    );
    const userId = Number(users[0]!['id']);
    const created = await models.create(userId, {
      name: 'Subagent model',
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://models.example.test',
      credential: { type: 'INLINE_API_KEY', value: 'fixture-secret' },
      modelId: 'upstream-model',
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      enabled: true
    });
    expect(created.subagentModel).toBe(false);
    expect(created.unifiedCompact).toBe(false);

    for (const subagentModel of [true, false]) {
      expect(await models.update(userId, created.id, { subagentModel })).toMatchObject({
        id: created.id,
        conversationModel: true,
        subagentModel
      });
      const reader = new EnterpriseMarAgentModelService(database);
      for (const summaries of [
        await reader.listManagedForUser(userId),
        await reader.listForUser(userId)
      ]) {
        expect(summaries).toEqual([
          expect.objectContaining({ id: created.id, conversationModel: true, subagentModel })
        ]);
      }
      expect(await reader.stored(created.id)).toMatchObject({ subagentModel });
      expect(await reader.update(userId, created.id, { name: 'Renamed model' })).toMatchObject({
        subagentModel
      });
    }
  } finally {
    await pool.end();
    await server.close();
  }
});

test('user catalogs distinguish authorized models without renaming stored configurations', async () => {
  const server = await createEnterpriseTestServer('user-model-names');
  const pool = mysql.createPool(server.databaseUrl);
  try {
    const [users] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT id FROM users WHERE is_fixed_admin=TRUE'
    );
    const user = Number(users[0]!.id);
    await pool.execute("UPDATE users SET locale='zh-CN' WHERE id=?", [user]);
    await pool.execute(
      `INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES(11,'East',1,1,1),(12,'West',1,1,1),(13,'Lab',11,1,1),(14,'Lab',12,1,1)`
    );
    const database = { raw: pool } as MysqlServerDatabase;
    const authorization = new AuthorizationService(database);
    const credentials = new CodexCredentialService(database, { authorization });
    const access = new ResourceAccessService(database, authorization, Date.now, credentials);
    const grants = new ResourceGrantService(database, authorization, credentials);
    const models = new EnterpriseMarAgentModelService(
      database,
      Date.now,
      undefined,
      access,
      credentials
    );
    const input = {
      name: 'Alpha',
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://models.example.test',
      credential: { type: 'INLINE_API_KEY', value: 'fixture' },
      modelId: 'upstream',
      contextWindowTokens: 200000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      enabled: true
    };
    const personal = await models.create(user, input);
    const org = async (ownerOrganizationId: number) =>
      (
        await models.create(user, {
          ...input,
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId }
        })
      ).id;
    const east = await org(13),
      west = await org(14);
    const grant = (id: string) =>
      grants.createGrant(user, 'MODEL', id, null, { targetType: 'USER', targetUserId: user });
    const expectCatalog = async (expected: string[]) => {
      for (const catalog of [
        await models.listForUser(user),
        await models.runtimeConfigurationsForUser(user)
      ]) {
        expect(catalog.map((m) => m.name).sort()).toEqual([...expected].sort());
      }
    };
    await expectCatalog(['Alpha']);
    await grant(east);
    await expectCatalog(['Alpha（个人）', 'Alpha（Lab）']);
    const westGrant = await grant(west);
    await models.reorderForUser(user, { modelIds: [west, personal.id, east] });
    const visible = await models.listForUser(user);
    expect(visible.map((m) => m.name)).toEqual([
      'Alpha（West / Lab）',
      'Alpha（个人）',
      'Alpha（East / Lab）'
    ]);
    const runtime = await models.runtimeConfigurationsForUser(user);
    for (const { id, name } of visible)
      expect(runtime).toContainEqual(expect.objectContaining({ id, name, modelId: 'upstream' }));
    expect((await models.listManagedForUser(user)).map((m) => m.name)).toEqual([
      'Alpha',
      'Alpha',
      'Alpha'
    ]);
    await grants.removeGrant(user, westGrant);
    await expectCatalog(['Alpha（个人）', 'Alpha（Lab）']);
    await pool.execute('UPDATE mar_agent_models SET enabled=0 WHERE id=?', [east]);
    await expectCatalog(['Alpha']);
  } finally {
    await pool.end();
    await server.close();
  }
});

test('model settings follow transactional create, duplicate, update and deletion', async () => {
  const server = await createEnterpriseTestServer('model-settings-crud');
  const pool = mysql.createPool(server.databaseUrl);
  const ids = ['m'.repeat(128), 'copy-model'];
  let rejectSettingsWrite = false;
  const faultInjectionPool = new Proxy(pool, {
    get(target, property) {
      if (property === 'getConnection')
        return async () => {
          const connection = await target.getConnection();
          return new Proxy(connection, {
            get(current, key) {
              const member: unknown = Reflect.get(current, key, current);
              if (key === 'execute' && typeof member === 'function')
                return (...args: unknown[]) => {
                  if (
                    rejectSettingsWrite &&
                    String(args[0]).startsWith('INSERT INTO system_settings')
                  )
                    throw new Error('injected settings failure');
                  return Reflect.apply(member, current, args);
                };
              return typeof member === 'function' ? member.bind(current) : member;
            }
          });
        };
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    }
  });
  const models = new MarAgentModelService({ raw: faultInjectionPool }, Date.now, () =>
    ids.shift()!
  );
  try {
    const [users] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT id FROM users WHERE is_fixed_admin=TRUE'
    );
    const userId = Number(users[0]!['id']);
    const input = {
      name: 'Settings Source',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://models.example.test/v1',
      credential: { type: 'INLINE_API_KEY', value: 'fixture-secret' },
      socks5Url: 'socks5://fixture-user:fixture-pass@proxy.invalid:1080',
      modelId: 'upstream-fast-model',
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      inputCapabilities: ['TEXT', 'AUDIO', 'VIDEO'],
      responsesNativeVideo: true,
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: true,
      serviceTier: 'priority',
      responsesTransport: { transport: 'HTTP', httpVersion: '2' },
      responsesPreviousResponseId: true,
      unifiedCompact: true,
      contextGcMode: 'auto',
      enabled: true,
      sortOrder: 0
    };
    const created = await models.create(userId, input);
    expect(created).toMatchObject({
      id: 'm'.repeat(128),
      unifiedCompact: true,
      contextGcMode: 'auto',
      modelId: input.modelId,
      serviceTier: 'priority'
    });
    const {
      socks5Url: _proxy,
      contextGcMode: _mode,
      responsesNativeVideo: _native,
      ...duplicateInput
    } = input;
    const copy = await models.duplicate(userId, created.id, {
      ...duplicateInput,
      name: 'Settings Copy'
    });
    expect(copy).toMatchObject({
      id: 'copy-model',
      inputCapabilities: input.inputCapabilities,
      responsesNativeVideo: true,
      unifiedCompact: true,
      contextGcMode: 'auto',
      modelId: input.modelId,
      serviceTier: 'priority'
    });
    await models.update(userId, created.id, {
      name: 'Updated Source',
      serviceTier: 'flex',
      contextGcMode: 'off'
    });
    expect(JSON.stringify(await models.listManagedForUser(userId))).not.toContain(input.socks5Url);
    expect(await models.connectionDetails(userId, created.id)).toEqual({
      socks5Url: input.socks5Url
    });
    expect(await models.connectionDetails(userId, copy.id)).toEqual({ socks5Url: input.socks5Url });
    await models.update(userId, copy.id, { socks5Url: null });
    expect(await models.connectionDetails(userId, copy.id)).toEqual({ socks5Url: null });
    expect(await models.stored(created.id)).toMatchObject({
      name: 'Updated Source',
      inputCapabilities: input.inputCapabilities,
      responsesNativeVideo: true,
      unifiedCompact: true,
      contextGcMode: 'off',
      serviceTier: 'flex'
    });

    rejectSettingsWrite = true;
    await expect(
      models.update(userId, created.id, {
        name: 'Must Roll Back',
        serviceTier: 'priority',
        unifiedCompact: false
      })
    ).rejects.toThrow('injected settings failure');
    rejectSettingsWrite = false;
    expect(await models.stored(created.id)).toMatchObject({
      name: 'Updated Source',
      unifiedCompact: true,
      serviceTier: 'flex'
    });
    await models.update(userId, created.id, { unifiedCompact: false });
    const reloaded = new MarAgentModelService({ raw: pool });
    expect(await reloaded.stored(created.id)).toMatchObject({ unifiedCompact: false });
    expect(await reloaded.listManagedForUser(userId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: created.id, unifiedCompact: false }),
        expect.objectContaining({ id: copy.id, unifiedCompact: true })
      ])
    );
    await models.update(userId, copy.id, {
      inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO'],
      responsesNativeVideo: false
    });
    expect((await reloaded.stored(copy.id)).responsesNativeVideo).toBe(false);
    await expect(
      models.update(userId, copy.id, { inputCapabilities: ['TEXT', 'VIDEO'] })
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
    await models.remove(created.id, userId);
    await models.remove(copy.id, userId);
    const [settings] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT setting_key FROM system_settings WHERE setting_key IN (?,?)',
      [`mar_agent_model_config:${created.id}`, `mar_agent_model_config:${copy.id}`]
    );
    expect(settings).toEqual([]);
  } finally {
    await pool.end();
    await server.close();
  }
});

test('model row and protocol settings are projected from one database snapshot during concurrent update', async () => {
  const server = await createEnterpriseTestServer('model-settings-snapshot');
  const pool = mysql.createPool(server.databaseUrl);
  const input = {
    name: 'Snapshot model',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://example.invalid/v1',
    credential: { type: 'INLINE_API_KEY', value: 'test-key' },
    modelId: 'snapshot-model',
    contextWindowTokens: 8192,
    maxOutputTokens: 1024,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    enabled: true,
    hostedWebSearch: true
  };
  try {
    const writer = new MarAgentModelService({ raw: pool } as never, Date.now, () => 'snapshot-id');
    await writer.create(1, input);
    let injected = false;
    const intercepted = new Proxy(pool, {
      get(target, key) {
        if (key === 'execute')
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(target.execute, target, args);
            if (!injected && typeof args[0] === 'string' && args[0].includes('AS model_settings')) {
              injected = true;
              const connection = await pool.getConnection();
              try {
                await connection.beginTransaction();
                await connection.execute(
                  "UPDATE mar_agent_models SET protocol='ANTHROPIC_MESSAGES' WHERE id='snapshot-id'"
                );
                await connection.execute(
                  "UPDATE system_settings SET setting_value=CAST(? AS JSON) WHERE setting_key='mar_agent_model_config:snapshot-id'",
                  ['{"version":1}']
                );
                await connection.commit();
              } catch (error) {
                await connection.rollback();
                throw error;
              } finally {
                connection.release();
              }
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const reader = new MarAgentModelService({ raw: intercepted } as never);
    const models = await reader.list();
    expect(injected).toBe(true);
    expect(models).toEqual([
      expect.objectContaining({
        id: 'snapshot-id',
        protocol: 'OPENAI_RESPONSES',
        hostedWebSearch: true
      })
    ]);
    await expect(writer.list()).resolves.toEqual([
      expect.objectContaining({ id: 'snapshot-id', protocol: 'ANTHROPIC_MESSAGES' })
    ]);
  } finally {
    await pool.end();
    await server.close();
  }
});
