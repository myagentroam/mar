import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  CORE_MYSQL_BASELINE_VERSION,
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA,
  CORE_MYSQL_SCHEMA_V46,
  validateCoreMysqlDatabase
} from '../../packages/server-core/src/mysql-schema.js';
import { validateMysqlSchema } from '../../packages/server-core/src/mysql-schema-support.js';
import {
  ENTERPRISE_MYSQL_BASELINE_VERSION,
  ENTERPRISE_MYSQL_MIGRATIONS,
  ENTERPRISE_MYSQL_SCHEMA,
  ENTERPRISE_MYSQL_SCHEMA_V9,
  validateEnterpriseMysqlDatabase
} from '../../ee/server/src/mysql/enterprise-migrations.js';
import { MYSQL_MIGRATION_DEMO } from '../../packages/server-core/src/mysql-migration-demo.js';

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

describe.each([
  ['Core', validateCoreMysqlDatabase],
  ['Enterprise', validateEnterpriseMysqlDatabase]
] as const)('%s Session share startup references', (_edition, validate) => {
  it.each([
    { reference: 'valid', owner: 42, node: 'share-node', workspace: 'share-workspace' },
    { reference: 'missing owner', owner: 43, node: 'share-node', workspace: 'share-workspace' },
    { reference: 'missing Node', owner: 42, node: 'missing-node', workspace: 'share-workspace' },
    {
      reference: 'missing Workspace',
      owner: 42,
      node: 'share-node',
      workspace: 'missing-workspace'
    },
    {
      reference: 'Workspace on another Node',
      owner: 42,
      node: 'share-node',
      workspace: 'other-workspace'
    }
  ])('validates $reference share references against relational fixtures', async (share) => {
    const fixture = new DatabaseSync(':memory:');
    try {
      fixture.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY);
        CREATE TABLE nodes (id TEXT PRIMARY KEY);
        CREATE TABLE workspaces (workspace_id TEXT, node_id TEXT, PRIMARY KEY (node_id, workspace_id));
        CREATE TABLE session_shares (user_id INTEGER, node_id TEXT, workspace_id TEXT);
        INSERT INTO users VALUES (42);
        INSERT INTO nodes VALUES ('share-node'), ('other-node');
        INSERT INTO workspaces VALUES ('other-workspace', 'other-node');
      `);
      // Keep the Workspace present when its Node is missing to isolate the Node predicate.
      fixture
        .prepare('INSERT INTO workspaces VALUES (?, ?)')
        .run('share-workspace', share.reference === 'missing Node' ? 'missing-node' : 'share-node');
      fixture
        .prepare('INSERT INTO session_shares VALUES (?, ?, ?)')
        .run(share.owner, share.node, share.workspace);
      const query = vi.fn(async (sql: string) => {
        const table = /^SHOW CREATE TABLE `([^`]+)`/u.exec(sql)?.[1];
        if (table)
          return [
            [{ 'Create Table': { ...CORE_MYSQL_SCHEMA, ...ENTERPRISE_MYSQL_SCHEMA }[table] }],
            []
          ];
        // Execute the production share query, not a precomputed orphan result.
        // The MySQL integration suite separately covers the real startup boundary.
        return [sql.includes('FROM session_shares') ? fixture.prepare(sql).all() : [], []];
      });
      const validation = validate({ query, execute: vi.fn(), release: vi.fn() });
      if (share.reference === 'valid') {
        await expect(validation).resolves.toBeUndefined();
      } else {
        await expect(validation).rejects.toThrow('SERVER_DATABASE_REFERENCE_INVALID');
      }
    } finally {
      fixture.close();
    }
  });
});
describe('Server MySQL installation baselines', () => {
  it('keeps the shared Core v46 baseline and complete migration sequence', async () => {
    expect(CORE_MYSQL_BASELINE_VERSION).toBe(46);
    expect(CORE_MYSQL_MIGRATIONS.map(({ version }) => version)).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 46)
    );
    expect(CORE_MYSQL_MIGRATIONS[0].checksum).toBe(
      '9d893febaa604ecb14824770db07224d8083320c057fdf31fd85a115f577cdfc'
    );
    expect(CORE_MYSQL_MIGRATIONS[0].checksum).toBe(
      createHash('sha256').update(JSON.stringify(CORE_MYSQL_SCHEMA_V46)).digest('hex')
    );
    expect(CORE_MYSQL_MIGRATIONS.find((step) => step.version === 52)?.name).toBe(
      'connector_instances_overrides_v1'
    );
    expect(CORE_MYSQL_MIGRATIONS.find((step) => step.version === 53)?.name).toBe(
      'user_api_keys_and_connector_uploads'
    );
    expect(CORE_MYSQL_MIGRATIONS.find((step) => step.version === 54)?.name).toBe(
      'template_connector_associations'
    );
    expect(CORE_MYSQL_MIGRATIONS.find((step) => step.version === 55)?.name).toBe(
      'conversation_personal_instructions'
    );
    expect(CORE_MYSQL_MIGRATIONS.find((step) => step.version === 56)?.name).toBe(
      'conversation_directory'
    );
    expect(CORE_MYSQL_SCHEMA).toHaveProperty('user_api_keys');
    expect(CORE_MYSQL_SCHEMA).toHaveProperty('connector_uploads');
    expect(CORE_MYSQL_SCHEMA).toHaveProperty('session_shares');
    expect(CORE_MYSQL_SCHEMA.mar_agent_models).not.toContain('high_density_compaction');
    expect(CORE_MYSQL_SCHEMA).toHaveProperty('users');
    expect(CORE_MYSQL_SCHEMA).not.toHaveProperty('organizations');
    expect(CORE_MYSQL_SCHEMA).not.toHaveProperty('resource_grants');
  });

  it('keeps Enterprise v9 immutable and appends the connector grant migration', () => {
    expect(ENTERPRISE_MYSQL_BASELINE_VERSION).toBe(9);
    expect(ENTERPRISE_MYSQL_MIGRATIONS.map(({ version }) => version)).toEqual([9, 10]);
    expect(ENTERPRISE_MYSQL_MIGRATIONS[0].minimumCoreVersion).toBe(46);
    expect(ENTERPRISE_MYSQL_MIGRATIONS[0].checksum).toBe(
      '5bfaf6542c6d7fe32dbe330c29be579f9e939809ec66b1d40cd526d16a17ae41'
    );
    expect(ENTERPRISE_MYSQL_MIGRATIONS[0]?.checksum).toBe(
      createHash('sha256').update(JSON.stringify(ENTERPRISE_MYSQL_SCHEMA_V9)).digest('hex')
    );
    expect(ENTERPRISE_MYSQL_MIGRATIONS.at(-1)?.minimumCoreVersion).toBe(52);
    for (const sql of Object.values(ENTERPRISE_MYSQL_SCHEMA))
      expect(sql).not.toContain('FOREIGN KEY');
    expect(ENTERPRISE_MYSQL_SCHEMA).toHaveProperty('organizations');
    expect(ENTERPRISE_MYSQL_SCHEMA).toHaveProperty('resource_grants');
    expect(ENTERPRISE_MYSQL_SCHEMA.audit_conversation_payloads).toContain(
      '`user_message` mediumtext'
    );
    expect(ENTERPRISE_MYSQL_SCHEMA).not.toHaveProperty('users');
    expect(ENTERPRISE_MYSQL_SCHEMA).not.toHaveProperty('workspaces');
    expect(ENTERPRISE_MYSQL_SCHEMA).not.toHaveProperty('server_managed_nodes');
    expect(ENTERPRISE_MYSQL_SCHEMA.resource_grants).toContain("'CONNECTOR'");
    expect(ENTERPRISE_MYSQL_SCHEMA.resource_grants).not.toContain('grant_authority');
    expect(ENTERPRISE_MYSQL_SCHEMA.resource_grants).not.toContain("'ENTERPRISE'");
    for (const ddl of Object.values(ENTERPRISE_MYSQL_SCHEMA)) {
      for (const match of ddl.matchAll(/REFERENCES `([^`]+)`/gu))
        expect(
          Object.hasOwn(ENTERPRISE_MYSQL_SCHEMA, match[1]!) ||
            Object.hasOwn(CORE_MYSQL_SCHEMA, match[1]!)
        ).toBe(true);
    }
  });

  it('creates and validates all Enterprise v9 tables on repeat runs', async () => {
    const database = schemaConnection();
    const baseline = ENTERPRISE_MYSQL_MIGRATIONS[0]!;

    const execute = vi.fn(async () => [[], []]);
    const connection = { query: database.query, execute, release: vi.fn() };
    await baseline.up(connection);
    await baseline.up(connection);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO organizations'),
      expect.any(Array)
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE users'),
      expect.any(Array)
    );

    expect([...database.definitions.keys()].sort()).toEqual(
      Object.keys(ENTERPRISE_MYSQL_SCHEMA_V9).sort()
    );
    expect(database.query.mock.calls.filter(([sql]) => sql.startsWith('CREATE TABLE')).length).toBe(
      Object.keys(ENTERPRISE_MYSQL_SCHEMA_V9).length * 2
    );
  });

  it('keeps the Core Demo Migration out of both runtime catalogs', async () => {
    expect(MYSQL_MIGRATION_DEMO.version).toBeLessThan(CORE_MYSQL_BASELINE_VERSION);
    expect(CORE_MYSQL_MIGRATIONS).not.toContain(MYSQL_MIGRATION_DEMO);
    expect(ENTERPRISE_MYSQL_MIGRATIONS).not.toContain(MYSQL_MIGRATION_DEMO);
  });

  it('rejects incompatible existing Enterprise tables rather than masking them', async () => {
    const query = vi.fn(async () => [[{ 'Create Table': 'CREATE TABLE `wrong` (id int)' }], []]);
    await expect(
      validateMysqlSchema({ query }, { organizations: ENTERPRISE_MYSQL_SCHEMA.organizations! })
    ).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
  });
});
