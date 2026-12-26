import {
  database,
  modelSettingsDocument,
  modelServiceRow,
  managementAccess
} from './support/server-mar-agent-model-service-fixture.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MarAgentModelService as CoreMarAgentModelService } from '../../packages/server-core/src/mar-agent-model-service.js';
import {
  codexModelCatalogSchema,
  type CodexModelCatalog
} from '../../packages/protocol/src/index.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
function importedCodexModelId(
  credentialId: string,
  upstreamModelId: string,
  ownership:
    | { ownerType: 'PERSONAL'; ownerUserId: number }
    | { ownerType: 'ORGANIZATION'; ownerOrganizationId: number } = {
    ownerType: 'PERSONAL',
    ownerUserId: 7
  }
) {
  return `codex-${createHash('sha256')
    .update(credentialId)
    .update('\0')
    .update(upstreamModelId)
    .update('\0')
    .update(
      ownership.ownerType === 'PERSONAL'
        ? `PERSONAL:${ownership.ownerUserId}`
        : `ORGANIZATION:${ownership.ownerOrganizationId}`
    )
    .digest()
    .subarray(0, 12)
    .toString('base64url')}`;
}

describe('MAR Agent model service', () => {
  it('rechecks enabled and conversation facts after authorization before loading settings', async () => {
    const rows = [
      modelServiceRow('visible', { enabled: 1, conversation_model: 1 }),
      modelServiceRow('changed', { enabled: 1, conversation_model: 1 }),
      modelServiceRow('non-conversation', { enabled: 1, conversation_model: 0 })
    ];
    const finalRows = rows.map((row) =>
      row.id === 'changed' ? { ...row, conversation_model: 0 } : row
    );
    const access = managementAccess();
    const db = database([
      [rows, []],
      [finalRows, []],
      [[], []]
    ]);
    const service = new MarAgentModelService(db, Date.now, undefined, access);

    await expect(service.listForUser(7)).resolves.toEqual([
      expect.objectContaining({ id: 'visible' })
    ]);
    expect(access.canUseModel).not.toHaveBeenCalledWith(7, 'non-conversation');
    const [join] = db.raw.execute.mock.calls.find(([sql]) =>
      String(sql).includes('LEFT JOIN system_settings model_settings')
    )!;
    expect(join).toContain('model.enabled=1');
    expect(join).toContain('model.conversation_model=1');
  });
  it('applies a user model order only to that user’s visible model directory', async () => {
    const rows = [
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
        public_access: 1
      }
    ];
    const service = new MarAgentModelService(
      database([
        [rows, []],
        [[{ model_id: 'review-id', sort_order: 0 }], []],
        [rows, []],
        [[], []]
      ]),
      Date.now,
      undefined,
      { ...managementAccess(), canUseModel: vi.fn(async () => true) }
    );

    await expect(service.listForUser(8)).resolves.toEqual([
      expect.objectContaining({ id: 'review-id' }),
      expect.objectContaining({ id: 'coding-id' })
    ]);
    await expect(service.listForUser(9)).resolves.toEqual([
      expect.objectContaining({ id: 'coding-id' }),
      expect.objectContaining({ id: 'review-id' })
    ]);
  });
  it('keeps all normalized name matches in personal order', async () => {
    const rows = [
      {
        id: 'enterprise-terra',
        name: 'GPT-5.6-Terra',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://enterprise.example.test',
        model_id: 'enterprise-terra',
        context_window_tokens: 200000,
        max_output_tokens: 16384,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '["high"]',
        default_reasoning_effort: 'high',
        enabled: 1,
        sort_order: 0,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 1
      },
      {
        id: 'personal-terra',
        name: 'ｇｐｔ-5.6-terra',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://personal.example.test',
        model_id: 'personal-terra',
        context_window_tokens: 200000,
        max_output_tokens: 16384,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '["high"]',
        default_reasoning_effort: 'high',
        enabled: 1,
        sort_order: 1,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 0
      },
      {
        id: 'review',
        name: 'Review',
        protocol: 'OPENAI_RESPONSES',
        base_url: 'https://review.example.test',
        model_id: 'review',
        context_window_tokens: 128000,
        max_output_tokens: 8192,
        input_capabilities: '["TEXT"]',
        output_capabilities: '["TEXT"]',
        reasoning_efforts: '[]',
        default_reasoning_effort: 'medium',
        enabled: 1,
        sort_order: 2,
        last_tested_at: null,
        last_test_status: 'UNVERIFIED',
        last_test_code: null,
        public_access: 1
      }
    ];
    const service = new MarAgentModelService(
      database([
        [rows, []],
        [[{ locale: 'en-US' }], []],
        [[{ model_id: 'personal-terra', sort_order: 0 }], []]
      ]),
      Date.now,
      undefined,
      { ...managementAccess(), canUseModel: vi.fn(async () => true) }
    );

    await expect(service.listForUser(8)).resolves.toEqual([
      expect.objectContaining({
        id: 'personal-terra',
        name: 'ｇｐｔ-5.6-terra (Personal · personal-terra)'
      }),
      expect.objectContaining({
        id: 'enterprise-terra',
        name: 'GPT-5.6-Terra (Personal · enterprise-terra)'
      }),
      expect.objectContaining({ id: 'review', name: 'Review' })
    ]);
  });
  it('rewrites only the current user’s visible model order', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      execute: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes('SELECT id FROM users')) return [[{ id: values[0] }], []];
        if (sql.includes('SELECT id FROM mar_agent_models WHERE id=? FOR SHARE'))
          return [[{ id: values[0] }], []];
        return [{ affectedRows: 1 }, []];
      }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn()
    };
    const service = new MarAgentModelService(
      {
        raw: {
          getConnection: vi.fn(async () => connection)
        }
      } as unknown as MysqlServerDatabase,
      () => 123
    );
    vi.spyOn(service, 'listForUser').mockResolvedValue([
      { id: 'model-1' } as unknown as Awaited<ReturnType<typeof service.listForUser>>[number]
    ]);

    await service.reorderForUser(8, { modelIds: ['model-1'] });

    expect(connection.execute).toHaveBeenNthCalledWith(
      3,
      'DELETE FROM user_mar_agent_model_orders WHERE user_id=?',
      [8]
    );
    expect(connection.execute).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('INSERT INTO user_mar_agent_model_orders'),
      [8, 'model-1', 0, 123]
    );
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('lists every enabled configuration for template options without merging identical models', async () => {
    const personalRows = [
      modelServiceRow('personal-coding-primary', {
        name: 'Coding',
        model_id: 'coding',
        normalized_name: 'coding',
        owner_type: 'PERSONAL',
        owner_user_id: 8
      }),
      modelServiceRow('personal-coding-secondary', {
        name: 'Coding',
        model_id: 'coding',
        normalized_name: 'coding',
        owner_type: 'PERSONAL',
        owner_user_id: 8
      })
    ];
    const db = database([
      [
        [
          { id: 'coding-primary', model_id: 'coding', name: 'Coding', normalized_name: 'coding' },
          { id: 'coding-secondary', model_id: 'coding', name: 'Coding', normalized_name: 'coding' },
          {
            id: 'coding-variant',
            model_id: 'coding-alt',
            name: 'ＣＯＤＩＮＧ',
            normalized_name: 'coding'
          },
          { id: 'review', model_id: 'review', name: 'Review', normalized_name: 'review' }
        ],
        []
      ],
      [personalRows, []],
      [
        [
          { model_id: 'personal-coding-secondary', sort_order: 0 },
          { model_id: 'personal-coding-primary', sort_order: 1 }
        ],
        []
      ]
    ]);
    const access = {
      ...managementAccess(),
      canUseModel: vi.fn(async () => true),
      nodeOwnership: vi.fn(async (nodeId: string) =>
        nodeId === 'organization-node'
          ? { ownerType: 'ORGANIZATION' as const, ownerOrganizationId: 4 }
          : nodeId === 'personal-node'
            ? { ownerType: 'PERSONAL' as const, ownerUserId: 8 }
            : undefined
      )
    };
    const personalHostingAdmission = vi.fn(async () => true);
    const service = new MarAgentModelService(
      db,
      Date.now,
      undefined,
      access,
      undefined,
      personalHostingAdmission
    );

    await expect(service.listTemplateOptionsForNode('organization-node')).resolves.toEqual([
      { modelId: 'coding-primary', name: 'Coding' },
      { modelId: 'coding-secondary', name: 'Coding' },
      { modelId: 'coding-variant', name: 'ＣＯＤＩＮＧ' },
      { modelId: 'review', name: 'Review' }
    ]);
    const personalOptions = await service.listTemplateOptionsForNode('personal-node');
    expect(personalOptions).toEqual([
      { modelId: 'personal-coding-secondary', name: 'Coding' },
      { modelId: 'personal-coding-primary', name: 'Coding' }
    ]);
    await expect(service.listTemplateOptionsForNode('missing-node')).rejects.toThrow(
      'NODE_NOT_FOUND'
    );

    const [organizationSql, organizationParams] = db.raw.execute.mock.calls[0]!;
    expect(String(organizationSql)).toContain('WITH RECURSIVE node_model_organizations');
    expect(String(organizationSql)).toContain("grant_record.target_type='ORGANIZATION'");
    expect(String(organizationSql)).toContain('grant_record.target_organization_id=1');
    expect(String(organizationSql)).toContain("grant_record.target_type='USER'");
    expect(String(organizationSql)).toContain('model.enabled=1');
    expect(String(organizationSql)).toContain('ORDER BY model.sort_order,model.normalized_name');
    expect(organizationParams).toEqual([4, null, null]);
    expect(personalHostingAdmission).toHaveBeenCalledWith(8);
    expect(access.canUseModel.mock.calls).toEqual([
      [8, 'personal-coding-primary'],
      [8, 'personal-coding-secondary']
    ]);
    expect(db.raw.execute.mock.calls[2]![1]).toEqual([
      'personal-coding-primary',
      'personal-coding-secondary'
    ]);
    expect(db.raw.execute.mock.calls[4]![1]).toEqual([8]);
  });
  it('rejects a directly submitted model ID when the user lacks its resource grant', async () => {
    const access = { ...managementAccess(), canUseModel: vi.fn(async () => false) };
    const db = database();
    const service = new MarAgentModelService(db, Date.now, undefined, access);

    await expect(service.runtimeForUser(8, 'restricted-id')).rejects.toThrow(
      'MAR_AGENT_MODEL_FORBIDDEN'
    );
    expect(db.raw.execute).not.toHaveBeenCalled();
  });
  it('deletes an enabled model even while an existing execution holds a lease', async () => {
    const db = database([
      [
        [
          {
            id: 'coding-id',
            name: 'Coding',
            protocol: 'ANTHROPIC_MESSAGES',
            base_url: 'https://gateway.example.test',
            api_key: 'secret',
            model_id: 'coding',
            context_window_tokens: 200000,
            max_output_tokens: 16384,
            input_capabilities: '["TEXT"]',
            output_capabilities: '["TEXT"]',
            reasoning_efforts: '[]',
            enabled: 1,
            last_tested_at: null,
            last_test_status: 'UNVERIFIED',
            last_test_code: null
          }
        ],
        []
      ],
      [{ affectedRows: 1 }, []]
    ]);
    const service = new MarAgentModelService(db);
    const lease = await service.lease('coding-id');

    await expect(service.remove('coding-id')).resolves.toBeUndefined();

    expect(db.raw.execute).toHaveBeenCalledWith('DELETE FROM mar_agent_models WHERE id=?', [
      'coding-id'
    ]);
    lease.release();
  });
  it('atomically saves a complete unique model order', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([[{ id: 'a' }, { id: 'b' }], []])
      .mockResolvedValue([{ affectedRows: 1 }, []]);
    const connection = {
      beginTransaction: vi.fn(),
      execute,
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const service = new MarAgentModelService({
      raw: { getConnection: vi.fn().mockResolvedValue(connection) }
    } as never);

    await service.reorder({ modelIds: ['b', 'a'] });

    expect(execute).toHaveBeenNthCalledWith(
      2,
      'UPDATE mar_agent_models SET sort_order=? WHERE id=?',
      [0, 'b']
    );
    expect(execute).toHaveBeenNthCalledWith(
      3,
      'UPDATE mar_agent_models SET sort_order=? WHERE id=?',
      [1, 'a']
    );
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledOnce();
  });
  it('rolls back when the submitted model order is incomplete', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ id: 'a' }, { id: 'b' }], []]);
    const connection = {
      beginTransaction: vi.fn(),
      execute,
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const service = new MarAgentModelService({
      raw: { getConnection: vi.fn().mockResolvedValue(connection) }
    } as never);

    await expect(service.reorder({ modelIds: ['a'] })).rejects.toThrow(
      'MAR_AGENT_MODEL_CONFIG_INVALID'
    );

    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });
  it('reorders only the complete manageable model set and leaves other users models untouched', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([[{ id: 'a' }, { id: 'other-users-model' }, { id: 'b' }], []])
      .mockResolvedValue([{ affectedRows: 1 }, []]);
    const connection = {
      beginTransaction: vi.fn(),
      execute,
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const service = new MarAgentModelService({
      raw: { getConnection: vi.fn().mockResolvedValue(connection) }
    } as never);
    vi.spyOn(service, 'listManagedForUser').mockResolvedValue([{ id: 'a' }, { id: 'b' }] as never);

    await service.reorder({ modelIds: ['b', 'a'] }, 7);

    expect(execute.mock.calls.slice(1).map(([, params]) => params)).toEqual([
      [0, 'b'],
      [1, 'a']
    ]);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
  });
  it.each([
    { requested: ['a'], managed: ['a', 'b'], locked: ['a', 'b', 'hidden'] },
    { requested: ['a', 'hidden'], managed: ['a', 'b'], locked: ['a', 'b', 'hidden'] },
    { requested: ['a', 'b'], managed: ['a'], locked: ['a', 'b', 'hidden'] },
    { requested: ['a', 'b'], managed: ['a', 'b'], locked: ['a', 'hidden'] },
    { requested: ['a', 'a'], managed: ['a', 'b'], locked: ['a', 'b', 'hidden'] }
  ])(
    'rejects invalid manageable order without changing any model: $requested / $managed / $locked',
    async ({ requested, managed, locked }) => {
      const execute = vi.fn().mockResolvedValueOnce([locked.map((id) => ({ id })), []]);
      const connection = {
        beginTransaction: vi.fn(),
        execute,
        commit: vi.fn(),
        rollback: vi.fn(),
        release: vi.fn()
      };
      const getConnection = vi.fn().mockResolvedValue(connection);
      const service = new MarAgentModelService({ raw: { getConnection } } as never);
      vi.spyOn(service, 'listManagedForUser').mockResolvedValue(
        managed.map((id) => ({ id })) as never
      );
      await expect(service.reorder({ modelIds: requested }, 7)).rejects.toThrow(
        'MAR_AGENT_MODEL_CONFIG_INVALID'
      );
      expect(execute.mock.calls.length).toBeLessThanOrEqual(1);
      expect(connection.commit).not.toHaveBeenCalled();
      if (getConnection.mock.calls.length) {
        expect(connection.rollback).toHaveBeenCalledOnce();
        expect(connection.release).toHaveBeenCalledOnce();
      }
    }
  );
  it.each([
    {
      limits: 'catalog',
      contextWindowTokens: 200_000,
      requestedContext: 96_000,
      expectedContext: 200_000
    },
    {
      limits: 'default',
      contextWindowTokens: undefined,
      requestedContext: undefined,
      expectedContext: 256_000
    },
    {
      limits: 'manual',
      contextWindowTokens: undefined,
      requestedContext: 96_000,
      expectedContext: 96_000
    }
  ])(
    'imports a Codex catalog atomically with $limits limits, new IDs and per-model outcomes',
    async ({ contextWindowTokens, requestedContext, expectedContext }) => {
      const credentialId = 'credential-1';
      const execute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
        void parameters;
        if (String(sql).includes('SELECT sort_order FROM mar_agent_models FOR UPDATE'))
          return [[{ sort_order: 3 }], []];
        return [{ affectedRows: 1 }, []];
      });
      const connectionExecute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
        if (String(sql).includes('SELECT id FROM users')) return [[{ id: parameters?.[0] }], []];
        if (String(sql).includes('SELECT id FROM mar_agent_models WHERE id=? FOR SHARE'))
          return [[{ id: parameters?.[0] }], []];
        return execute(sql, parameters);
      });
      const connection = {
        beginTransaction: vi.fn(),
        execute: connectionExecute,
        commit: vi.fn(),
        rollback: vi.fn(),
        release: vi.fn()
      };
      const service = new MarAgentModelService(
        {
          raw: { getConnection: vi.fn().mockResolvedValue(connection) }
        } as never,
        () => 10,
        undefined,
        managementAccess(),
        { assertModelCredentialBinding: vi.fn() }
      );
      const catalog: CodexModelCatalog = {
        catalogHash: 'c'.repeat(64),
        fetchedAt: 9,
        models: [
          {
            upstreamModelId: 'gpt-codex',
            displayName: 'GPT Codex',
            ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
            reasoningEfforts: ['low', 'high'],
            defaultReasoningEffort: 'high',
            unsupportedReasoningEfforts: [],
            inputCapabilities: ['TEXT', 'IMAGE'],
            hostedWebSearch: true,
            warnings: [],
            requiredInputs: contextWindowTokens === undefined ? ['contextWindowTokens'] : []
          },
          {
            upstreamModelId: 'gpt-codex-mini',
            displayName: 'GPT Codex Mini',
            contextWindowTokens: 120_000,
            maxOutputTokens: 16_000,
            reasoningEfforts: ['medium'],
            defaultReasoningEffort: 'medium',
            unsupportedReasoningEfforts: [],
            inputCapabilities: ['TEXT'],
            hostedWebSearch: false,
            warnings: [],
            requiredInputs: []
          },
          {
            upstreamModelId: 'unsupported-reasoning',
            displayName: 'Unsupported',
            contextWindowTokens: 120_000,
            maxOutputTokens: 16_000,
            reasoningEfforts: [],
            defaultReasoningEffort: 'medium',
            unsupportedReasoningEfforts: ['extreme'],
            inputCapabilities: ['TEXT'],
            hostedWebSearch: false,
            warnings: ['Unsupported reasoning effort: extreme'],
            requiredInputs: []
          },
          {
            upstreamModelId: 'small-context',
            displayName: 'Small Context',
            contextWindowTokens: 8_000,
            reasoningEfforts: ['low'],
            defaultReasoningEffort: 'low',
            unsupportedReasoningEfforts: [],
            inputCapabilities: ['TEXT'],
            hostedWebSearch: false,
            warnings: [],
            requiredInputs: []
          }
        ]
      };

      const result = await service.importCodexModels(
        7,
        credentialId,
        codexModelCatalogSchema.parse(catalog),
        {
          catalogHash: catalog.catalogHash,
          models: [
            {
              upstreamModelId: 'gpt-codex',
              ...(requestedContext === undefined ? {} : { contextWindowTokens: requestedContext }),
              enabled: true
            },
            {
              upstreamModelId: 'gpt-codex-mini',
              name: 'Codex Mini',
              enabled: false
            },
            {
              upstreamModelId: 'unsupported-reasoning',
              enabled: true
            },
            {
              upstreamModelId: 'small-context',
              enabled: true
            }
          ]
        }
      );

      expect(result.items).toEqual([
        expect.objectContaining({
          upstreamModelId: 'gpt-codex',
          status: 'CREATED',
          modelId: expect.stringMatching(/^model-[A-Za-z0-9_-]{16}$/u)
        }),
        expect.objectContaining({
          upstreamModelId: 'gpt-codex-mini',
          status: 'CREATED',
          modelId: expect.stringMatching(/^model-/u)
        }),
        expect.objectContaining({
          upstreamModelId: 'unsupported-reasoning',
          status: 'CREATED',
          modelId: expect.stringMatching(/^model-/u)
        }),
        expect.objectContaining({
          upstreamModelId: 'small-context',
          status: 'CREATED',
          modelId: expect.stringMatching(/^model-/u)
        })
      ]);
      const inserts = execute.mock.calls.filter(([sql]) =>
        String(sql).startsWith('INSERT INTO mar_agent_models')
      );
      expect(inserts).toHaveLength(4);
      const modelInsert = (upstreamModelId: string) =>
        inserts.find(([, parameters]) => parameters?.[5] === upstreamModelId)!;
      const firstInsert = modelInsert('gpt-codex');
      const firstParams = firstInsert[1]!;
      expect(firstParams).toContain(
        JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'credential-1' })
      );
      expect(String(firstInsert[0])).toContain('default_reasoning_effort');
      expect(String(firstInsert[0])).not.toContain('responses_encoding');
      expect(
        execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE mar_agent_models'))
      ).toHaveLength(0);
      expect(firstParams[10]).toBe(JSON.stringify(['low', 'high']));
      expect(firstParams[11]).toBe('high');
      expect(firstParams[6]).toBe(expectedContext);
      expect(firstParams[7]).toBe(32_000);
      expect(firstParams[12]).toBe(false);
      expect(firstParams[13]).toBe(true);
      expect(modelSettingsDocument(execute, String(firstParams[0]))).toEqual({
        version: 1,
        unifiedCompact: false,
        contextGcMode: 'off',
        hostedWebSearch: true,
        serviceTier: 'default',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      });

      const miniParams = modelInsert('gpt-codex-mini')[1]!;
      expect(miniParams[6]).toBe(120_000);
      expect(miniParams[7]).toBe(16_000);
      expect(miniParams[12]).toBe(false);
      expect(miniParams[13]).toBe(false);
      expect(modelSettingsDocument(execute, String(miniParams[0]))).toEqual({
        version: 1,
        unifiedCompact: false,
        contextGcMode: 'off',
        hostedWebSearch: false,
        serviceTier: 'default',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      });

      const unsupportedParams = modelInsert('unsupported-reasoning')[1]!;
      expect(unsupportedParams[10]).toBe(JSON.stringify([]));
      expect(unsupportedParams[11]).toBe('medium');
      expect(modelInsert('small-context')[1]?.[7]).toBe(7_999);
      expect(connection.commit).toHaveBeenCalledOnce();
      expect(connection.rollback).not.toHaveBeenCalled();
      expect(connection.release).toHaveBeenCalledOnce();
    }
  );
  it('imports the same upstream model and display name independently for another credential', async () => {
    const existingCredentialId = 'credential-1';
    const importedCredentialId = 'credential-2';
    const upstreamModelId = 'gpt-codex';
    const existing = {
      id: importedCodexModelId(existingCredentialId, upstreamModelId),
      name: 'Shared Name',
      normalized_name: 'shared name',
      protocol: 'OPENAI_RESPONSES',
      base_url: 'https://chatgpt.com/backend-api/codex',
      credential: JSON.stringify({
        type: 'CREDENTIAL_REF',
        credentialId: existingCredentialId
      }),
      model_id: upstreamModelId,
      context_window_tokens: 200_000,
      max_output_tokens: 16_000,
      input_capabilities: JSON.stringify(['TEXT']),
      output_capabilities: JSON.stringify(['TEXT']),
      reasoning_efforts: JSON.stringify(['high']),
      default_reasoning_effort: 'high',
      enabled: 1,
      sort_order: 0
    };
    const execute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
      if (String(sql).includes('SELECT id FROM users'))
        return [[{ id: parameters?.[0] }], []] as never;
      void parameters;
      if (String(sql).includes('SELECT sort_order FROM mar_agent_models'))
        return [[existing], []] as never;
      if (String(sql).includes('SELECT COALESCE(MAX(sort_order)'))
        return [[{ next_sort_order: 1 }], []] as never;
      return [{ affectedRows: 2 }, []] as never;
    });
    const connection = {
      beginTransaction: vi.fn(),
      execute,
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const service = new MarAgentModelService(
      {
        raw: { getConnection: vi.fn().mockResolvedValue(connection) }
      } as never,
      Date.now,
      undefined,
      undefined,
      { assertModelCredentialBinding: vi.fn() }
    );
    const catalog: CodexModelCatalog = {
      catalogHash: 'd'.repeat(64),
      fetchedAt: 10,
      models: [
        {
          upstreamModelId,
          displayName: 'Shared Name',
          contextWindowTokens: 200_000,
          maxOutputTokens: 16_000,
          reasoningEfforts: ['high'],
          defaultReasoningEffort: 'high',
          unsupportedReasoningEfforts: [],
          inputCapabilities: ['TEXT'],
          hostedWebSearch: true,
          warnings: [],
          requiredInputs: []
        }
      ]
    };

    const expectedModelId = expect.stringMatching(/^model-[A-Za-z0-9_-]{16}$/u);
    await expect(
      service.importCodexModels(7, importedCredentialId, catalog, {
        catalogHash: catalog.catalogHash,
        models: [{ upstreamModelId, enabled: true }]
      })
    ).resolves.toEqual({
      items: [
        {
          upstreamModelId,
          status: 'CREATED',
          modelId: expectedModelId
        }
      ]
    });
    const insert = execute.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO mar_agent_models')
    );
    expect(insert?.[1]?.[0]).toEqual(expectedModelId);
    expect(insert?.[1]?.[0]).not.toBe(existing.id);
    expect(insert?.[1]?.[1]).toBe('Shared Name');
    expect(insert?.[1]?.[4]).toBe(
      JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: importedCredentialId })
    );
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('resource_grants'))).toBe(false);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it.each([
    'https://chatgpt.com/backend-api/codex',
    'https://api.openai.com/v1',
    'https://cli-chat-proxy.grok.com/v1'
  ])('creates independent models on repeated catalog imports for %s', async (baseUrl) => {
    const upstreamModelId = 'gpt-codex';
    const credentialId = 'credential-1';
    const existing = {
      id: importedCodexModelId(credentialId, upstreamModelId),
      name: 'GPT Codex',
      normalized_name: 'gpt codex',
      protocol: 'OPENAI_RESPONSES',
      base_url: baseUrl,
      credential: JSON.stringify({ type: 'CREDENTIAL_REF', credentialId }),
      model_id: upstreamModelId,
      context_window_tokens: 200_000,
      max_output_tokens: 16_000,
      input_capabilities: JSON.stringify(['TEXT', 'IMAGE']),
      output_capabilities: JSON.stringify(['TEXT']),
      reasoning_efforts: JSON.stringify(['low', 'high']),
      default_reasoning_effort: 'high',
      code_mode: 1,
      high_density_compaction: 1,
      modelSettings: {
        version: 1,
        hostedWebSearch: true,
        serviceTier: 'priority',
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      },
      enabled: 1,
      sort_order: 3
    };
    const storedOrders = [{ sort_order: existing.sort_order }];
    const execute = vi.fn(async (sql: unknown, parameters?: readonly unknown[]) => {
      if (String(sql).includes('SELECT id FROM users'))
        return [[{ id: parameters?.[0] }], []] as never;
      if (String(sql).includes('SELECT sort_order FROM mar_agent_models'))
        return [storedOrders, []] as never;
      if (String(sql).includes('INSERT INTO mar_agent_models'))
        storedOrders.push({ sort_order: Number(parameters?.[14]) });
      return [{ affectedRows: 1 }, []] as never;
    });
    const connection = {
      beginTransaction: vi.fn(),
      execute,
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const service = new CoreMarAgentModelService(
      {
        raw: { getConnection: vi.fn().mockResolvedValue(connection) }
      } as never,
      () => 20,
      undefined,
      managementAccess(),
      {
        assertModelCredentialBinding: vi.fn(),
        credentialTarget: vi.fn().mockResolvedValue(baseUrl)
      }
    );
    const catalog: CodexModelCatalog = {
      catalogHash: 'e'.repeat(64),
      fetchedAt: 10,
      models: [
        {
          upstreamModelId,
          displayName: 'GPT Codex',
          contextWindowTokens: 200_000,
          maxOutputTokens: 16_000,
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
          unsupportedReasoningEfforts: [],
          inputCapabilities: ['TEXT', 'IMAGE'],
          hostedWebSearch: true,
          warnings: [],
          requiredInputs: []
        }
      ]
    };

    const request = {
      catalogHash: catalog.catalogHash,
      models: [{ upstreamModelId, enabled: true }]
    };
    const first = await service.importCodexModels(7, credentialId, catalog, request);
    const second = await service.importCodexModels(7, credentialId, catalog, request);
    for (const result of [first, second]) {
      expect(result.items).toEqual([
        {
          upstreamModelId,
          status: 'CREATED',
          modelId: expect.stringMatching(/^model-[A-Za-z0-9_-]{16}$/u)
        }
      ]);
      expect(result.items[0]?.modelId).not.toBe(existing.id);
    }
    expect(first.items[0]?.modelId).not.toBe(second.items[0]?.modelId);
    const inserts = execute.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO mar_agent_models')
    );
    expect(inserts).toHaveLength(2);
    expect(inserts.map((insert) => insert[1]?.[14])).toEqual([4, 5]);
    for (const insert of inserts) {
      expect(insert[1]?.[3]).toBe(baseUrl);
      expect(insert[1]?.[4]).toBe(JSON.stringify({ type: 'CREDENTIAL_REF', credentialId }));
      expect(insert[1]?.[12]).toBe(false);
      expect(insert[1]?.[13]).toBe(true);
      const expectedTransport =
        baseUrl === 'https://cli-chat-proxy.grok.com/v1'
          ? { transport: 'HTTP', httpVersion: '1.1' }
          : { transport: 'WEBSOCKET' };
      const expectedPreviousResponseId = baseUrl !== 'https://cli-chat-proxy.grok.com/v1';
      expect(modelSettingsDocument(execute, String(insert[1]?.[0]))).toEqual({
        version: 1,
        unifiedCompact: false,
        contextGcMode: 'off',
        hostedWebSearch: true,
        serviceTier: 'default',
        responsesTransport: expectedTransport,
        responsesPreviousResponseId: expectedPreviousResponseId
      });
      if (baseUrl === 'https://cli-chat-proxy.grok.com/v1') {
        expect(modelSettingsDocument(execute, String(insert[1]?.[0]))).toMatchObject({
          hostedWebSearch: true,
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        });
      }
    }
    expect(
      execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE mar_agent_models'))
    ).toBe(false);
    expect(
      execute.mock.calls.some(
        ([sql, parameters]) =>
          String(sql).startsWith('INSERT INTO system_settings') &&
          parameters?.[0] === `mar_agent_model_config:${existing.id}`
      )
    ).toBe(false);
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('resource_grants'))).toBe(false);
    expect(connection.commit).toHaveBeenCalledTimes(2);
  });
  it('rejects an import when the live catalog hash changed', async () => {
    const service = new MarAgentModelService({ raw: { getConnection: vi.fn() } } as never);
    await expect(
      service.importCodexModels(
        7,
        'credential-1',
        {
          catalogHash: 'a'.repeat(64),
          fetchedAt: 1,
          models: []
        },
        {
          catalogHash: 'b'.repeat(64),
          models: [
            {
              upstreamModelId: 'gpt-codex',
              enabled: true
            }
          ]
        }
      )
    ).rejects.toThrow('CODEX_CATALOG_CHANGED');
  });
  it('records Node transport test results without making a Server-side model request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const execute = vi.fn(async () => [{ affectedRows: 1 }, []]);
    const service = new MarAgentModelService({ raw: { execute } } as never, () => 123);

    await service.recordTestResult('coding-id', {
      success: false,
      code: 'invalid_request_error',
      message: 'Store must be set to false',
      httpStatus: 400
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      'UPDATE mar_agent_models SET last_tested_at=?,last_test_status=?,last_test_code=?,updated_at=? WHERE id=?',
      [123, 'FAILED', 'invalid_request_error', 123, 'coding-id']
    );
    fetchMock.mockRestore();
  });
  it('returns all enabled models as runtime configurations for internal management callers', async () => {
    const service = new MarAgentModelService(
      database([
        [
          [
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
              last_tested_at: null,
              last_test_status: 'UNVERIFIED',
              last_test_code: null
            },
            {
              id: 'review-id',
              name: 'Review Mini',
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
              last_tested_at: null,
              last_test_status: 'UNVERIFIED',
              last_test_code: null
            }
          ],
          []
        ]
      ])
    );
    const result = await service.runtimeConfigurations();
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: 'coding-id',
      credential: { type: 'INLINE_API_KEY', value: 'coding-secret' },
      enabled: true
    });
    expect(result[1]).toMatchObject({
      id: 'review-id',
      credential: { type: 'INLINE_API_KEY', value: 'review-secret' },
      enabled: true
    });
    expect(JSON.stringify(result)).not.toContain('apiKeyConfigured');
  });
});
