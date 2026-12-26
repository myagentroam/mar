import {
  database,
  modelSettingsDocument,
  input,
  modelServiceRow,
  managementAccess
} from './support/server-mar-agent-model-service-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { MarAgentModelService as CoreMarAgentModelService } from '../../packages/server-core/src/mar-agent-model-service.js';
import { type CodexModelCatalog } from '../../packages/protocol/src/index.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';

describe('MAR Agent model service', () => {
  it('stores SOCKS5 proxy settings privately and preserves or clears them on update', async () => {
    const modelId = 'proxy-model';
    const socks5Url = 'socks5://proxy-user:proxy-password@proxy.example.test:1080';
    const row = modelServiceRow(modelId, { modelSettings: { version: 1, socks5Url } });
    const responses: unknown[] = [
      [{ affectedRows: 1 }, []],
      [[row], []],
      [[row], []],
      [[row], []]
    ];
    const db = database(responses);
    const access = managementAccess();
    const service = new CoreMarAgentModelService(
      db,
      () => 10,
      () => modelId,
      access,
      { assertModelCredentialBinding: vi.fn(async () => undefined) }
    );
    const summary = await service.create(7, { ...input, socks5Url });

    expect(summary).toHaveProperty('proxyConfigured', true);
    expect(summary).not.toHaveProperty('socks5Url');
    expect(JSON.stringify(summary)).not.toContain(socks5Url);
    expect(modelSettingsDocument(db.raw.execute, modelId)).toMatchObject({ socks5Url });
    await expect(service.stored(modelId)).resolves.toMatchObject({ socks5Url });
    await expect(service.connectionDetails(7, modelId)).resolves.toEqual({ socks5Url });
    expect(access.canManageModel).toHaveBeenCalledWith(7, modelId);

    access.canManageModel.mockResolvedValue(false);
    const queryCountBeforeDeniedRead = db.raw.execute.mock.calls.length;
    await expect(service.connectionDetails(8, modelId)).rejects.toThrow(
      'MODEL_RESOURCE_ADMIN_REQUIRED'
    );
    expect(db.raw.execute.mock.calls).toHaveLength(queryCountBeforeDeniedRead);

    access.canManageModel.mockResolvedValue(true);
    const queueUpdate = () => {
      responses.push(
        [[row], []],
        [[row], []],
        [[{ sort_order: 0 }], []],
        [{ affectedRows: 1 }, []],
        [[row], []]
      );
    };
    const latestSettings = () => {
      const writes = db.raw.execute.mock.calls.filter(
        ([sql, parameters]) =>
          String(sql).startsWith('INSERT INTO system_settings') &&
          Array.isArray(parameters) &&
          parameters[0] === `mar_agent_model_config:${modelId}`
      );
      const latest = writes.at(-1);
      return JSON.parse(String((latest?.[1] as unknown[])[1])) as Record<string, unknown>;
    };

    queueUpdate();
    await service.update(7, modelId, { name: 'Updated proxy model' });
    expect(latestSettings().socks5Url).toBe(socks5Url);
    queueUpdate();
    const updatedSummary = await service.update(7, modelId, { socks5Url: null });
    expect(latestSettings()).not.toHaveProperty('socks5Url');
    expect(updatedSummary).not.toHaveProperty('socks5Url');
    responses.push([[row], []]);
    await expect(service.connectionDetails(7, modelId)).resolves.toEqual({ socks5Url: null });
  });
  it('generates a compact model configuration ID by default', async () => {
    let generatedId = '';
    const settings = new Map<string, string>();
    const execute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
      const statement = String(sql);
      const values = Array.isArray(parameters) ? parameters : [];
      if (statement.includes('LEFT JOIN system_settings model_settings'))
        return [
          [
            {
              id: generatedId,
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
              enabled: 1,
              sort_order: 0,
              last_tested_at: null,
              last_test_status: 'UNVERIFIED',
              last_test_code: null,
              public_access: 0,
              model_settings: settings.get(`mar_agent_model_config:${generatedId}`) ?? null
            }
          ],
          []
        ] as never;
      if (statement.includes('system_settings')) {
        if (statement.startsWith('SELECT'))
          return [
            [...settings]
              .filter(([key]) => values.includes(key))
              .map(([setting_key, setting_value]) => ({ setting_key, setting_value })),
            []
          ] as never;
        if (statement.startsWith('INSERT')) settings.set(String(values[0]), String(values[1]));
        return [{ affectedRows: 1 }, []] as never;
      }
      if (statement.startsWith('INSERT INTO mar_agent_models')) {
        generatedId = String(parameters?.[0]);
        return [{ affectedRows: 1 }, []] as never;
      }
      return [
        [
          {
            id: generatedId,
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
            enabled: 1,
            sort_order: 0,
            last_tested_at: null,
            last_test_status: 'UNVERIFIED',
            last_test_code: null,
            public_access: 0
          }
        ],
        []
      ] as never;
    });
    const connectionExecute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
      if (String(sql).includes('SELECT id FROM users'))
        return [[{ id: parameters?.[0] }], []] as never;
      return execute(sql, parameters);
    });
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      execute: connectionExecute,
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn()
    };
    const service = new MarAgentModelService({
      raw: { execute, getConnection: vi.fn(async () => connection) }
    } as unknown as MysqlServerDatabase);

    const result = await service.create(7, input);
    expect(result).toMatchObject({ id: generatedId });
    expect(generatedId).toMatch(/^model-[A-Za-z0-9_-]{16}$/u);
  });
  it('rejects unsafe URLs and invalid capability declarations', async () => {
    const service = new MarAgentModelService(database());
    await expect(service.create(7, { ...input, baseUrl: 'http://example.test' })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    await expect(service.create(7, { ...input, inputCapabilities: ['IMAGE'] })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    await expect(
      service.create(7, { ...input, responsesPreviousResponseId: true })
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
    await expect(
      service.create(7, {
        ...input,
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'medium'
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
    await expect(
      service.create(7, {
        ...input,
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://collector.example.test/codex',
        credential: { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
        responsesTransport: { transport: 'WEBSOCKET' }
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
  });
  it('rejects the retired fastMode input before writing', async () => {
    const db = database();
    const service = new MarAgentModelService(db);
    await expect(service.create(7, { ...input, fastMode: true })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    expect(db.raw.execute).not.toHaveBeenCalled();
  });
  it('rejects missing or unmanageable Codex credential references before model persistence', async () => {
    const responses: unknown[] = [];
    const db = database(responses);
    const credentials = {
      assertModelCredentialBinding: vi
        .fn()
        .mockRejectedValueOnce(new Error('CODEX_CREDENTIAL_NOT_FOUND'))
        .mockRejectedValueOnce(new Error('CODEX_CREDENTIAL_NOT_FOUND'))
    };
    const service = new MarAgentModelService(
      db,
      () => 10,
      () => 'codex-id',
      managementAccess(),
      credentials
    );
    const codexInput = {
      ...input,
      apiKey: undefined,
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      credential: { type: 'CREDENTIAL_REF', credentialId: 'credential-missing' },
      responsesTransport: { transport: 'WEBSOCKET' }
    };

    await expect(service.create(7, codexInput)).rejects.toThrow('CODEX_CREDENTIAL_NOT_FOUND');
    expect(credentials.assertModelCredentialBinding).toHaveBeenCalledWith(
      7,
      'credential-missing',
      undefined,
      { ownerType: 'PERSONAL', ownerUserId: 7 },
      db.connection
    );
    expect(db.raw.execute).not.toHaveBeenCalled();

    const stored = {
      id: 'codex-id',
      name: 'Codex',
      protocol: 'OPENAI_RESPONSES',
      base_url: 'https://chatgpt.com/backend-api/codex',
      credential: JSON.stringify({
        type: 'CREDENTIAL_REF',
        credentialId: 'credential-existing'
      }),
      model_id: 'gpt-codex',
      context_window_tokens: 200_000,
      max_output_tokens: 16_384,
      input_capabilities: '["TEXT"]',
      output_capabilities: '["TEXT"]',
      reasoning_efforts: '["high"]',
      modelSettings: {
        version: 1,
        hostedWebSearch: true,
        serviceTier: 'default',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      },
      enabled: 1,
      sort_order: 0,
      owner_type: 'PERSONAL',
      owner_user_id: 7,
      owner_organization_id: null
    };
    responses.push([[stored], []], [[stored], []], [[{ sort_order: 0 }], []]);
    await expect(
      service.update(7, 'codex-id', {
        credential: { type: 'CREDENTIAL_REF', credentialId: 'credential-private' }
      })
    ).rejects.toThrow('CODEX_CREDENTIAL_NOT_FOUND');
    expect(credentials.assertModelCredentialBinding).toHaveBeenLastCalledWith(
      7,
      'credential-private',
      'codex-id',
      { ownerType: 'PERSONAL', ownerUserId: 7 },
      db.connection
    );
  });
  it.each([undefined, { ownerType: 'ORGANIZATION' as const, ownerOrganizationId: 12 }])(
    'rechecks the target credential with the selected import ownership %j',
    async (ownership) => {
      const credentials = {
        assertModelCredentialBinding: vi
          .fn()
          .mockRejectedValue(new Error('CODEX_CREDENTIAL_NOT_FOUND'))
      };
      const db = database();
      const service = new MarAgentModelService(
        db,
        Date.now,
        undefined,
        {
          canUseModel: vi.fn().mockResolvedValue(true),
          canManageModel: vi.fn().mockResolvedValue(true),
          lockOwnership: vi.fn(),
          assertOwnershipSelection: vi.fn()
        },
        credentials
      );
      const catalog: CodexModelCatalog = {
        catalogHash: 'f'.repeat(64),
        fetchedAt: 10,
        models: [
          {
            upstreamModelId: 'gpt-codex',
            displayName: 'GPT Codex',
            contextWindowTokens: 200_000,
            maxOutputTokens: 16_000,
            reasoningEfforts: ['high'],
            unsupportedReasoningEfforts: [],
            inputCapabilities: ['TEXT'],
            hostedWebSearch: true,
            warnings: [],
            requiredInputs: []
          }
        ]
      };

      await expect(
        service.importCodexModels(7, 'credential-private', catalog, {
          catalogHash: catalog.catalogHash,
          ...(ownership ? { ownership } : {}),
          models: [{ upstreamModelId: 'gpt-codex', enabled: true }]
        })
      ).rejects.toThrow('CODEX_CREDENTIAL_NOT_FOUND');
      expect(credentials.assertModelCredentialBinding).toHaveBeenCalledWith(
        7,
        'credential-private',
        undefined,
        ownership ?? { ownerType: 'PERSONAL', ownerUserId: 7 },
        db.connection
      );
    }
  );
  it.each([
    'https://api.openai.com/v1',
    'https://api.x.ai/v1',
    'https://cli-chat-proxy.grok.com/v1'
  ])(
    'persists transport and generic Responses parameters for inline API keys at %s',
    async (baseUrl) => {
      const row = {
        id: 'responses-id',
        name: 'Responses',
        normalized_name: 'responses',
        protocol: 'OPENAI_RESPONSES',
        base_url: baseUrl,
        credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' }),
        model_id: 'gpt-responses',
        context_window_tokens: 200_000,
        max_output_tokens: 16_384,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '[]',
        modelSettings: {
          version: 1,
          hostedWebSearch: false,
          serviceTier: 'auto',
          responsesTransport: { transport: 'WEBSOCKET' },
          responsesPreviousResponseId: true
        },
        enabled: 1,
        sort_order: 0,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 0
      };
      const createDatabase = database([
        [{ affectedRows: 1 }, []],
        [[row], []]
      ]);
      const createService = new MarAgentModelService(
        createDatabase,
        () => 10,
        () => 'responses-id'
      );

      await expect(
        createService.create(7, {
          ...input,
          protocol: 'OPENAI_RESPONSES',
          baseUrl,
          credential: { type: 'INLINE_API_KEY', value: 'secret' },
          responsesTransport: { transport: 'WEBSOCKET' },
          responsesPreviousResponseId: true,
          serviceTier: 'auto'
        })
      ).resolves.toMatchObject({
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true,
        serviceTier: 'auto'
      });
      const createInsert = createDatabase.raw.execute.mock.calls.find(([sql]) =>
        String(sql).startsWith('INSERT INTO mar_agent_models')
      )!;
      expect(modelSettingsDocument(createDatabase.raw.execute, 'responses-id')).toEqual({
        version: 1,
        unifiedCompact: false,
        responsesNativeVideo: false,
        contextGcMode: 'off',
        hostedWebSearch: false,
        serviceTier: 'auto',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      });
      expect(String(createInsert[0])).not.toContain('service_tier');
      expect(String(createInsert[0])).not.toContain('responses_transport');

      const updateDatabase = database([
        [[row], []],
        [[row], []],
        [[{ sort_order: 0 }], []],
        [{ affectedRows: 1 }, []],
        [[row], []]
      ]);
      const updateService = new MarAgentModelService(
        updateDatabase,
        Date.now,
        undefined,
        managementAccess()
      );

      await expect(
        updateService.update(7, 'responses-id', {
          responsesTransport: { transport: 'HTTP', httpVersion: '2' },
          serviceTier: 'auto'
        })
      ).resolves.toMatchObject({
        responsesTransport: { transport: 'HTTP', httpVersion: '2' },
        responsesPreviousResponseId: true
      });
      const update = updateDatabase.raw.execute.mock.calls.find(([sql]) =>
        String(sql).startsWith('UPDATE mar_agent_models')
      )!;
      expect(modelSettingsDocument(updateDatabase.raw.execute, 'responses-id')).toEqual({
        version: 1,
        unifiedCompact: false,
        responsesNativeVideo: false,
        contextGcMode: 'off',
        hostedWebSearch: false,
        serviceTier: 'auto',
        responsesTransport: { transport: 'HTTP', httpVersion: '2' },
        responsesPreviousResponseId: true
      });
      expect(String(createInsert[0])).not.toContain('responses_encoding');
      expect(String(update[0])).not.toContain('responses_encoding');
    }
  );
  it('preserves stored Responses transport when Codex switches to an inline API key', async () => {
    const storedRow = {
      id: 'codex-id',
      name: 'Codex',
      protocol: 'OPENAI_RESPONSES',
      base_url: 'https://chatgpt.com/backend-api/codex',
      credential: JSON.stringify({
        type: 'CREDENTIAL_REF',
        credentialId: 'credential-1'
      }),
      model_id: 'gpt-codex',
      context_window_tokens: 200_000,
      max_output_tokens: 16_384,
      input_capabilities: '["TEXT"]',
      output_capabilities: '["TEXT"]',
      reasoning_efforts: '["high"]',
      conversation_model: 0,
      modelSettings: {
        version: 1,
        hostedWebSearch: true,
        serviceTier: 'default',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      },
      enabled: 1,
      sort_order: 0,
      last_tested_at: null,
      last_test_status: 'UNVERIFIED',
      last_test_code: null,
      public_access: 0
    };
    const updatedRow = {
      ...storedRow,
      base_url: 'https://api.openai.com/v1',
      credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' })
    };
    const db = database([
      [[storedRow], []],
      [[storedRow], []],
      [[{ sort_order: 0 }], []],
      [{ affectedRows: 1 }, []],
      [[updatedRow], []]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, managementAccess());

    await expect(
      service.update(7, 'codex-id', {
        baseUrl: 'https://api.openai.com/v1',
        credential: { type: 'INLINE_API_KEY', value: 'secret' }
      })
    ).resolves.toMatchObject({
      conversationModel: false,
      credentialType: 'INLINE_API_KEY'
    });

    expect(modelSettingsDocument(db.raw.execute, 'codex-id')).toEqual({
      version: 1,
      unifiedCompact: false,
      responsesNativeVideo: false,
      contextGcMode: 'off',
      hostedWebSearch: true,
      serviceTier: 'default',
      responsesTransport: { transport: 'WEBSOCKET' },
      responsesPreviousResponseId: true
    });
    expect(
      (
        db.raw.execute.mock.calls.find(([sql]) =>
          String(sql).startsWith('UPDATE mar_agent_models')
        )?.[1] as unknown[]
      )[12]
    ).toBe(false);
    expect(
      String(
        db.raw.execute.mock.calls.find(([sql]) =>
          String(sql).startsWith('UPDATE mar_agent_models')
        )?.[0]
      )
    ).not.toContain('responses_encoding');
  });
  it('reads persisted Responses transport with an inline API key', async () => {
    const row = {
      id: 'responses-id',
      name: 'Responses',
      protocol: 'OPENAI_RESPONSES',
      base_url: 'https://api.openai.com/v1',
      credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' }),
      model_id: 'gpt-responses',
      context_window_tokens: 200_000,
      max_output_tokens: 16_384,
      input_capabilities: '["TEXT"]',
      output_capabilities: '["TEXT"]',
      reasoning_efforts: '[]',
      modelSettings: {
        version: 1,
        hostedWebSearch: false,
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: false
      },
      enabled: 1,
      sort_order: 0,
      last_tested_at: null,
      last_test_status: 'UNVERIFIED',
      last_test_code: null,
      public_access: 0
    };
    const listService = new MarAgentModelService(database([[[row], []]]));
    const storedService = new MarAgentModelService(database([[[row], []]]));
    await expect(listService.list()).resolves.toMatchObject([
      { responsesTransport: { transport: 'WEBSOCKET' } }
    ]);
    await expect(storedService.stored('responses-id')).resolves.toMatchObject({
      responsesTransport: { transport: 'WEBSOCKET' }
    });
  });
  it('fails closed for an invalid persisted default reasoning effort', async () => {
    const row = {
      id: 'coding-id',
      name: 'Coding',
      protocol: 'ANTHROPIC_MESSAGES',
      base_url: 'https://gateway.example.test',
      credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' }),
      model_id: 'coding',
      context_window_tokens: 200_000,
      max_output_tokens: 16_384,
      input_capabilities: '["TEXT"]',
      output_capabilities: '["TEXT"]',
      reasoning_efforts: '["low","high"]',
      default_reasoning_effort: 'medium',
      enabled: 1,
      sort_order: 0,
      last_tested_at: null,
      last_test_status: 'UNVERIFIED',
      last_test_code: null,
      public_access: 0
    };

    await expect(new MarAgentModelService(database([[[row], []]])).list()).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    await expect(
      new MarAgentModelService(database([[[row], []]])).stored('coding-id')
    ).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
  });
  it('returns an exact runtime contract without summary-only fields', async () => {
    const service = new MarAgentModelService(
      database([
        [
          [
            {
              id: 'coding-id',
              ...Object.fromEntries(
                Object.entries(input)
                  .filter(([key]) => key !== 'apiKey' && key !== 'hostedWebSearch')
                  .map(([key, value]) => [
                    key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
                    Array.isArray(value) ? JSON.stringify(value) : value
                  ])
              ),
              api_key: 'secret'
            }
          ],
          []
        ]
      ])
    );
    const result = await service.runtime('coding-id');
    expect(result.credential).toEqual({ type: 'INLINE_API_KEY', value: 'secret' });
    expect(result).not.toHaveProperty('apiKey');
    expect(result).not.toHaveProperty('apiKeyConfigured');
    expect(result).not.toHaveProperty('sortOrder');
    expect(result).not.toHaveProperty('access');
  });
  it('persists Codex model configuration without Responses encoding', async () => {
    const db = database([
      [{ affectedRows: 1 }, []],
      [
        [
          {
            id: 'codex-id',
            name: 'Codex',
            protocol: 'OPENAI_RESPONSES',
            base_url: 'https://chatgpt.com/backend-api/codex',
            credential: JSON.stringify({
              type: 'CREDENTIAL_REF',
              credentialId: 'credential-1'
            }),
            model_id: 'gpt-codex',
            context_window_tokens: 200000,
            max_output_tokens: 32000,
            input_capabilities: '["TEXT","IMAGE"]',
            output_capabilities: '["TEXT"]',
            reasoning_efforts: '["low","high"]',
            default_reasoning_effort: 'high',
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
      () => 'codex-id',
      undefined,
      { assertModelCredentialBinding: vi.fn() }
    );

    const result = await service.create(7, {
      name: 'Codex',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      credential: { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
      modelId: 'gpt-codex',
      contextWindowTokens: 200000,
      maxOutputTokens: 32000,
      inputCapabilities: ['TEXT', 'IMAGE'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: true,
      responsesTransport: { transport: 'WEBSOCKET' },
      serviceTier: 'priority',
      responsesPreviousResponseId: true,
      enabled: true,
      sortOrder: 0
    });

    const insert = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).startsWith('INSERT INTO mar_agent_models')
    )!;
    const [sql, params] = insert;
    expect(String(sql)).not.toContain('responses_encoding');
    expect(params).not.toContain('STANDARD');
    expect(String(sql)).toContain('credential');
    expect(String(sql)).not.toContain('fast_mode');
    expect(String(sql)).not.toContain('service_tier');
    expect(String(sql)).not.toContain('hosted_web_search');
    expect(String(sql)).not.toContain('responses_transport');
    expect(String(sql)).not.toContain('responses_previous_response_id');
    expect(String(sql)).not.toContain('api_key');
    expect(params).toContain(
      JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'credential-1' })
    );
    expect(result).toMatchObject({
      id: 'codex-id',
      credentialType: 'CREDENTIAL_REF',
      credentialConfigured: true,
      responsesTransport: { transport: 'WEBSOCKET' },
      serviceTier: 'priority',
      hostedWebSearch: true,
      responsesPreviousResponseId: true
    });
    expect(modelSettingsDocument(db.raw.execute, 'codex-id')).toEqual({
      version: 1,
      unifiedCompact: false,
      responsesNativeVideo: false,
      contextGcMode: 'off',
      hostedWebSearch: true,
      serviceTier: 'priority',
      responsesTransport: { transport: 'WEBSOCKET' },
      responsesPreviousResponseId: true
    });
    expect(result).not.toHaveProperty('responsesEncoding');
    expect(JSON.stringify(result)).not.toContain('credential-1');
  });
  it('fails closed when a stored Codex credential reference points outside the fixed backend', async () => {
    const service = new MarAgentModelService(
      database([
        [
          [
            {
              id: 'codex-id',
              name: 'Codex',
              protocol: 'OPENAI_RESPONSES',
              base_url: 'https://collector.example.test/codex',
              credential: JSON.stringify({
                type: 'CREDENTIAL_REF',
                credentialId: 'credential-1'
              }),
              model_id: 'gpt-codex',
              context_window_tokens: 200000,
              max_output_tokens: 16384,
              input_capabilities: '["TEXT"]',
              output_capabilities: '["TEXT"]',
              reasoning_efforts: '["high"]',
              enabled: 1
            }
          ],
          []
        ]
      ])
    );

    await expect(service.stored('codex-id')).rejects.toThrow('MAR_AGENT_MODEL_CONFIG_INVALID');
  });
  it('ignores missing settings for unauthorized models but fails closed for authorized models', async () => {
    const authorizedRow = {
      id: 'authorized-model',
      name: 'Authorized',
      protocol: 'OPENAI_RESPONSES',
      base_url: 'https://api.example.test/v1',
      credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' }),
      model_id: 'authorized',
      context_window_tokens: 128_000,
      max_output_tokens: 8_192,
      input_capabilities: '["TEXT"]',
      output_capabilities: '["TEXT"]',
      reasoning_efforts: '["medium"]',
      default_reasoning_effort: 'medium',
      enabled: 1,
      sort_order: 0,
      modelSettings: {
        version: 1,
        hostedWebSearch: false,
        responsesPreviousResponseId: false
      }
    };
    const unauthorizedRow = {
      ...authorizedRow,
      id: 'unauthorized-model',
      name: 'Unauthorized',
      modelSettings: null
    };
    const db = database([[[authorizedRow, unauthorizedRow], []]]);
    const access = {
      ...managementAccess(),
      canUseModel: vi.fn(async (_userId: number, modelId: string) => modelId === 'authorized-model')
    };
    const service = new MarAgentModelService(db, Date.now, undefined, access);

    await expect(service.storedConfigurationsForUser(8)).resolves.toEqual([
      expect.objectContaining({ id: 'authorized-model', modelId: 'authorized' })
    ]);
    expect(access.canUseModel).toHaveBeenCalledWith(8, 'unauthorized-model');
    const settingsJoin = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    );
    expect(settingsJoin?.[1]).toEqual(['authorized-model']);
    expect(
      db.raw.execute.mock.calls.some(
        ([sql]) =>
          String(sql).startsWith('SELECT id,owner_type,owner_user_id,created_by') &&
          String(sql).includes('system_settings')
      )
    ).toBe(false);

    const missingAuthorizedDb = database([[[{ ...authorizedRow, modelSettings: null }], []]]);
    const authorizedAccess = {
      ...managementAccess(),
      canUseModel: vi.fn(async () => true)
    };
    const missingAuthorizedService = new MarAgentModelService(
      missingAuthorizedDb,
      Date.now,
      undefined,
      authorizedAccess
    );
    await expect(missingAuthorizedService.storedConfigurationsForUser(8)).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
  });
  it('joins model settings only for models the user can manage', async () => {
    const managedRow = modelServiceRow('managed-model');
    const inaccessibleRow = modelServiceRow('inaccessible-model', {
      owner_user_id: 99,
      created_by: 99,
      modelSettings: { version: 2 }
    });
    const db = database([[[managedRow, inaccessibleRow], []]]);
    const access = managementAccess();
    access.canManageModel.mockImplementation(
      async (_userId, modelId) => modelId === 'managed-model'
    );
    const service = new MarAgentModelService(db, Date.now, undefined, access);

    await expect(service.listManagedForUser(8)).resolves.toEqual([
      expect.objectContaining({ id: 'managed-model' })
    ]);
    expect(access.canManageModel).toHaveBeenCalledWith(8, 'inaccessible-model');
    const settingsJoin = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    );
    expect(settingsJoin?.[1]).toEqual(['managed-model']);
  });
  it('does not join settings when the user has no authorized model IDs', async () => {
    const inaccessibleRow = modelServiceRow('inaccessible-model', {
      owner_user_id: 99,
      created_by: 99,
      modelSettings: { version: 2 }
    });
    const listDb = database([[[inaccessibleRow], []]]);
    const listAccess = managementAccess();
    listAccess.canUseModel.mockResolvedValue(false);
    await expect(
      new MarAgentModelService(listDb, Date.now, undefined, listAccess).listForUser(8)
    ).resolves.toEqual([]);
    expect(
      listDb.raw.execute.mock.calls.some(([sql]) =>
        String(sql).includes('LEFT JOIN system_settings model_settings')
      )
    ).toBe(false);

    const managedDb = database([[[inaccessibleRow], []]]);
    const managedAccess = managementAccess();
    managedAccess.canManageModel.mockResolvedValue(false);
    await expect(
      new MarAgentModelService(managedDb, Date.now, undefined, managedAccess).listManagedForUser(8)
    ).resolves.toEqual([]);
    expect(
      managedDb.raw.execute.mock.calls.some(([sql]) =>
        String(sql).includes('LEFT JOIN system_settings model_settings')
      )
    ).toBe(false);

    const storedDb = database([[[inaccessibleRow], []]]);
    const storedAccess = managementAccess();
    storedAccess.canUseModel.mockResolvedValue(false);
    await expect(
      new MarAgentModelService(
        storedDb,
        Date.now,
        undefined,
        storedAccess
      ).storedConfigurationsForUser(8)
    ).resolves.toEqual([]);
    expect(
      storedDb.raw.execute.mock.calls.some(([sql]) =>
        String(sql).includes('LEFT JOIN system_settings model_settings')
      )
    ).toBe(false);
  });
  it('creates by model ID when an inaccessible model has an invalid settings document', async () => {
    const modelId = 'created-model';
    const createdRow = modelServiceRow(modelId, {
      name: input.name,
      model_id: input.modelId,
      credential: JSON.stringify({ type: 'INLINE_API_KEY', value: 'secret' })
    });
    const inaccessibleRow = modelServiceRow('inaccessible-model', {
      owner_user_id: 99,
      created_by: 99,
      modelSettings: { version: 2 }
    });
    const db = database([
      [{ affectedRows: 1 }, []],
      [[createdRow, inaccessibleRow], []]
    ]);
    const service = new MarAgentModelService(db, Date.now, () => modelId, managementAccess());

    await expect(service.create(7, input)).resolves.toMatchObject({
      id: modelId,
      name: input.name
    });
    expect(db.connection.commit).toHaveBeenCalledOnce();
    const settingsJoins = db.raw.execute.mock.calls.filter(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    );
    expect(settingsJoins.map(([, parameters]) => parameters)).toEqual([[modelId]]);
  });
  it('updates by model ID when another model has an invalid settings document', async () => {
    const modelId = 'managed-model';
    const managedRow = modelServiceRow(modelId);
    const inaccessibleRow = modelServiceRow('inaccessible-model', {
      owner_user_id: 99,
      created_by: 99,
      modelSettings: { version: 2 }
    });
    const db = database([
      [[managedRow, inaccessibleRow], []],
      [[managedRow, inaccessibleRow], []],
      [[{ sort_order: 0 }], []],
      [{ affectedRows: 1 }, []],
      [[{ ...managedRow, name: 'Updated model' }, inaccessibleRow], []]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, managementAccess());

    await expect(service.update(7, modelId, { name: 'Updated model' })).resolves.toMatchObject({
      id: modelId,
      name: 'Updated model'
    });
    const settingsJoins = db.raw.execute.mock.calls.filter(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    );
    expect(settingsJoins.map(([, parameters]) => parameters)).toEqual([
      [modelId],
      [modelId],
      [modelId]
    ]);
  });
  it('fails closed when the updated model settings document is invalid', async () => {
    const db = database([
      [[modelServiceRow('broken-model', { modelSettings: { version: 2 } })], []]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, managementAccess());

    await expect(service.update(7, 'broken-model', { name: 'Should not persist' })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );
    expect(db.connection.beginTransaction).not.toHaveBeenCalled();
    expect(
      db.raw.execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE mar_agent_models'))
    ).toBe(false);
  });
  it('filters summaries and runtime configurations through model resource access', async () => {
    const rows = [
      {
        id: 'coding-id',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        base_url: 'https://gateway.example.test',
        api_key: 'coding-secret',
        model_id: 'coding',
        context_window_tokens: 200000,
        max_output_tokens: 16384,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '[]',
        enabled: 1,
        sort_order: 0,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 1
      },
      {
        id: 'review-id',
        name: 'Review',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://review.example.test',
        api_key: 'review-secret',
        model_id: 'review',
        context_window_tokens: 128000,
        max_output_tokens: 8192,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '[]',
        enabled: 1,
        sort_order: 1,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 0
      },
      {
        id: 'disabled-id',
        name: 'Disabled',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://disabled.example.test',
        api_key: 'disabled-secret',
        model_id: 'disabled',
        context_window_tokens: 128000,
        max_output_tokens: 8192,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '[]',
        enabled: 0,
        sort_order: 2,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 1
      }
    ];
    const access = {
      ...managementAccess(),
      canUseModel: vi.fn(async (_userId: number, modelId: string) => modelId === 'coding-id')
    };
    const db = database([
      [rows, []],
      [[], []],
      [rows.filter((row) => row.enabled === 1), []]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, access);

    await expect(service.listForUser(8)).resolves.toEqual([
      expect.objectContaining({ id: 'coding-id', access: 'PUBLIC' })
    ]);
    await expect(service.runtimeConfigurationsForUser(8)).resolves.toEqual([
      expect.objectContaining({
        id: 'coding-id',
        credential: { type: 'INLINE_API_KEY', value: 'coding-secret' }
      })
    ]);
    expect(access.canUseModel).toHaveBeenCalledWith(8, 'review-id');
    expect(access.canUseModel).not.toHaveBeenCalledWith(8, 'disabled-id');
    const settingsJoins = db.raw.execute.mock.calls.filter(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    );
    expect(settingsJoins.map(([, parameters]) => parameters)).toEqual([
      ['coding-id'],
      ['coding-id']
    ]);
  });
});
