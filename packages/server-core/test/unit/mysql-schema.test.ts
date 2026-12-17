import {
  withMysqlTransaction,
  lockMysqlUsers,
  lockMysqlWorkspace,
  lockMysqlSkillSource,
  lockMysqlTemplateVersion
} from '../../src/mysql-reference-store.js';
import { CONVERSATION_DIRECTORY_SCHEMA } from '../../src/conversation-directory-migration.js';
import { describe, expect, it, vi } from 'vitest';
import {
  validateMysqlConnectorReferences,
  CORE_MYSQL_BASELINE_VERSION,
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA,
  CORE_MYSQL_SCHEMA_V46
} from '../../src/mysql-schema.js';
import { MYSQL_MIGRATION_DEMO } from '../../src/mysql-migration-demo.js';
import { personalAgentTable } from '../../src/personal-agent-migration.js';
import {
  normalizeMysqlTableDefinition,
  assertMysqlNoForeignKeys,
  validateMysqlReferences,
  validateMysqlSchema
} from '../../src/mysql-schema-support.js';

function schemaConnection() {
  const definitions = new Map<string, string>();
  const query = vi.fn(async (sql: string) => {
    const create = /^CREATE TABLE IF NOT EXISTS `([^`]+)`/u.exec(sql);
    if (create) {
      definitions.set(create[1]!, sql.replace(' IF NOT EXISTS', ''));
      return [[], []];
    }
    const name = /^SHOW CREATE TABLE `([^`]+)`/u.exec(sql)?.[1];
    return [[{ 'Create Table': definitions.get(name ?? '') }], []];
  });
  return { definitions, query };
}

describe('Core MySQL schema', () => {
  it('adds Personal Agent auto preferences idempotently and rejects incompatible columns', async () => {
    const migration = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 61);
    expect(migration).toBeDefined();
    expect(CORE_MYSQL_SCHEMA['personal_agents']).toBe(personalAgentTable);

    let columns: Record<string, unknown>[] = [];
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes('information_schema.COLUMNS')) return [columns, []];
      if (sql.startsWith('ALTER TABLE personal_agents ')) {
        columns = [
          {
            COLUMN_NAME: 'auto_handle',
            COLUMN_TYPE: 'tinyint(1)',
            IS_NULLABLE: 'NO',
            COLUMN_DEFAULT: '0'
          },
          {
            COLUMN_NAME: 'auto_revision',
            COLUMN_TYPE: 'bigint unsigned',
            IS_NULLABLE: 'NO',
            COLUMN_DEFAULT: '0'
          }
        ];
        return [[], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const query = vi.fn(async () => [[{ 'Create Table': personalAgentTable }], []]);

    await migration!.up({ execute, query } as never);
    await migration!.up({ execute, query } as never);
    expect(execute.mock.calls.filter(([sql]) => sql.startsWith('ALTER TABLE'))).toHaveLength(1);
    expect(execute).toHaveBeenCalledWith(
      "ALTER TABLE personal_agents ADD COLUMN auto_handle tinyint(1) NOT NULL DEFAULT '0', ADD COLUMN auto_revision bigint unsigned NOT NULL DEFAULT '0'"
    );

    columns[0] = { ...columns[0]!, COLUMN_DEFAULT: '1' };
    await expect(migration!.up({ execute, query } as never)).rejects.toThrow(
      'SERVER_DATABASE_SCHEMA_INVALID'
    );
    expect(execute.mock.calls.filter(([sql]) => sql.startsWith('ALTER TABLE'))).toHaveLength(1);
  });

  it('registers the idempotent Conversation Directory v56 migration in the current schema', async () => {
    const migration = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 56);
    expect(migration).toBeDefined();
    expect(CORE_MYSQL_SCHEMA).toMatchObject(CONVERSATION_DIRECTORY_SCHEMA);

    const { definitions, query } = schemaConnection();
    await migration!.up({ query } as never);
    await migration!.up({ query } as never);
    expect([...definitions.keys()].sort()).toEqual(
      Object.keys(CONVERSATION_DIRECTORY_SCHEMA).sort()
    );
  });

  it('refuses unexpected instruction scopes before changing account data in v55', async () => {
    const step = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 55)!;
    const execute = vi.fn(async () => [[{ COLUMN_TYPE: "enum('COMMON','UNKNOWN')" }], []]);
    await expect(step.up({ execute } as never)).rejects.toThrow('SERVER_DATABASE_SCHEMA_INVALID');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an incompatible existing Conversation Directory table', async () => {
    const migration = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 56)!;
    const definitions = new Map([
      ['conversation_projects', 'CREATE TABLE `conversation_projects` (`wrong` int)']
    ]);
    const query = vi.fn(async (sql: string) => {
      const create = /^CREATE TABLE IF NOT EXISTS `([^`]+)`/u.exec(sql);
      if (create) {
        if (!definitions.has(create[1]!))
          definitions.set(create[1]!, sql.replace(' IF NOT EXISTS', ''));
        return [[], []];
      }
      const name = /^SHOW CREATE TABLE `([^`]+)`/u.exec(sql)?.[1];
      return [[{ 'Create Table': definitions.get(name ?? '') }], []];
    });
    await expect(migration.up({ query } as never)).rejects.toThrow(
      'SERVER_DATABASE_SCHEMA_MISMATCH'
    );
  });

  it('creates and validates every Core v46 table idempotently', async () => {
    const database = schemaConnection();
    const baseline = CORE_MYSQL_MIGRATIONS[0]!;

    const execute = vi.fn(async () => [[], []]);
    const connection = { query: database.query, execute, release: vi.fn() };
    await baseline.up(connection);
    await baseline.up(connection);
    expect(execute).toHaveBeenCalledTimes(2);

    expect([...database.definitions.keys()].sort()).toEqual(
      Object.keys(CORE_MYSQL_SCHEMA_V46).sort()
    );
    expect(database.query.mock.calls.filter(([sql]) => sql.startsWith('CREATE TABLE')).length).toBe(
      Object.keys(CORE_MYSQL_SCHEMA_V46).length * 2
    );
  });

  it('projects connector instances and sparse target overrides into the current schema', () => {
    const instances = CORE_MYSQL_SCHEMA.mar_agent_image_models!;
    expect(instances).toContain('`package_id` varchar(128) NOT NULL');
    expect(instances).toContain('`binding_revision` bigint unsigned NOT NULL');
    expect(instances).toContain('UNIQUE KEY `mar_agent_image_models_personal_package`');
    expect(instances).not.toContain('`provider` enum');
    expect(instances).not.toContain('`sort_order`');
    expect(CORE_MYSQL_SCHEMA.connector_node_overrides).toContain("enum('ON','OFF')");
    expect(CORE_MYSQL_SCHEMA.connector_node_overrides).toContain('`revision` varchar(64) NOT NULL');
    expect(CORE_MYSQL_SCHEMA.connector_workspace_overrides).toContain(
      'PRIMARY KEY (`node_id`,`workspace_id`,`instance_id`)'
    );
    expect(CORE_MYSQL_SCHEMA.connector_workspace_overrides).toContain(
      '`revision` varchar(64) NOT NULL'
    );
    expect(CORE_MYSQL_SCHEMA).not.toHaveProperty('connector_credentials');
  });

  it('refuses ambiguous legacy connector rows before changing the image catalog', async () => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes('information_schema.COLUMNS'))
        return [[{ COLUMN_NAME: 'id' }, { COLUMN_NAME: 'package_id' }], []];
      if (sql.includes('GROUP BY owner_type'))
        return [[{ owner_type: 'PERSONAL', owner_user_id: 7, instance_count: 2 }], []];
      return [[], []];
    });
    const migration = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 52)!;

    await expect(migration.up({ execute } as never)).rejects.toThrow(
      'CONNECTOR_MIGRATION_SELECTION_REQUIRED'
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[0]).toContain('WHERE package_id IS NULL');
  });

  it('does not treat already migrated connector packages as legacy ownership conflicts', async () => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes('information_schema.COLUMNS'))
        return [
          [
            { COLUMN_NAME: 'id' },
            { COLUMN_NAME: 'package_id' },
            { COLUMN_NAME: 'config_version' },
            { COLUMN_NAME: 'default_enabled' },
            { COLUMN_NAME: 'revision' },
            { COLUMN_NAME: 'binding_revision' }
          ],
          []
        ];
      if (sql.includes('GROUP BY owner_type')) return [[], []];
      if (sql.includes('WHERE package_id IS NULL')) return [[], []];
      throw new Error('MIGRATION_CONTINUED');
    });
    const migration = CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 52)!;

    await expect(migration.up({ execute } as never)).rejects.toThrow('MIGRATION_CONTINUED');
    expect(execute.mock.calls[1]?.[0]).toContain('WHERE package_id IS NULL');
  });

  it('keeps the early Demo Migration isolated from the executable catalog', async () => {
    expect(MYSQL_MIGRATION_DEMO.version).toBeLessThan(CORE_MYSQL_BASELINE_VERSION);
    expect(CORE_MYSQL_MIGRATIONS).not.toContain(MYSQL_MIGRATION_DEMO);
    const query = vi.fn(async () => [[], []]);
    const execute = vi.fn(async () => [[], []]);

    await MYSQL_MIGRATION_DEMO.up({ query, execute } as never);

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('CREATE TABLE IF NOT EXISTS `mysql_migration_demo`')
    );
    expect(query).toHaveBeenNthCalledWith(2, 'START TRANSACTION');
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO `mysql_migration_demo`')
    );
    expect(query).toHaveBeenNthCalledWith(3, 'COMMIT');
  });

  it('rolls back failed Demo Migration data work and propagates the error', async () => {
    const failure = new Error('DEMO_WRITE_FAILED');
    const query = vi.fn(async () => [[], []]);
    const execute = vi.fn(async () => {
      throw failure;
    });

    await expect(MYSQL_MIGRATION_DEMO.up({ query, execute } as never)).rejects.toBe(failure);
    expect(query).toHaveBeenLastCalledWith('ROLLBACK');
  });

  it('does not ignore incompatible existing tables', async () => {
    const query = vi.fn(async () => [[{ 'Create Table': 'CREATE TABLE `wrong` (id int)' }], []]);
    await expect(
      validateMysqlSchema({ query }, { users: CORE_MYSQL_SCHEMA.users! })
    ).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
  });

  it('ignores only table auto-increment counters and definition ordering', () => {
    expect(
      normalizeMysqlTableDefinition(
        'CREATE TABLE `x` (\n  `id` int\n) ENGINE=InnoDB AUTO_INCREMENT=42'
      )
    ).toBe(normalizeMysqlTableDefinition('CREATE TABLE `x` (\n  `id` int\n) ENGINE=InnoDB'));
    expect(
      normalizeMysqlTableDefinition('CREATE TABLE `x` (\n  `id` bigint\n) ENGINE=InnoDB')
    ).not.toBe(normalizeMysqlTableDefinition('CREATE TABLE `x` (\n  `id` int\n) ENGINE=InnoDB'));
  });

  it('normalizes redundant outer parentheses that MySQL adds to altered checks', () => {
    const expected = `CREATE TABLE \`x\` (
      CONSTRAINT \`x_owner\` CHECK (((\`owner_type\` = _utf8mb4'PERSONAL') and (\`owner_user_id\` is not null)) or ((\`owner_type\` = _utf8mb4'ORGANIZATION') and (\`owner_user_id\` is null)))
    ) ENGINE=InnoDB`;
    const altered = `CREATE TABLE \`x\` (
      CONSTRAINT \`x_owner\` CHECK ((((\`owner_type\` = _utf8mb4'PERSONAL') and (\`owner_user_id\` is not null)) or ((\`owner_type\` = _utf8mb4'ORGANIZATION') and (\`owner_user_id\` is null))))
    ) ENGINE=InnoDB`;
    expect(normalizeMysqlTableDefinition(altered)).toBe(normalizeMysqlTableDefinition(expected));
  });
});

describe('Explicit MySQL references', () => {
  it('stops startup on dangling user keys, uploaded instances or target references', async () => {
    const broken = { query: vi.fn(async (_sql: string) => [[{ orphan: 1 }], []]) };
    await expect(validateMysqlConnectorReferences(broken)).rejects.toThrow(
      'SERVER_DATABASE_CONNECTOR_REFERENCE_INVALID'
    );
    const sql = broken.query.mock.calls[0]![0];
    for (const table of [
      'user_api_keys',
      'connector_uploads',
      'connector_node_overrides',
      'connector_workspace_overrides'
    ])
      expect(sql).toContain('FROM ' + table);
    await expect(
      validateMysqlConnectorReferences({ query: async () => [[], []] })
    ).resolves.toBeUndefined();
  });

  it('keeps installation and current schemas free of physical foreign keys', () => {
    for (const schema of [CORE_MYSQL_SCHEMA_V46, CORE_MYSQL_SCHEMA])
      for (const ddl of Object.values(schema)) expect(ddl).not.toContain('FOREIGN KEY');
  });
  it('rejects physical keys and dangling references at startup', async () => {
    const connection = { query: async () => [[{ orphan: 1 }], []] };
    await expect(assertMysqlNoForeignKeys(connection)).rejects.toThrow(
      'SERVER_DATABASE_FOREIGN_KEYS_UNSUPPORTED'
    );
    await expect(
      validateMysqlReferences(connection, [['user_sessions', 'user_id', 'users', 'id']])
    ).rejects.toThrow('SERVER_DATABASE_REFERENCE_INVALID');
  });
});
describe('MySQL reference transactions', () => {
  it('locks sorted unique parents before the write and commits on the same connection', async () => {
    const events: string[] = [];
    const execute = vi.fn(async (_sql: string, values: unknown[] = []) => {
      events.push('parents');
      return [values.map((id) => ({ id })), []];
    });
    const connection = {
      execute,
      beginTransaction: async () => {
        events.push('begin');
      },
      commit: async () => {
        events.push('commit');
      },
      rollback: vi.fn(),
      release: () => {
        events.push('release');
      }
    };
    const pool = { getConnection: async () => connection };
    await withMysqlTransaction(pool as never, async (held) => {
      await lockMysqlUsers(held, [9, null, 2, 9, undefined]);
      expect(held).toBe(connection);
      events.push('write');
    });
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('ORDER BY id FOR SHARE'), [2, 9]);
    expect(events).toEqual(['begin', 'parents', 'write', 'commit', 'release']);
    expect(connection.rollback).not.toHaveBeenCalled();
  });

  it('rejects a missing user before writing and rolls back then releases', async () => {
    const connection = {
      execute: vi.fn(async () => [[], []]),
      beginTransaction: vi.fn(),
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn()
    };
    const write = vi.fn();
    await expect(
      withMysqlTransaction({ getConnection: async () => connection } as never, async (held) => {
        await lockMysqlUsers(held, [7]);
        write();
      })
    ).rejects.toThrow('USER_NOT_FOUND');
    expect(write).not.toHaveBeenCalled();
    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.rollback).toHaveBeenCalledTimes(1);
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched workspace placement, disabled Skill sources and unrelated template versions', async () => {
    await expect(
      lockMysqlWorkspace(
        { execute: async () => [[{ workspace_id: 'w1', node_id: 'wrong' }], []] } as never,
        'w1',
        'n1'
      )
    ).rejects.toThrow('WORKSPACE_NOT_FOUND');
    await expect(
      lockMysqlSkillSource({ execute: async () => [[{ id: 's1', enabled: 0 }], []] } as never, 's1')
    ).rejects.toThrow('SKILL_SOURCE_DISABLED');
    const execute = vi.fn(async () => [[], []]);
    await expect(lockMysqlTemplateVersion({ execute } as never, 'v1', 't1')).rejects.toThrow(
      'CONVERSATION_TEMPLATE_VERSION_NOT_FOUND'
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('id=? AND template_id=? FOR SHARE'),
      ['v1', 't1']
    );
  });
});
