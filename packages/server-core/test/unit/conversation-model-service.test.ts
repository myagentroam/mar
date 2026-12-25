import { describe, expect, it, vi } from 'vitest';
import { userModelNames } from '../../src/user-model-names.js';
import { MarAgentModelService } from '../../src/mar-agent-model-service.js';

describe('Conversation model directory', () => {
  function directory() {
    const base = {
      name: 'Shared name',
      protocol: 'ANTHROPIC_MESSAGES',
      base_url: 'https://example.test',
      model_id: 'upstream',
      context_window_tokens: 200000,
      max_output_tokens: 4096,
      input_capabilities: ['TEXT'],
      output_capabilities: ['TEXT'],
      reasoning_efforts: [],
      default_reasoning_effort: 'medium',
      title_generation: 0,
      code_mode: 0,
      conversation_model: 1,
      enabled: 1,
      sort_order: 0,
      owner_type: 'PERSONAL',
      owner_user_id: 7,
      created_by: 7,
      last_tested_at: null,
      last_test_status: 'UNVERIFIED',
      last_test_code: null,
      credential: { type: 'INLINE_API_KEY', value: 'test-only' },
      model_settings: { version: 1 }
    } as const;
    const rows = [
      { ...base, id: 'auxiliary', conversation_model: 0 },
      { ...base, id: 'conversation' },
      {
        ...base,
        id: 'duplicate',
        owner_type: 'ORGANIZATION',
        owner_user_id: null,
        owner_organization_id: 1
      },
      // The v25 migration gives existing models the conversation-purpose default.
      { ...base, id: 'legacy', name: 'Legacy' },
      { ...base, id: 'disabled', name: 'Disabled', enabled: 0 },
      { ...base, id: 'forbidden', name: 'Forbidden' }
    ];
    const execute = vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      if (sql.startsWith('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.startsWith('SELECT id,owner_type,owner_user_id,created_by')) {
        return [
          rows.filter(
            (row) =>
              (!sql.includes('enabled=1') || row.enabled === 1) &&
              (!sql.includes('conversation_model=1') || row.conversation_model === 1)
          ),
          []
        ];
      }
      if (sql.startsWith('SELECT model.id,') || sql.startsWith('SELECT model.*,')) {
        const selected = rows.filter((row) => parameters.includes(row.id));
        expect(selected.some((row) => row.id === 'forbidden')).toBe(false);
        return [
          selected.filter(
            (row) =>
              (!sql.includes('model.enabled=1') || row.enabled === 1) &&
              (!sql.includes('model.conversation_model=1') || row.conversation_model === 1)
          ),
          []
        ];
      }
      if (
        sql.startsWith('SELECT setting_value FROM system_settings') ||
        sql.startsWith('SELECT setting_key,setting_value FROM system_settings') ||
        sql.startsWith('SELECT model_id,sort_order FROM user_mar_agent_model_orders')
      )
        return [[], []];
      throw new Error(`Unexpected directory query: ${sql}`);
    });
    const canUseModel = vi.fn(async (_userId: number, id: string) => id !== 'forbidden');
    const service = new MarAgentModelService({ raw: { execute } } as never, undefined, undefined, {
      canUseModel,
      canManageModel: canUseModel
    });
    return { service, execute, canUseModel };
  }

  it('filters purpose before disambiguating names without narrowing the auxiliary catalog', async () => {
    const { service, execute, canUseModel } = directory();
    const conversation = await service.listForUser(7);
    expect(conversation.map(({ id }) => id)).toEqual(['conversation', 'duplicate', 'legacy']);
    expect(conversation[0]?.name).toBe('Shared name (Personal)');
    expect(conversation[2]?.name).toBe('Legacy');
    expect(new Set(conversation.map(({ name }) => name)).size).toBe(3);
    const runtime = await service.runtimeConfigurationsForUser(7);
    expect(runtime.filter((m) => m.conversationModel).map((m) => m.name)).toEqual(
      conversation.map((m) => m.name)
    );
    expect(runtime[0]?.name).toBe('Shared name');
    for (const model of conversation) expect(model).not.toHaveProperty('ownership');
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('WHERE enabled=1 AND conversation_model=1')
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('model.enabled=1 AND model.conversation_model=1'),
      ['conversation', 'duplicate', 'legacy']
    );
    for (const model of conversation) expect(model).not.toHaveProperty('credential');
    expect((await service.listManagedForUser(7)).map((model) => model.id)).toEqual([
      'auxiliary',
      'conversation',
      'duplicate',
      'legacy',
      'disabled'
    ]);
    expect((await service.storedConfigurationsForUser(7)).map((model) => model.id)).toEqual([
      'auxiliary',
      'conversation',
      'duplicate',
      'legacy'
    ]);
    const personal = (await service.storedConfigurationsForUser(7, true)).filter(
      (model) => model.hostedPersonal
    );
    expect(personal.map((model) => model.id)).toEqual(['conversation', 'legacy']);
    expect(
      (await service.storedConfigurationsForUser(8, true)).some((model) => model.hostedPersonal)
    ).toBe(false);
    expect(canUseModel).toHaveBeenCalledWith(7, 'forbidden');
  });

  it('only qualifies collisions and keeps stable wire-safe labels across reordering', async () => {
    const locale = vi.fn(async () => 'en-US' as const);
    const paths = vi.fn(async () => new Map<number, string[]>());
    const name = 'x'.repeat(128);
    const one = { name: 'Solo', id: 'one', modelId: 'primary' };
    expect((await userModelNames([one], locale, paths)).size).toBe(0);
    expect(locale).not.toHaveBeenCalled();
    expect(paths).not.toHaveBeenCalled();
    const models = [
      one,
      { ...one, id: 'two', modelId: 'other' },
      { ...one, id: 'three', modelId: 'other' },
      { ...one, id: 'four', name },
      { ...one, id: 'five', name },
      { ...one, id: 'six', name: 'Solo (Personal · primary)' }
    ];
    const names = await userModelNames(models, locale, paths);
    expect(names).toEqual(await userModelNames([...models].reverse(), locale, paths));
    expect(names.has('six')).toBe(false);
    expect(names.get('two')).toBe('Solo (Personal · other) #two');
    expect(names.get('one')).toBe('Solo (Personal · primary) #one');
    expect(new Set(models.map((m) => names.get(m.id) ?? m.name)).size).toBe(models.length);
    for (const label of names.values()) expect(label.length).toBeLessThanOrEqual(128);
  });

  it('keeps colliding short IDs attached to their configurations after a reorder', async () => {
    const pair = ['model-a123456', 'model-b123456'].map((id) => ({
      id,
      name: 'Atlas',
      modelId: 'same'
    }));
    const labels = (models: typeof pair) =>
      userModelNames(
        models,
        async () => 'en-US',
        async () => new Map()
      );
    const forward = await labels(pair);
    expect(new Set(forward.values()).size).toBe(2);
    expect(await labels([...pair].reverse())).toEqual(forward);
  });

  it('leaves room for the owner when a display name fills the wire limit', async () => {
    const name = 'x'.repeat(128);
    const labels = await userModelNames(
      [
        { id: 'one', name, modelId: 'shared' },
        { id: 'two', name, modelId: 'shared', organization: 1 }
      ],
      async () => 'zh-CN',
      async () => new Map([[1, ['研发中心']]])
    );
    expect(labels.get('one')).toContain('（个人）');
    expect(labels.get('two')).toContain('（研发中心）');
    for (const label of labels.values()) expect(label.length).toBeLessThanOrEqual(128);
  });

  it('keeps a short model name readable even with a long organization path', async () => {
    const models = [1, 2].map((organization) => ({
      id: String(organization),
      name: 'Atlas',
      modelId: 'm',
      organization
    }));
    const labels = await userModelNames(
      models,
      async () => 'zh-CN',
      async () =>
        new Map([
          [1, ['x'.repeat(121), 'Lab']],
          [2, ['West', 'Lab']]
        ])
    );
    expect(labels.get('1')).toMatch(/^Atlas（x+…） #1$/u);
    expect(labels.get('1')!.length).toBeLessThanOrEqual(128);
    expect(labels.get('2')).toBe('Atlas（West / Lab）');
  });

  it('refuses an explicitly selected auxiliary conversation model at the legacy delivery boundary', async () => {
    const { service } = directory();
    await expect(service.stored('auxiliary')).resolves.toMatchObject({
      enabled: true,
      conversationModel: false
    });
    await expect(service.runtimeForUser(7, 'auxiliary')).rejects.toThrow(
      'MAR_AGENT_MODEL_DISABLED'
    );
  });
});
