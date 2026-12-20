import { describe, expect, it, vi } from 'vitest';
import {
  runServerMysqlMigrations,
  SERVER_MIGRATION_LEDGER_SQL
} from '../../src/mysql-migrations.js';
import { CORE_MYSQL_MIGRATIONS, validateCoreMysqlDatabase } from '../../src/mysql-schema.js';
import type {
  MysqlMigration,
  MysqlMigrationConnection,
  MysqlMigrationPlan
} from '../../src/mysql-migration-contracts.js';

type HistoryInput = {
  namespace: unknown;
  version: unknown;
  name: unknown;
  checksum: unknown;
  status: unknown;
};

type Mutation =
  | { type: 'ledger-create' }
  | {
      type: 'started';
      namespace: string;
      version: number;
      name: string;
      checksum: string;
    }
  | { type: 'completed'; namespace: string; version: number }
  | { type: 'failed'; namespace: string; version: number; errorSummary: string };

interface DatabaseFixtureOptions {
  readonly databaseName?: string | null;
  readonly tables: string[];
  readonly columns?: string[];
  readonly namespaces?: unknown[];
  readonly history?: readonly HistoryInput[];
  readonly lockAcquired?: number;
  readonly acquireLockError?: Error;
  readonly lockReleased?: number;
  readonly releaseLockError?: Error;
  readonly ledgerDefinition?: string;
  readonly failCompaction?: boolean;
  readonly failRollback?: boolean;
  readonly ledgerTrigger?: boolean;
}

interface DatabaseFixture {
  readonly connection: MysqlMigrationConnection;
  readonly pool: Parameters<typeof runServerMysqlMigrations>[0];
  readonly events: string[];
  readonly mutations: Mutation[];
  readonly released: ReturnType<typeof vi.fn>;
  readonly destroyed: ReturnType<typeof vi.fn>;
}

function checksum(value: string): string {
  const encoded = [...value].map((character) => character.codePointAt(0)!.toString(16)).join('');
  return encoded.repeat(Math.ceil(64 / encoded.length)).slice(0, 64);
}

function migration(
  version: number,
  name: string,
  options: {
    readonly checksum?: string;
    readonly minimumCoreVersion?: number;
    readonly up?: (connection: MysqlMigrationConnection) => Promise<void>;
  } = {}
): MysqlMigration {
  return {
    version,
    name,
    checksum: options.checksum ?? checksum(`${version}${name}`),
    ...(options.minimumCoreVersion === undefined
      ? {}
      : { minimumCoreVersion: options.minimumCoreVersion }),
    up: options.up ?? (async () => undefined)
  };
}

function createDatabase(options: DatabaseFixtureOptions): DatabaseFixture {
  const events: string[] = [];
  const mutations: Mutation[] = [];
  const history = [...(options.history ?? [])];
  const namespaces = options.namespaces ?? [
    ...new Set(history.map((row) => row.namespace).filter((value) => typeof value === 'string'))
  ];
  const released = vi.fn(() => {
    events.push('connection:release');
  });

  const query = vi.fn(async (sql: string): Promise<readonly unknown[]> => {
    if (sql.includes('AS database_name'))
      return [
        [{ database_name: options.databaseName === undefined ? 'fixture' : options.databaseName }],
        []
      ];
    if (sql === 'START TRANSACTION') {
      events.push('transaction:begin');
      return [[], []];
    }
    if (sql === 'COMMIT') {
      events.push('transaction:commit');
      return [[], []];
    }
    if (sql === 'ROLLBACK') {
      events.push('transaction:rollback');
      if (options.failRollback) throw new Error('ROLLBACK_FAILED');
      return [[], []];
    }
    if (sql.includes('information_schema.tables')) {
      events.push('metadata:tables');
      return [options.tables.map((table_name) => ({ table_name })), []];
    }
    if (sql.includes('information_schema.columns')) {
      events.push('metadata:columns');
      return [
        (options.columns ?? ['version', 'namespace']).map((column_name) => ({ column_name })),
        []
      ];
    }
    if (sql.includes('SELECT DISTINCT namespace')) {
      events.push('metadata:namespaces');
      return [namespaces.map((namespace) => ({ namespace })), []];
    }
    if (sql.includes('SELECT namespace,version,name,checksum,status,')) {
      events.push('history:read');
      return [
        history.map((row) => ({
          ...row,
          completed_at: row.status === 'COMPLETED' ? 2 : null,
          error_summary: row.status === 'FAILED' ? 'SERVER_DATABASE_MIGRATION_STEP_FAILED' : null
        })),
        []
      ];
    }
    if (sql.includes('information_schema.TRIGGERS')) return [options.ledgerTrigger ? [{}] : [], []];
    if (sql.startsWith('SHOW CREATE TABLE'))
      return [[{ 'Create Table': options.ledgerDefinition ?? SERVER_MIGRATION_LEDGER_SQL }], []];
    if (sql.startsWith('CREATE TABLE')) {
      events.push('ledger:create');
      mutations.push({ type: 'ledger-create' });
      return [[], []];
    }
    throw new Error('UNEXPECTED_QUERY');
  });

  const execute = vi.fn(
    async (sql: string, values?: (string | number | null)[]): Promise<readonly unknown[]> => {
      if (sql.includes('GET_LOCK')) {
        events.push('lock:acquire');
        if (options.acquireLockError) throw options.acquireLockError;
        return [[{ acquired: options.lockAcquired ?? 1 }], []];
      }
      if (sql.includes('RELEASE_LOCK')) {
        events.push('lock:release');
        if (options.releaseLockError) throw options.releaseLockError;
        return [[{ released: options.lockReleased ?? 1 }], []];
      }
      if (sql.startsWith('DELETE FROM schema_migrations WHERE')) {
        events.push('ledger:compact:' + values?.join(':'));
        return [[], []];
      }
      if (sql.startsWith('UPDATE schema_migrations SET name=')) {
        if (options.failCompaction) throw new Error('COMPACTION_FAILED');
        return [[], []];
      }
      if (sql.includes('INSERT INTO schema_migrations')) {
        const [namespace, version, name, migrationChecksum] = values ?? [];
        events.push(`ledger:started:${namespace}:${version}`);
        mutations.push({
          type: 'started',
          namespace: String(namespace),
          version: Number(version),
          name: String(name),
          checksum: String(migrationChecksum)
        });
        return [[], []];
      }
      if (sql.includes("status='COMPLETED'")) {
        const [, namespace, version] = values ?? [];
        events.push(`ledger:completed:${namespace}:${version}`);
        mutations.push({
          type: 'completed',
          namespace: String(namespace),
          version: Number(version)
        });
        return [[], []];
      }
      if (sql.includes("status='FAILED'")) {
        const [errorSummary, namespace, version] = values ?? [];
        events.push(`ledger:failed:${namespace}:${version}`);
        mutations.push({
          type: 'failed',
          namespace: String(namespace),
          version: Number(version),
          errorSummary: String(errorSummary)
        });
        return [[], []];
      }
      throw new Error('UNEXPECTED_EXECUTE');
    }
  );

  const destroyed = vi.fn();
  const connection = { query, execute, release: released, destroy: destroyed };
  return {
    connection,
    pool: { getConnection: vi.fn(async () => connection) },
    events,
    mutations,
    destroyed,
    released
  };
}

function createPlan(
  database: Pick<DatabaseFixture, 'events'>,
  options: {
    readonly edition?: 'personal' | 'enterprise';
    readonly core?: readonly MysqlMigration[];
    readonly enterprise?: readonly MysqlMigration[];
    readonly validate?: (connection: MysqlMigrationConnection) => Promise<void>;
  } = {}
): MysqlMigrationPlan {
  return {
    edition: options.edition ?? 'enterprise',
    core: options.core ?? [migration(1, 'core_init')],
    ...(options.enterprise === undefined ? {} : { enterprise: options.enterprise }),
    validate: async (connection) => {
      database.events.push('plan:validate');
      await options.validate?.(connection);
    }
  };
}

function historyRow(
  namespace: 'core' | 'enterprise',
  item: MysqlMigration,
  status: 'STARTED' | 'COMPLETED' | 'FAILED'
): HistoryInput {
  return {
    namespace,
    version: item.version,
    name: item.name,
    checksum: item.checksum,
    status
  };
}

describe('server MySQL migration contract', () => {
  it('uses one bounded lock per selected database, including long names with a common prefix', async () => {
    async function migrate(name: string) {
      const db = createDatabase({ tables: [], databaseName: name });
      await runServerMysqlMigrations(db.pool, createPlan(db, { edition: 'personal' }));
      const calls = vi.mocked(db.connection.execute).mock.calls;
      const key = calls.find(([sql]) => sql.includes('GET_LOCK'))?.[1]?.[0];
      expect(key).toMatch(/^[a-f0-9]{64}$/u);
      expect(calls.find(([sql]) => sql.includes('RELEASE_LOCK'))?.[1]).toEqual([key]);
      return key;
    }
    const prefix = 'x'.repeat(63);
    const first = await migrate(prefix + 'a');
    expect(await migrate(prefix + 'a')).toBe(first);
    expect(await migrate(prefix + 'b')).not.toBe(first);
  });

  it.each([{ databaseName: null }, { lockAcquired: 0 }])(
    'rejects an unavailable migration lock before identity checks: %o',
    async (options) => {
      const db = createDatabase({ tables: [], ...options });
      await expect(
        runServerMysqlMigrations(db.pool, createPlan(db, { edition: 'personal' }))
      ).rejects.toThrow('DATABASE_MIGRATION_LOCK_UNAVAILABLE');
      expect(db.mutations).toEqual([]);
      expect(db.events).not.toContain('lock:release');
      expect(db.released).toHaveBeenCalledOnce();
    }
  );

  it('accepts the shipped Core catalog at startup', async () => {
    const stopBeforeSql = new Error('stop before SQL');
    const getConnection = vi.fn().mockRejectedValue(stopBeforeSql);

    await expect(
      runServerMysqlMigrations(
        { getConnection },
        { edition: 'personal', core: CORE_MYSQL_MIGRATIONS, validate: validateCoreMysqlDatabase }
      )
    ).rejects.toBe(stopBeforeSql);
    expect(getConnection).toHaveBeenCalledOnce();
  });

  it('validates an invalid catalog before opening a connection', async () => {
    const database = createDatabase({ tables: [] });
    const plan = createPlan(database, { edition: 'personal', core: [] });

    await expect(runServerMysqlMigrations(database.pool, plan)).rejects.toThrow(
      'SERVER_DATABASE_MIGRATION_CATALOG_INVALID'
    );

    expect(database.pool.getConnection).not.toHaveBeenCalled();
    expect(database.events).toEqual([]);
  });

  it('runs all core migrations before enterprise migrations and honors declared Core dependencies', async () => {
    const database = createDatabase({ tables: [] });
    const coreOne = migration(1, 'core_initial', {
      up: async () => {
        database.events.push('up:core:1');
      }
    });
    const coreTwo = migration(2, 'core_second', {
      up: async () => {
        database.events.push('up:core:2');
      }
    });
    const enterpriseOne = migration(1, 'enterprise_initial', {
      minimumCoreVersion: 2,
      up: async () => {
        database.events.push('up:enterprise:1');
      }
    });

    await runServerMysqlMigrations(
      database.pool,
      createPlan(database, {
        core: [coreOne, coreTwo],
        enterprise: [enterpriseOne]
      })
    );

    expect(database.events.filter((event) => event.startsWith('up:'))).toEqual([
      'up:core:1',
      'up:core:2',
      'up:enterprise:1'
    ]);
    expect(database.events.indexOf('ledger:completed:core:2')).toBeLessThan(
      database.events.indexOf('up:enterprise:1')
    );
    expect(database.events).toContain('plan:validate');
  });

  it('runs explicit Core v9 and Enterprise v4 baselines before Core v10 and Enterprise v5', async () => {
    const database = createDatabase({ tables: [] });
    const coreV9 = migration(9, 'core_schema_v9');
    const coreV10 = migration(10, 'core_demo_future');
    const enterpriseV4 = migration(4, 'enterprise_schema_v4', {
      minimumCoreVersion: 9
    });
    const enterpriseV5 = migration(5, 'enterprise_demo_future', {
      minimumCoreVersion: 10
    });

    await runServerMysqlMigrations(
      database.pool,
      createPlan(database, {
        core: [coreV9, coreV10],
        enterprise: [enterpriseV4, enterpriseV5]
      })
    );

    expect(database.mutations.filter(({ type }) => type === 'started')).toEqual([
      {
        type: 'started',
        namespace: 'core',
        version: 9,
        name: coreV9.name,
        checksum: coreV9.checksum
      },
      {
        type: 'started',
        namespace: 'core',
        version: 10,
        name: coreV10.name,
        checksum: coreV10.checksum
      },
      {
        type: 'started',
        namespace: 'enterprise',
        version: 4,
        name: enterpriseV4.name,
        checksum: enterpriseV4.checksum
      },
      {
        type: 'started',
        namespace: 'enterprise',
        version: 5,
        name: enterpriseV5.name,
        checksum: enterpriseV5.checksum
      }
    ]);
  });

  it.each(['success', 'checksum', 'incomplete', 'trigger', 'retry', 'rollback'] as const)(
    'compacts only complete released prefixes: %s',
    async (scenario) => {
      const released = [migration(3, 'old_core'), migration(4, 'old_step')];
      const core = { ...migration(4, 'core_baseline'), releasedHistory: released };
      const next = migration(5, 'next_step', {
        up: async () => {
          database.events.push('up:core:5');
        }
      });
      const history = released.map((step) => historyRow('core', step, 'COMPLETED'));
      if (scenario === 'checksum') history[0] = { ...history[0]!, checksum: 'f'.repeat(64) };
      if (scenario === 'incomplete') history.pop();
      if (scenario === 'retry') history.push(historyRow('core', next, 'FAILED'));
      const database = createDatabase({
        tables: ['schema_migrations'],
        history,
        ledgerTrigger: scenario === 'trigger',
        failCompaction: scenario === 'rollback'
      });
      const plan = createPlan(database, { edition: 'personal', core: [core, next] });
      const validateBaseline = vi.fn(async () => {
        database.events.push('baseline:validate');
      });
      const run = runServerMysqlMigrations(database.pool, { ...plan, validateBaseline });
      if (scenario === 'incomplete' || scenario === 'checksum' || scenario === 'trigger') {
        await expect(run).rejects.toThrow(
          scenario === 'trigger' ? 'SERVER_DATABASE_SCHEMA_MISMATCH' : 'SERVER_DATABASE_MIGRATION_'
        );
        expect(database.mutations).toEqual([]);
        expect(database.events).not.toContain('transaction:begin');
        return;
      }
      if (scenario === 'rollback') {
        await expect(run).rejects.toThrow('COMPACTION_FAILED');
        expect(database.events).toContain('transaction:rollback');
        expect(database.events).not.toContain('transaction:commit');
        return;
      }
      await run;
      expect(database.mutations.filter((m) => m.type === 'started').map((m) => m.version)).toEqual([
        5
      ]);
      expect(database.events).toContain('up:core:5');
      expect(validateBaseline).toHaveBeenCalledTimes(scenario === 'retry' ? 0 : 1);
      expect(database.events.indexOf('plan:validate')).toBeLessThan(
        database.events.indexOf('transaction:begin')
      );
      expect(database.events).toContain('ledger:compact:core:4');
      expect(database.events).toContain('transaction:commit');
    }
  );
  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['beyond Core catalog', 2]
  ] as const)(
    'rejects an enterprise migration with a %s minimum Core dependency',
    async (_, dependency) => {
      const database = createDatabase({ tables: [] });
      const enterprise = migration(1, 'enterprise_initial', {
        ...(dependency === undefined ? {} : { minimumCoreVersion: dependency })
      });

      await expect(
        runServerMysqlMigrations(
          database.pool,
          createPlan(database, {
            core: [migration(1, 'core_initial')],
            enterprise: [enterprise]
          })
        )
      ).rejects.toThrow('SERVER_DATABASE_MIGRATION_CATALOG_INVALID');

      expect(database.pool.getConnection).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'Core v8',
      [historyRow('core', migration(8, 'core_schema_v8'), 'COMPLETED')],
      [migration(9, 'core_schema_v9')],
      'SERVER_DATABASE_MIGRATION_BASELINE_UNSUPPORTED'
    ],
    [
      'Enterprise v3',
      [
        historyRow('core', migration(9, 'core_schema_v9'), 'COMPLETED'),
        historyRow(
          'enterprise',
          migration(3, 'enterprise_schema_v3', { minimumCoreVersion: 9 }),
          'COMPLETED'
        )
      ],
      [migration(9, 'core_schema_v9')],
      'SERVER_DATABASE_MIGRATION_BASELINE_UNSUPPORTED'
    ],
    [
      'Core history that skips v9',
      [historyRow('core', migration(10, 'core_future'), 'COMPLETED')],
      [migration(9, 'core_schema_v9'), migration(10, 'core_future')],
      'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
    ]
  ] as const)(
    'rejects %s history without making ledger or migration writes',
    async (_, history, core, errorCode) => {
      const database = createDatabase({ tables: ['schema_migrations'], history });
      const plan = createPlan(database, {
        core,
        enterprise: [migration(4, 'enterprise_schema_v4', { minimumCoreVersion: 9 })]
      });

      await expect(runServerMysqlMigrations(database.pool, plan)).rejects.toThrow(errorCode);

      expect(database.mutations).toEqual([]);
      expect(database.released).toHaveBeenCalledOnce();
    }
  );

  it('rejects legacy single-ledger databases before making writes', async () => {
    const database = createDatabase({
      tables: ['schema_migrations', 'users'],
      columns: ['version']
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, {
          core: [migration(9, 'core_schema_v9')],
          enterprise: [migration(4, 'enterprise_schema_v4', { minimumCoreVersion: 9 })]
        })
      )
    ).rejects.toThrow('SERVER_DATABASE_LEDGER_UNSUPPORTED');

    expect(database.mutations).toEqual([]);
    expect(database.events).not.toContain('history:read');
    expect(database.events).not.toContain('ledger:create');
    expect(database.released).toHaveBeenCalledOnce();
  });

  it('validates Enterprise history dependencies against the completed Core version, not its count', async () => {
    const coreV9 = migration(9, 'core_schema_v9');
    const enterpriseV4 = migration(4, 'enterprise_schema_v4', {
      minimumCoreVersion: 9
    });
    const database = createDatabase({
      tables: ['schema_migrations'],
      history: [
        historyRow('core', coreV9, 'COMPLETED'),
        historyRow('enterprise', enterpriseV4, 'COMPLETED')
      ]
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { core: [coreV9], enterprise: [enterpriseV4] })
      )
    ).resolves.toBeUndefined();

    expect(database.mutations).toEqual([]);
    expect(database.events).toContain('plan:validate');
  });

  it.each([
    ['future Enterprise version', 'SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED', 'future'],
    ['changed Enterprise checksum', 'SERVER_DATABASE_MIGRATION_CHECKSUM_MISMATCH', 'checksum']
  ] as const)(
    'validates all history before any write when it finds a %s',
    async (_, errorCode, variant) => {
      const coreOne = migration(1, 'core_initial');
      const coreTwo = migration(2, 'core_second', {
        up: async () => {
          database.events.push('up:core:2');
        }
      });
      const enterpriseOne = migration(1, 'enterprise_initial', { minimumCoreVersion: 1 });
      const history =
        variant === 'future'
          ? [
              historyRow('core', coreOne, 'COMPLETED'),
              historyRow('enterprise', enterpriseOne, 'COMPLETED'),
              {
                namespace: 'enterprise',
                version: 2,
                name: 'enterprise_future',
                checksum: checksum('future'),
                status: 'COMPLETED'
              }
            ]
          : [
              historyRow('core', coreOne, 'COMPLETED'),
              {
                ...historyRow('enterprise', enterpriseOne, 'COMPLETED'),
                checksum: checksum('changed')
              }
            ];
      const database = createDatabase({ tables: ['schema_migrations'], history });
      const plan = createPlan(database, {
        core: [coreOne, coreTwo],
        enterprise: [enterpriseOne]
      });

      await expect(runServerMysqlMigrations(database.pool, plan)).rejects.toThrow(errorCode);

      expect(database.events).toContain('history:read');
      expect(database.events).not.toContain('up:core:2');
      expect(database.mutations).toEqual([]);
      expect(database.events).toContain('lock:release');
      expect(database.released).toHaveBeenCalledOnce();
    }
  );

  it('skips completed history and only validates the resulting database', async () => {
    const core = migration(1, 'core_initial', {
      up: async () => {
        throw new Error('COMPLETED_CORE_RAN');
      }
    });
    const enterprise = migration(1, 'enterprise_initial', {
      minimumCoreVersion: 1,
      up: async () => {
        throw new Error('COMPLETED_ENTERPRISE_RAN');
      }
    });
    const database = createDatabase({
      tables: ['schema_migrations'],
      history: [
        historyRow('core', core, 'COMPLETED'),
        historyRow('enterprise', enterprise, 'COMPLETED')
      ]
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { core: [core], enterprise: [enterprise] })
      )
    ).resolves.toBeUndefined();

    expect(database.mutations).toEqual([]);
    expect(database.events).toContain('plan:validate');
  });

  it.each(['STARTED', 'FAILED'] as const)(
    'retries a %s final migration only when its original catalog checksum still matches',
    async (status) => {
      const core = migration(1, 'core_initial', {
        up: async () => undefined
      });
      const database = createDatabase({
        tables: ['schema_migrations'],
        history: [historyRow('core', core, status)]
      });
      await runServerMysqlMigrations(
        database.pool,
        createPlan(database, {
          edition: 'personal',
          core: [
            {
              ...core,
              up: async () => {
                database.events.push('up:core:1');
              }
            }
          ],
          enterprise: []
        })
      );

      expect(database.events).toContain('up:core:1');
      expect(database.mutations).toContainEqual({
        type: 'started',
        namespace: 'core',
        version: 1,
        name: core.name,
        checksum: core.checksum
      });
      expect(database.mutations).toContainEqual({
        type: 'completed',
        namespace: 'core',
        version: 1
      });
    }
  );

  it.each([
    [
      'a historical hole',
      [
        {
          namespace: 'core',
          version: 2,
          name: 'core_second',
          checksum: checksum('hole'),
          status: 'COMPLETED'
        }
      ],
      'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
    ],
    [
      'an unknown namespace',
      [
        {
          namespace: 'unknown',
          version: 1,
          name: 'unknown_initial',
          checksum: checksum('unknown'),
          status: 'COMPLETED'
        }
      ],
      'SERVER_DATABASE_IDENTITY_INVALID'
    ],
    [
      'an invalid history status',
      [
        {
          namespace: 'core',
          version: 1,
          name: 'core_initial',
          checksum: checksum('status'),
          status: 'UNKNOWN'
        }
      ],
      'SERVER_DATABASE_MIGRATION_HISTORY_INVALID'
    ]
  ] as const)(
    'rejects %s without making ledger or migration writes',
    async (_, history, errorCode) => {
      const database = createDatabase({ tables: ['schema_migrations'], history });
      const core = migration(1, 'core_initial', { checksum: checksum('status') });
      const coreTwo = migration(2, 'core_second', { checksum: checksum('hole') });

      await expect(
        runServerMysqlMigrations(
          database.pool,
          createPlan(database, { edition: 'personal', core: [core, coreTwo], enterprise: [] })
        )
      ).rejects.toThrow(errorCode);

      expect(database.mutations).toEqual([]);
      expect(database.released).toHaveBeenCalledOnce();
    }
  );

  it('rejects an Enterprise ledger under a personal plan before ledger or migration writes', async () => {
    const core = migration(1, 'core_initial');
    const enterprise = migration(1, 'enterprise_initial', { minimumCoreVersion: 1 });
    const database = createDatabase({
      tables: ['schema_migrations'],
      history: [
        historyRow('core', core, 'COMPLETED'),
        historyRow('enterprise', enterprise, 'COMPLETED')
      ]
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { edition: 'personal', core: [core], enterprise: [] })
      )
    ).rejects.toThrow('SERVER_DATABASE_EDITION_MISMATCH');

    expect(database.mutations).toEqual([]);
    expect(database.released).toHaveBeenCalledOnce();
  });

  it('recovers a database that contains only an empty namespaced ledger', async () => {
    const database = createDatabase({
      tables: ['schema_migrations'],
      namespaces: []
    });
    const core = migration(1, 'core_initial', {
      up: async () => {
        database.events.push('up:core:1');
      }
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { edition: 'personal', core: [core], enterprise: [] })
      )
    ).resolves.toBeUndefined();

    expect(database.events).toContain('up:core:1');
    expect(database.events).toContain('plan:validate');
  });

  it('rejects an empty ledger with an incompatible physical structure before writes', async () => {
    const database = createDatabase({
      tables: ['schema_migrations'],
      namespaces: [],
      ledgerDefinition: SERVER_MIGRATION_LEDGER_SQL.replace('PRIMARY KEY', 'KEY')
    });
    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, {
          edition: 'personal',
          enterprise: []
        })
      )
    ).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
    expect(database.mutations).toEqual([]);
    expect(database.released).toHaveBeenCalledOnce();
  });

  it('records only the stable step failure summary and releases the lock and connection', async () => {
    const secret = 'mysql://admin:secret-value@example.invalid/server';
    const database = createDatabase({ tables: [] });
    const core = migration(1, 'core_initial', {
      up: async () => {
        throw new Error(`migration failed with ${secret}`);
      }
    });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { edition: 'personal', core: [core], enterprise: [] })
      )
    ).rejects.toThrow(secret);

    expect(database.mutations).toContainEqual({
      type: 'failed',
      namespace: 'core',
      version: 1,
      errorSummary: 'SERVER_DATABASE_MIGRATION_STEP_FAILED'
    });
    expect(JSON.stringify(database.mutations)).not.toContain(secret);
    expect(database.events).toContain('lock:release');
    expect(database.released).toHaveBeenCalledOnce();
  });

  it('propagates validation failures without swallowing them and still releases resources', async () => {
    const database = createDatabase({ tables: [] });
    const validationError = new Error('DATABASE_INTEGRITY_CHECK_FAILED');

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, {
          edition: 'personal',
          enterprise: [],
          validate: async () => {
            throw validationError;
          }
        })
      )
    ).rejects.toBe(validationError);

    expect(database.events).toContain('plan:validate');
    expect(database.events).toContain('lock:release');
    expect(database.released).toHaveBeenCalledOnce();
  });

  it('discards a session with an unresolved compaction transaction and preserves both errors', async () => {
    const released = [migration(3, 'old_core'), migration(4, 'old_step')];
    const db = createDatabase({
      tables: ['schema_migrations'],
      history: released.map((step) => historyRow('core', step, 'COMPLETED')),
      failCompaction: true,
      failRollback: true
    });
    const plan = createPlan(db, {
      edition: 'personal',
      core: [{ ...migration(4, 'core_baseline'), releasedHistory: released }]
    });
    await expect(runServerMysqlMigrations(db.pool, plan)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'COMPACTION_FAILED' }),
      errors: [
        expect.objectContaining({ message: 'COMPACTION_FAILED' }),
        expect.objectContaining({ message: 'ROLLBACK_FAILED' })
      ]
    });
    expect(db.destroyed).toHaveBeenCalledOnce();
    expect(db.released).not.toHaveBeenCalled();
  });

  it('discards the session rather than returning a possibly locked connection to the pool', async () => {
    const releaseLockError = new Error('LOCK_RELEASE_FAILED');
    const database = createDatabase({ tables: [], releaseLockError });

    await expect(
      runServerMysqlMigrations(
        database.pool,
        createPlan(database, { edition: 'personal', enterprise: [] })
      )
    ).rejects.toBe(releaseLockError);

    expect(database.events).toContain('lock:release');
    expect(database.destroyed).toHaveBeenCalledOnce();
    expect(database.released).not.toHaveBeenCalled();
  });

  it('discards an uncertain acquisition without starting a migration', async () => {
    const acquireLockError = new Error('LOCK_RESPONSE_LOST');
    const db = createDatabase({ tables: [], acquireLockError });
    await expect(
      runServerMysqlMigrations(db.pool, createPlan(db, { edition: 'personal' }))
    ).rejects.toBe(acquireLockError);
    expect(db.mutations).toEqual([]);
    expect(db.destroyed).toHaveBeenCalledOnce();
    expect(db.released).not.toHaveBeenCalled();
  });

  it('preserves the validation error if the session cannot confirm the unlock', async () => {
    const db = createDatabase({ tables: [], lockReleased: 0 });
    const failure = new Error('VALIDATION_FAILED');
    const plan = createPlan(db, {
      edition: 'personal',
      validate: async () => {
        throw failure;
      }
    });
    await expect(runServerMysqlMigrations(db.pool, plan)).rejects.toMatchObject({
      cause: failure,
      errors: [failure, expect.objectContaining({ message: 'DATABASE_MIGRATION_UNLOCK_FAILED' })]
    });
    expect(db.destroyed).toHaveBeenCalledOnce();
    expect(db.released).not.toHaveBeenCalled();
  });
});
