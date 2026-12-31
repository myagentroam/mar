import { vi } from 'vitest';
import type { MysqlServerDatabase } from '../../../ee/server/src/mysql/server-database.js';

export function database(responses: unknown[] = []) {
  const storedBindings = new Map<string, string>();
  const settings = new Map<string, string>();
  let candidateRows: readonly Record<string, unknown>[] | undefined;
  const execute = vi.fn(async (...args: unknown[]) => {
    const sql = String(args[0]);
    const values = Array.isArray(args[1]) ? args[1] : [];
    if (sql.startsWith('SELECT id,owner_type,owner_user_id,created_by FROM mar_agent_models')) {
      const response = responses.shift() ?? [candidateRows ?? [], []];
      if (
        Array.isArray(response) &&
        Array.isArray(response[0]) &&
        response[0].every((row: unknown) => typeof row === 'object' && row !== null)
      ) {
        const [rows, metadata] = response as [readonly Record<string, unknown>[], unknown];
        candidateRows = rows.filter(
          (row) =>
            (!sql.includes('enabled=1') ||
              row['enabled'] === undefined ||
              Boolean(row['enabled'])) &&
            (!sql.includes('conversation_model=1') ||
              row['conversation_model'] === undefined ||
              Boolean(row['conversation_model']))
        );
        return [
          candidateRows.map((row) =>
            'owner_type' in row
              ? {
                  id: row['id'],
                  owner_type: row['owner_type'],
                  owner_user_id: row['owner_user_id'],
                  created_by: row['created_by']
                }
              : {
                  id: row['id'],
                  owner_type: 'PERSONAL',
                  owner_user_id: 7,
                  created_by: row['created_by'] ?? 7
                }
          ),
          metadata
        ];
      }
      return response;
    }
    if (sql.includes('LEFT JOIN system_settings model_settings')) {
      const queued = responses[0];
      const queuedHasModelRows =
        Array.isArray(queued) &&
        Array.isArray(queued[0]) &&
        queued[0].some(
          (row: unknown) =>
            typeof row === 'object' && row !== null && 'id' in row && 'protocol' in row
        );
      const response = queuedHasModelRows
        ? responses.shift()
        : candidateRows === undefined
          ? (responses.shift() ?? [[], []])
          : [candidateRows, []];
      if (
        Array.isArray(response) &&
        Array.isArray(response[0]) &&
        response[0].every((row: unknown) => typeof row === 'object' && row !== null)
      ) {
        const [allRows, metadata] = response as [readonly Record<string, unknown>[], unknown];
        const idList = sql.match(/\bmodel\.id\s+IN\s*\(([^)]*)\)/iu)?.[1];
        const ids =
          idList === undefined ? [] : values.slice(0, (idList.match(/\?/gu) ?? []).length);
        const selectedRows =
          ids.length > 0
            ? allRows.filter((row) => ids.includes(String(row['id'])))
            : /\bWHERE\s+model\.id\s*=\s*\?/iu.test(sql)
              ? allRows.filter((row) => String(row['id']) === String(values[0]))
              : allRows;
        const rows = selectedRows.filter(
          (row) =>
            (!sql.includes('model.enabled=1') ||
              row['enabled'] === undefined ||
              Boolean(row['enabled'])) &&
            (!sql.includes('model.conversation_model=1') ||
              row['conversation_model'] === undefined ||
              Boolean(row['conversation_model']))
        );
        for (const row of rows) {
          if (typeof row['id'] !== 'string' || typeof row['protocol'] !== 'string') continue;
          if (typeof row['credential'] === 'string')
            storedBindings.set(row['id'], row['credential']);
          const key = `mar_agent_model_config:${row['id']}`;
          if (settings.has(key)) continue;
          const configured = Object.hasOwn(row, 'modelSettings')
            ? row['modelSettings']
            : row['model_settings'];
          if (configured === null) continue;
          const value =
            configured ??
            (row['protocol'] === 'ANTHROPIC_MESSAGES'
              ? { version: 1 }
              : { version: 1, hostedWebSearch: false, responsesPreviousResponseId: false });
          settings.set(key, typeof value === 'string' ? value : JSON.stringify(value));
        }
        return [
          rows.map((row) => {
            const key = `mar_agent_model_config:${String(row['id'])}`;
            const databaseRow = Object.fromEntries(
              Object.entries(row).filter(
                ([name]) => name !== 'modelSettings' && name !== 'model_settings'
              )
            );
            const joinedRow = { ...databaseRow, model_settings: settings.get(key) ?? null };
            return 'owner_type' in joinedRow
              ? joinedRow
              : {
                  ...joinedRow,
                  owner_type: 'PERSONAL',
                  owner_user_id: 7,
                  owner_organization_id: null
                };
          }),
          metadata
        ];
      }
      return response;
    }
    if (sql.includes('system_settings')) {
      if (sql.startsWith('SELECT'))
        return [
          [...settings]
            .filter(([key]) => values.includes(key))
            .map(([setting_key, setting_value]) => ({ setting_key, setting_value })),
          []
        ];
      if (sql.startsWith('INSERT')) settings.set(String(values[0]), String(values[1]));
      if (sql.startsWith('DELETE')) settings.delete(String(values[0]));
      return [{ affectedRows: 1 }];
    }
    const response = responses.shift() ?? [{ affectedRows: 1 }];
    if (
      Array.isArray(response) &&
      Array.isArray(response[0]) &&
      response[0].every((row: unknown) => typeof row === 'object' && row !== null)
    ) {
      const [rows, metadata] = response as [readonly Record<string, unknown>[], unknown];
      return [
        rows.map((row) => {
          const databaseRow = Object.fromEntries(
            Object.entries(row).filter(
              ([key]) => key !== 'modelSettings' && key !== 'model_settings'
            )
          );
          return 'owner_type' in databaseRow
            ? databaseRow
            : {
                ...databaseRow,
                owner_type: 'PERSONAL',
                owner_user_id: 7,
                owner_organization_id: null
              };
        }),
        metadata
      ];
    }
    return response;
  });
  const connectionExecute = vi.fn(async (...args: unknown[]) => {
    const sql = String(args[0]);
    const values = Array.isArray(args[1]) ? args[1] : [];
    if (sql.includes('SELECT id FROM users')) return [values.map((id) => ({ id })), []];
    if (
      sql ===
      "SELECT id FROM mar_agent_models WHERE id=? AND credential->>'$.credentialId'=? FOR UPDATE"
    ) {
      const stored = storedBindings.get(String(values[0]));
      const credential = stored && JSON.parse(stored);
      return [credential?.credentialId === values[1] ? [{ id: values[0] }] : [], []];
    }
    if (/^SELECT id FROM mar_agent_models WHERE id=\? FOR (?:SHARE|UPDATE)$/u.test(sql))
      return [[{ id: values[0] }], []];
    if (
      sql.includes(
        'SELECT id,name,owner_type,owner_organization_id FROM mar_agent_models WHERE id=? FOR UPDATE'
      )
    )
      return [[{ id: values[0] }], []];
    if (sql.includes('SELECT id FROM mar_agent_models FOR UPDATE'))
      return [[{ sort_order: 0 }], []];
    return execute(...args);
  });
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    execute: connectionExecute,
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn()
  };
  return {
    raw: { execute, getConnection: vi.fn(async () => connection) },
    connection
  } as unknown as MysqlServerDatabase & {
    raw: { execute: typeof execute };
    connection: typeof connection;
  };
}

export function modelSettingsDocument(
  execute: { mock: { calls: readonly (readonly unknown[])[] } },
  modelId: string
): unknown {
  const write = execute.mock.calls.find(
    ([sql, parameters]) =>
      String(sql).startsWith('INSERT INTO system_settings') &&
      Array.isArray(parameters) &&
      parameters[0] === `mar_agent_model_config:${modelId}`
  );
  return write === undefined ? undefined : JSON.parse(String((write[1] as unknown[])[1]));
}

export const input = {
  name: 'Coding',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://gateway.example.test',
  apiKey: 'secret',
  modelId: 'coding',
  contextWindowTokens: 200000,
  maxOutputTokens: 16384,
  inputCapabilities: ['TEXT', 'IMAGE'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  defaultReasoningEffort: 'medium',
  hostedWebSearch: false,
  enabled: true,
  sortOrder: 0
};

export function modelServiceRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Model ${id}`,
    protocol: 'ANTHROPIC_MESSAGES',
    base_url: input.baseUrl,
    credential: JSON.stringify({ type: 'INLINE_API_KEY', value: `${id}-secret` }),
    model_id: `upstream-${id}`,
    context_window_tokens: 128_000,
    max_output_tokens: 8_192,
    input_capabilities: '["TEXT"]',
    output_capabilities: '["TEXT"]',
    reasoning_efforts: '[]',
    default_reasoning_effort: 'medium',
    conversation_model: 1,
    title_generation: 0,
    code_mode: 0,
    enabled: 1,
    sort_order: 0,
    last_tested_at: null,
    last_test_status: 'UNVERIFIED',
    last_test_code: null,
    owner_type: 'PERSONAL',
    owner_user_id: 7,
    owner_organization_id: null,
    created_by: 7,
    public_access: 0,
    modelSettings: { version: 1 },
    ...overrides
  };
}

export function managementAccess() {
  return {
    canUseModel: vi.fn(async () => true),
    canManageModel: vi.fn(async (_userId: number, _modelId: string) => true),
    assertOwnershipSelection: vi.fn(async () => undefined)
  };
}
