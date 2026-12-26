import {
  database,
  modelSettingsDocument,
  input,
  modelServiceRow,
  managementAccess
} from './support/server-mar-agent-model-service-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { AuditEvent } from '../../packages/server-core/src/audit.js';
import { MarAgentModelService as CoreMarAgentModelService } from '../../packages/server-core/src/mar-agent-model-service.js';
import { marAgentStoredModelConfigurationSchema } from '../../packages/protocol/src/index.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
function transactionGate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    async pause() {
      entered.resolve();
      await released.promise;
    }
  };
}
// Models one parent row and its two settings; nonlocking reads see only committed state.
function modelEditDatabase(
  hooks: {
    beforeConnection?(transaction: number): Promise<void> | undefined;
    beforeCommit?(transaction: number): Promise<void> | undefined;
  } = {}
) {
  const modelId = 'editable-model';
  const configKey = `mar_agent_model_config:${modelId}`;
  const inputKey = `mar_agent_resource_input:model:${modelId}`;
  let model: ReturnType<typeof modelServiceRow> | undefined = modelServiceRow(modelId);
  const originalName = model.name;
  let settings = new Map([
    [configKey, '{"version":1,"contextGcMode":"auto","unifiedCompact":false}'],
    [inputKey, '{"useResourceUrl":false}']
  ]);
  let nextTransaction = 0;
  let parentLock: PromiseWithResolvers<void> | undefined;
  const blocked = Promise.withResolvers<number>();
  const committed: number[] = [];
  const rolledBack: number[] = [];
  const settingWrites: string[] = [];
  const affectedRows: number[] = [];
  const audit = vi.fn<(event: AuditEvent) => void>();
  const execute = async (sql: string, values: string[]) => {
    if (sql.startsWith('SELECT sort_order FROM mar_agent_models'))
      return [model && values[0] === modelId ? [{ sort_order: model.sort_order }] : [], []];
    if (sql.includes('LEFT JOIN system_settings model_settings'))
      return [
        model && values[0] === modelId
          ? [{ ...model, model_settings: settings.get(configKey) }]
          : [],
        []
      ];
    if (sql.startsWith('SELECT setting_key,setting_value FROM system_settings'))
      return [
        values.flatMap((key) =>
          settings.has(key) ? [{ setting_key: key, setting_value: settings.get(key) }] : []
        ),
        []
      ];
    throw new Error(`Unexpected pool query: ${sql}`);
  };
  const getConnection = async () => {
    const transaction = ++nextTransaction;
    await hooks.beforeConnection?.(transaction);
    let lock: PromiseWithResolvers<void> | undefined;
    let pendingModel: typeof model;
    let pendingSettings: typeof settings | undefined;
    async function lockParent() {
      if (lock) return;
      while (parentLock) {
        blocked.resolve(transaction);
        await parentLock.promise;
      }
      parentLock = lock = Promise.withResolvers<void>();
      pendingModel = model;
      pendingSettings = new Map(settings);
    }
    return {
      beginTransaction: async () => undefined,
      async execute(sql: string, values: unknown[]) {
        if (
          sql.startsWith('SELECT ') &&
          sql.endsWith('FROM mar_agent_models WHERE id=? FOR UPDATE')
        ) {
          if (values[0] !== modelId) return [[], []];
          await lockParent();
          return [pendingModel ? [pendingModel] : [], []];
        }
        if (sql.startsWith('UPDATE mar_agent_models SET')) {
          if (values.at(-1) !== modelId) return [{ affectedRows: 0 }, []];
          await lockParent(); // UPDATE also takes the row lock, even without an explicit precheck.
          const name = String(values[0]);
          const changed = pendingModel && pendingModel.name !== name ? 1 : 0;
          if (pendingModel) pendingModel = { ...pendingModel, name };
          affectedRows.push(changed);
          return [{ affectedRows: changed }, []];
        }
        if (!pendingSettings) throw new Error(`Parent row not locked before: ${sql}`);
        if (sql.startsWith('DELETE FROM user_mar_agent_model_orders'))
          return [{ affectedRows: 0 }, []];
        if (sql.startsWith('DELETE FROM mar_agent_models')) {
          if (values[0] !== modelId) return [{ affectedRows: 0 }, []];
          pendingModel = undefined;
        } else if (sql.startsWith('DELETE FROM system_settings'))
          pendingSettings.delete(String(values[0]));
        else if (sql.startsWith('INSERT INTO system_settings')) {
          settingWrites.push(String(values[0]));
          pendingSettings.set(String(values[0]), String(values[1]));
        } else throw new Error(`Unexpected transaction query: ${sql}`);
        return [{ affectedRows: 1 }, []];
      },
      async commit() {
        await hooks.beforeCommit?.(transaction);
        if (!pendingSettings) throw new Error('Transaction did not lock the model row');
        model = pendingModel;
        settings = pendingSettings;
        committed.push(transaction);
      },
      async rollback() {
        rolledBack.push(transaction);
      },
      release() {
        if (!lock) return;
        parentLock = undefined;
        lock.resolve();
      }
    };
  };
  const db = { raw: { execute, getConnection }, audit } as unknown as MysqlServerDatabase;
  const service = new MarAgentModelService(db, () => 10, undefined, managementAccess());
  return {
    modelId,
    originalName,
    configKey,
    inputKey,
    service,
    audit,
    committed,
    rolledBack,
    blocked: blocked.promise,
    affectedRows,
    settingWrites,
    state: () => ({ model, settings })
  };
}

describe('MAR Agent model service', () => {
  describe('model edit parent lock', () => {
    it('rejects a stale edit without setting writes or a success event when removal commits first', async () => {
      const editing = transactionGate();
      const db = modelEditDatabase({
        beforeConnection: (transaction) => (transaction === 1 ? editing.pause() : undefined)
      });
      const { modelId, service } = db;
      const update = service.update(7, modelId, {
        name: 'Edited',
        metadata: { useResourceUrl: true }
      });
      const settled = Promise.allSettled([update]);
      try {
        await Promise.race([editing.entered, update]);
        await service.remove(modelId, 7);
        expect(db.state()).toEqual({ model: undefined, settings: new Map() });
        editing.release();
        await expect(update).rejects.toThrow('MAR_AGENT_MODEL_NOT_FOUND');
        expect(db.state()).toEqual({ model: undefined, settings: new Map() });
        expect(db.settingWrites).toEqual([]);
        expect(db.affectedRows).toEqual([]);
        expect(db.committed).toEqual([2]);
        expect(db.rolledBack).toEqual([1]);
        expect(db.audit.mock.calls.map(([event]) => event.eventType)).toEqual(['model.deleted']);
      } finally {
        editing.release();
        await settled;
      }
    });

    it('lets removal wait for a committing edit and clean up both committed settings', async () => {
      const editing = transactionGate();
      const removing = transactionGate();
      const db = modelEditDatabase({
        beforeCommit: (transaction) => (transaction === 1 ? editing : removing).pause()
      });
      const { modelId, service } = db;
      const update = service.update(7, modelId, {
        name: 'Edited',
        contextGcMode: 'off',
        metadata: { useResourceUrl: true }
      });
      let remove: Promise<void> | undefined;
      try {
        await Promise.race([editing.entered, update]);
        remove = service.remove(modelId, 7);
        expect(await Promise.race([db.blocked, removing.entered, remove])).toBe(2);
        expect(db.committed).toEqual([]);
        expect(db.audit).not.toHaveBeenCalled();
        expect(db.state().model?.name).toBe(db.originalName);
        expect(db.state().settings.get(db.inputKey)).toBe('{"useResourceUrl":false}');

        editing.release();
        await expect(update).resolves.toMatchObject({
          id: modelId,
          name: 'Edited',
          contextGcMode: 'off',
          metadata: { useResourceUrl: true }
        });
        expect(db.committed).toEqual([1]);
        expect(JSON.parse(db.state().settings.get(db.configKey)!)).toMatchObject({
          version: 1,
          contextGcMode: 'off'
        });
        expect(JSON.parse(db.state().settings.get(db.inputKey)!)).toEqual({ useResourceUrl: true });
        expect(db.audit.mock.calls.map(([event]) => event.eventType)).toEqual(['model.updated']);

        removing.release();
        await expect(remove).resolves.toBeUndefined();
        expect(db.committed).toEqual([1, 2]);
        expect(db.rolledBack).toEqual([]);
        expect(db.state()).toEqual({ model: undefined, settings: new Map() });
        expect(db.audit.mock.calls.map(([event]) => event.eventType)).toEqual([
          'model.updated',
          'model.deleted'
        ]);
      } finally {
        editing.release();
        removing.release();
        await Promise.allSettled([update, remove]);
      }
    });

    it('commits a same-value edit even when the model UPDATE changes zero rows', async () => {
      const db = modelEditDatabase();
      const { modelId, service } = db;
      await expect(service.update(7, modelId, { name: db.originalName })).resolves.toMatchObject({
        id: modelId,
        name: db.originalName,
        metadata: { useResourceUrl: false }
      });
      expect(db.affectedRows).toEqual([0]);
      expect(db.committed).toEqual([1]);
      expect(db.rolledBack).toEqual([]);
      expect(db.settingWrites).toEqual([db.configKey, db.inputKey]);
      expect(db.audit.mock.calls.map(([event]) => event.eventType)).toEqual(['model.updated']);
    });
  });
  it.each([false, true])(
    'duplicates a model with a server-side key (replacement=%s)',
    async (replace) => {
      const db = database([
        [{ affectedRows: 1 }, []],
        [
          [
            {
              id: 'copy-id',
              name: 'Coding copy',
              protocol: 'ANTHROPIC_MESSAGES',
              base_url: input.baseUrl,
              model_id: input.modelId,
              credential: JSON.stringify({
                type: 'INLINE_API_KEY',
                value: replace ? 'replacement' : 'secret'
              }),
              context_window_tokens: input.contextWindowTokens,
              max_output_tokens: input.maxOutputTokens,
              input_capabilities: '["TEXT","IMAGE"]',
              output_capabilities: '["TEXT"]',
              reasoning_efforts: '[]',
              default_reasoning_effort: 'medium',
              title_generation: 1,
              code_mode: 1,
              enabled: 1,
              sort_order: 8,
              last_tested_at: null,
              last_test_status: 'UNVERIFIED',
              last_test_code: null,
              public_access: 0
            }
          ],
          []
        ]
      ]);
      const access = managementAccess();
      const service = new MarAgentModelService(
        db,
        () => 10,
        () => 'copy-id',
        access
      );
      const { apiKey: _sourceKey, sortOrder: _sourceOrder, ...sourceConfiguration } = input;
      const source = marAgentStoredModelConfigurationSchema.parse({
        ...sourceConfiguration,
        metadata: { useResourceUrl: true },
        id: 'source-id',
        credential: { type: 'INLINE_API_KEY', value: 'secret' }
      });
      vi.spyOn(service, 'stored').mockResolvedValue(source);
      const { apiKey: _apiKey, ...configuration } = input;
      const result = await service.duplicate(7, 'source-id', {
        ...configuration,
        name: 'Coding copy',
        titleGeneration: true,
        codeMode: true,
        sortOrder: 8,
        ...(replace ? { credential: { type: 'INLINE_API_KEY', value: 'replacement' } } : {})
      });
      expect(access.canManageModel).toHaveBeenCalledWith(7, 'source-id');
      expect(result).toMatchObject({
        id: 'copy-id',
        name: 'Coding copy',
        lastTestStatus: 'UNVERIFIED',
        lastTestedAt: null,
        access: 'RESTRICTED',
        ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
        titleGeneration: true,
        codeMode: true,
        metadata: { useResourceUrl: true },
        sortOrder: 8
      });
      const writes = db.raw.execute.mock.calls.filter(([sql]) =>
        String(sql).startsWith('INSERT INTO mar_agent_models')
      );
      expect(writes).toHaveLength(1);
      expect(String(writes[0]?.[0])).toContain('INSERT INTO mar_agent_models');
      expect(writes[0]?.[1]).toContain(
        JSON.stringify({
          type: 'INLINE_API_KEY',
          value: replace ? 'replacement' : 'secret'
        })
      );
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(JSON.stringify(result)).not.toContain('replacement');
      expect(source.credential).toEqual({ type: 'INLINE_API_KEY', value: 'secret' });
    }
  );
  it.each([
    {
      scenario: 'inherits the source proxy',
      overrides: {},
      expectedProxy: 'socks5://source-user:source-password@proxy.example.test:1080',
      protocol: 'ANTHROPIC_MESSAGES' as const
    },
    {
      scenario: 'replaces the source proxy',
      overrides: { socks5Url: 'socks5://replacement.example.test:1080' },
      expectedProxy: 'socks5://replacement.example.test:1080',
      protocol: 'ANTHROPIC_MESSAGES' as const
    },
    {
      scenario: 'clears the source proxy',
      overrides: { socks5Url: null },
      expectedProxy: undefined,
      protocol: 'ANTHROPIC_MESSAGES' as const
    },
    {
      scenario: 'switches to a credential reference without inheriting the proxy',
      overrides: {
        protocol: 'OPENAI_RESPONSES' as const,
        baseUrl: 'https://api.openai.com/v1',
        credential: { type: 'CREDENTIAL_REF' as const, credentialId: 'credential-1' }
      },
      expectedProxy: undefined,
      protocol: 'OPENAI_RESPONSES' as const
    }
  ])('duplicates with SOCKS5 settings and $scenario', async (scenario) => {
    const sourceProxy = 'socks5://source-user:source-password@proxy.example.test:1080';
    const summarySettings =
      scenario.protocol === 'OPENAI_RESPONSES'
        ? { version: 1, hostedWebSearch: false, responsesPreviousResponseId: false }
        : { version: 1 };
    const db = database([
      [{ affectedRows: 1 }, []],
      [
        [
          modelServiceRow('copy-id', {
            protocol: scenario.protocol,
            modelSettings: summarySettings
          })
        ],
        []
      ]
    ]);
    const credentialScopes = {
      assertModelCredentialBinding: vi.fn(async () => undefined),
      assertCredentialTarget: vi.fn(async () => undefined)
    };
    const service = new CoreMarAgentModelService(
      db,
      () => 10,
      () => 'copy-id',
      managementAccess(),
      credentialScopes
    );
    const { apiKey: _sourceKey, sortOrder: _sourceOrder, ...sourceConfiguration } = input;
    const source = marAgentStoredModelConfigurationSchema.parse({
      ...sourceConfiguration,
      id: 'source-id',
      credential: { type: 'INLINE_API_KEY', value: 'source-secret' },
      socks5Url: sourceProxy
    });
    vi.spyOn(service, 'stored').mockResolvedValue(source);
    const { apiKey: _apiKey, ...configuration } = input;
    const result = await service.duplicate(7, 'source-id', {
      ...configuration,
      ...scenario.overrides,
      name: 'Proxy copy'
    });

    const savedSettings = modelSettingsDocument(db.raw.execute, 'copy-id') as Record<
      string,
      unknown
    >;
    if (scenario.expectedProxy === undefined) expect(savedSettings).not.toHaveProperty('socks5Url');
    else expect(savedSettings.socks5Url).toBe(scenario.expectedProxy);
    expect(result).not.toHaveProperty('socks5Url');
    expect(JSON.stringify(result)).not.toContain(sourceProxy);
    expect(JSON.stringify(result)).not.toContain('source-password');
    if (scenario.expectedProxy === undefined) expect(result).not.toHaveProperty('proxyConfigured');
    else expect(result).toHaveProperty('proxyConfigured', true);
  });
  it('requires source management permission before reading or copying secrets', async () => {
    const db = database();
    const access = managementAccess();
    access.canManageModel.mockResolvedValue(false);
    const service = new MarAgentModelService(db, undefined, undefined, access);
    const stored = vi.spyOn(service, 'stored');
    await expect(service.duplicate(7, 'source-id', input)).rejects.toThrow(
      'MODEL_RESOURCE_ADMIN_REQUIRED'
    );
    expect(stored).not.toHaveBeenCalled();
    expect(db.raw.execute).not.toHaveBeenCalled();
  });
  it('fails without writing when the source has disappeared', async () => {
    const db = database([[[], []]]);
    const service = new MarAgentModelService(db, undefined, undefined, managementAccess());
    await expect(service.duplicate(7, 'missing-id', input)).rejects.toThrow(
      'MAR_AGENT_MODEL_NOT_FOUND'
    );
    expect(db.connection.beginTransaction).not.toHaveBeenCalled();
  });
  it('revalidates an inherited OAuth reference against the new model ownership', async () => {
    const db = database();
    const scopes = {
      assertModelCredentialBinding: vi.fn(async () => {
        throw new Error('CODEX_CREDENTIAL_SCOPE_CONFLICT');
      })
    };
    const service = new MarAgentModelService(
      db,
      undefined,
      undefined,
      { ...managementAccess(), lockOwnership: vi.fn() },
      scopes
    );
    const credential = { type: 'CREDENTIAL_REF' as const, credentialId: 'team-credential' };
    const { apiKey: _sourceKey, sortOrder: _sourceOrder, ...sourceConfiguration } = input;
    vi.spyOn(service, 'stored').mockResolvedValue(
      marAgentStoredModelConfigurationSchema.parse({
        ...sourceConfiguration,
        id: 'source-id',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        credential
      })
    );
    const { apiKey: _apiKey, ...configuration } = input;
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 };
    await expect(
      service.duplicate(7, 'source-id', {
        ...configuration,
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        ownership
      })
    ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_CONFLICT');
    expect(scopes.assertModelCredentialBinding).toHaveBeenCalledWith(
      7,
      'team-credential',
      undefined,
      ownership,
      db.connection
    );
    expect(db.connection.rollback).toHaveBeenCalledOnce();
    expect(db.connection.commit).not.toHaveBeenCalled();
    expect(db.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO mar_agent_models'),
      expect.anything()
    );
  });
  it('copies an OAuth reference through the existing creation checks, not its token', async () => {
    const db = database([
      [{ affectedRows: 1 }, []],
      [
        [
          {
            id: 'copy-id',
            name: 'OAuth copy',
            protocol: 'OPENAI_RESPONSES',
            base_url: 'https://chatgpt.com/backend-api/codex',
            model_id: 'coding',
            credential: JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'team-credential' }),
            context_window_tokens: 200000,
            max_output_tokens: 16384,
            input_capabilities: '["TEXT"]',
            output_capabilities: '["TEXT"]',
            reasoning_efforts: '[]',
            default_reasoning_effort: 'medium',
            enabled: 1,
            sort_order: 1,
            last_test_status: 'UNVERIFIED',
            public_access: 0
          }
        ],
        []
      ]
    ]);
    const scopes = {
      assertModelCredentialBinding: vi.fn(async () => undefined),
      assertCredentialTarget: vi.fn(async () => undefined)
    };
    const service = new MarAgentModelService(
      db,
      () => 10,
      () => 'copy-id',
      managementAccess(),
      scopes
    );
    const { apiKey: _key, sortOrder: _sortOrder, ...configuration } = input;
    const credential = { type: 'CREDENTIAL_REF' as const, credentialId: 'team-credential' };
    const source = marAgentStoredModelConfigurationSchema.parse({
      ...configuration,
      id: 'source-id',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      credential
    });
    vi.spyOn(service, 'stored').mockResolvedValue(source);
    const result = await service.duplicate(7, source.id, {
      ...source,
      name: 'OAuth copy',
      credential: undefined,
      sortOrder: 1
    });
    expect(result).toMatchObject({
      id: 'copy-id',
      credentialType: 'CREDENTIAL_REF',
      lastTestStatus: 'UNVERIFIED'
    });
    expect(result).not.toHaveProperty('credential');
    expect(scopes.assertModelCredentialBinding).toHaveBeenCalledWith(
      7,
      'team-credential',
      undefined,
      {
        ownerType: 'PERSONAL',
        ownerUserId: 7
      },
      db.connection
    );
    expect(scopes.assertCredentialTarget).toHaveBeenCalledWith(
      7,
      'team-credential',
      source.baseUrl
    );
    const insert = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).startsWith('INSERT INTO mar_agent_models')
    );
    expect(insert?.[1]).toContain(JSON.stringify(credential));
    const callsBeforeInvalidDuplicate = db.raw.execute.mock.calls.length;
    await expect(service.duplicate(7, source.id, { ...configuration })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    expect(db.raw.execute.mock.calls).toHaveLength(callsBeforeInvalidDuplicate);
  });
  it.each(
    [true, false].flatMap((hostedWebSearch) => [
      ...[true, false].map((responsesPreviousResponseId) => ({
        hostedWebSearch,
        responsesPreviousResponseId,
        responsesTransport: { transport: 'HTTP' as const, httpVersion: '1.1' as const }
      })),
      ...[true, false].map((responsesPreviousResponseId) => ({
        hostedWebSearch,
        responsesPreviousResponseId,
        responsesTransport: { transport: 'WEBSOCKET' as const }
      }))
    ])
  )(
    'persists and reads X subscription search $hostedWebSearch and continuation $responsesPreviousResponseId over $responsesTransport.transport',
    async ({ hostedWebSearch, responsesTransport, responsesPreviousResponseId }) => {
      const row = {
        ...Object.fromEntries(
          Object.entries(input)
            .filter(([key]) => key !== 'apiKey' && key !== 'hostedWebSearch')
            .map(([key, value]) => [
              key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
              Array.isArray(value) ? JSON.stringify(value) : value
            ])
        ),
        id: 'grok-id',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://cli-chat-proxy.grok.com/v1',
        credential: JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'grok-credential' }),
        modelSettings: {
          version: 1,
          hostedWebSearch: !hostedWebSearch,
          serviceTier: 'default',
          responsesTransport,
          responsesPreviousResponseId: false
        }
      };
      const updatedRow = {
        ...row,
        modelSettings: {
          version: 1,
          hostedWebSearch,
          serviceTier: 'default',
          responsesTransport,
          responsesPreviousResponseId
        }
      };
      const db = database([
        [[row], []],
        [[row], []],
        [[{ sort_order: 0 }], []],
        [{ affectedRows: 1 }, []],
        [[updatedRow], []],
        [[updatedRow], []]
      ]);
      const service = new CoreMarAgentModelService(db, Date.now, undefined, managementAccess(), {
        assertModelCredentialBinding: vi.fn()
      });
      expect(
        await service.update(7, 'grok-id', { hostedWebSearch, responsesPreviousResponseId })
      ).toMatchObject({
        hostedWebSearch,
        responsesPreviousResponseId
      });
      expect(modelSettingsDocument(db.raw.execute, 'grok-id')).toEqual({
        version: 1,
        unifiedCompact: false,
        responsesNativeVideo: false,
        contextGcMode: 'off',
        hostedWebSearch,
        serviceTier: 'default',
        responsesTransport,
        responsesPreviousResponseId
      });
      expect(await service.stored('grok-id')).toMatchObject({
        hostedWebSearch,
        responsesTransport,
        responsesPreviousResponseId
      });
    }
  );
  it.each([
    { responsesTransport: { transport: 'WEBSOCKET' }, serviceTier: 'priority' },
    { responsesTransport: { transport: 'HTTP', httpVersion: '2' } },
    { baseUrl: 'https://api.x.ai/v1' }
  ])('rejects unsupported X subscription settings before writing: %j', async (settings) => {
    const db = database();
    const service = new CoreMarAgentModelService(db, Date.now, undefined, managementAccess(), {
      assertModelCredentialBinding: vi.fn()
    });
    await expect(
      service.create(7, {
        ...input,
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://cli-chat-proxy.grok.com/v1',
        credential: { type: 'CREDENTIAL_REF', credentialId: 'xai-credential' },
        ...settings
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
    expect(db.raw.execute).not.toHaveBeenCalled();
  });
  it.each(
    [
      'https://chatgpt.com/backend-api/codex',
      'https://api.openai.com/v1',
      'https://cli-chat-proxy.grok.com/v1'
    ].flatMap((baseUrl) =>
      (baseUrl === 'https://cli-chat-proxy.grok.com/v1' ? ['1.1'] : ['1.1', '2']).map(
        (httpVersion) => ({
          baseUrl,
          httpVersion
        })
      )
    )
  )(
    'persists HTTP continuation for $baseUrl HTTP/$httpVersion',
    async ({ baseUrl, httpVersion }) => {
      const row = {
        ...Object.fromEntries(
          Object.entries(input)
            .filter(([key]) => key !== 'apiKey' && key !== 'hostedWebSearch')
            .map(([key, value]) => [
              key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
              Array.isArray(value) ? JSON.stringify(value) : value
            ])
        ),
        id: 'http-model',
        protocol: 'OPENAI_RESPONSES',
        base_url: baseUrl,
        credential: JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'credential-1' })
      };
      const db = database([
        [{ affectedRows: 1 }, []],
        [[row], []]
      ]);
      const service = new CoreMarAgentModelService(
        db,
        Date.now,
        () => 'http-model',
        managementAccess(),
        {
          assertModelCredentialBinding: vi.fn(),
          assertCredentialTarget: vi.fn(),
          assertStoredCredentialTarget: vi.fn()
        }
      );
      await expect(
        service.create(7, {
          ...input,
          protocol: 'OPENAI_RESPONSES',
          baseUrl,
          credential: { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
          responsesTransport: { transport: 'HTTP', httpVersion },
          responsesPreviousResponseId: true
        })
      ).resolves.toMatchObject({
        responsesPreviousResponseId: true,
        responsesTransport: { transport: 'HTTP', httpVersion }
      });
      const insert = db.raw.execute.mock.calls.find(([sql]) =>
        String(sql).startsWith('INSERT INTO mar_agent_models')
      )!;
      expect(modelSettingsDocument(db.raw.execute, 'http-model')).toEqual({
        version: 1,
        unifiedCompact: false,
        responsesNativeVideo: false,
        contextGcMode: 'off',
        hostedWebSearch: false,
        responsesTransport: { transport: 'HTTP', httpVersion },
        responsesPreviousResponseId: true
      });
      expect(String(insert[0])).not.toContain('responses_transport');
      expect(String(insert[0])).not.toContain('responses_previous_response_id');
      expect(String(insert[0]).match(/\?/gu)).toHaveLength((insert[1] as unknown[]).length);
    }
  );
  it('ignores the retired high-density database value in enterprise model summaries', async () => {
    const db = database([
      [
        [
          {
            id: 'coding-id',
            name: 'Coding',
            protocol: 'ANTHROPIC_MESSAGES',
            base_url: 'https://gateway.example.test',
            model_id: 'coding',
            context_window_tokens: 200000,
            max_output_tokens: 16384,
            input_capabilities: '["TEXT"]',
            output_capabilities: '["TEXT"]',
            reasoning_efforts: '[]',
            default_reasoning_effort: 'medium',
            title_generation: 0,
            code_mode: 0,
            high_density_compaction: 1,
            enabled: 1,
            sort_order: 0,
            last_tested_at: null,
            last_test_status: 'UNVERIFIED',
            last_test_code: null,
            public_access: 0
          }
        ],
        []
      ]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, managementAccess());

    const summaries = await service.list();
    expect(summaries).toEqual([expect.objectContaining({ id: 'coding-id' })]);
    expect(summaries[0]).not.toHaveProperty('highDensityCompaction');
    const modelQuery = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).includes('FROM mar_agent_models')
    );
    expect(String(modelQuery?.[0])).not.toContain('high_density_compaction');
  });
  it('creates an independent connection and never returns its key', async () => {
    const db = database([
      [{ affectedRows: 1 }, []],
      [
        [
          {
            id: 'coding-id',
            name: 'Coding',
            protocol: 'ANTHROPIC_MESSAGES',
            base_url: 'https://gateway.example.test',
            model_id: 'coding',
            context_window_tokens: 200000,
            max_output_tokens: 16384,
            input_capabilities: '["TEXT","IMAGE"]',
            output_capabilities: '["TEXT"]',
            reasoning_efforts: '[]',
            default_reasoning_effort: 'medium',
            conversation_model: 0,
            subagent_model: 1,
            enabled: 1,
            sort_order: 0,
            last_tested_at: null,
            last_test_status: 'UNVERIFIED',
            last_test_code: null,
            public_access: 0
          }
        ],
        []
      ]
    ]);
    const service = new MarAgentModelService(
      db,
      () => 10,
      () => 'coding-id'
    );
    const result = await service.create(7, {
      ...input,
      conversationModel: false,
      subagentModel: true
    });
    expect(result).toMatchObject({
      id: 'coding-id',
      conversationModel: false,
      subagentModel: true,
      credentialType: 'INLINE_API_KEY',
      credentialConfigured: true,
      sortOrder: 0,
      access: 'RESTRICTED',
      ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
      defaultReasoningEffort: 'medium'
    });
    const insert = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).startsWith('INSERT INTO mar_agent_models')
    )!;
    expect((insert[1] as unknown[])[13]).toBe(false);
    expect((insert[1] as unknown[])[14]).toBe(true);
    expect(String(insert[0])).toContain('default_reasoning_effort');
    expect(insert[1]).toContain('medium');
    expect(insert[1]).toContain('PERSONAL');
    expect(insert[1]).toContain(7);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
