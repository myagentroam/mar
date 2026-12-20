import { createHash } from 'node:crypto';
import { validateMysqlSchema } from './mysql-schema-support.js';
import { assertDatabaseIdentity } from './database-identity.js';
import type { MysqlMigrationConnection, MysqlMigrationPlan } from './mysql-migration-contracts.js';

interface HistoryRow {
  namespace: 'core' | 'enterprise';
  version: number;
  checksum: string;
  name: string;
  status: 'STARTED' | 'COMPLETED' | 'FAILED';
}

export const SERVER_MIGRATION_LEDGER_SQL = `CREATE TABLE \`schema_migrations\` (
  \`namespace\` varchar(32) NOT NULL,
  \`version\` int NOT NULL,
  \`name\` varchar(128) NOT NULL,
  \`checksum\` char(64) NOT NULL,
  \`status\` enum('STARTED','COMPLETED','FAILED') NOT NULL,
  \`started_at\` bigint NOT NULL,
  \`completed_at\` bigint DEFAULT NULL,
  \`error_summary\` varchar(512) DEFAULT NULL,
  PRIMARY KEY (\`namespace\`,\`version\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

export async function runServerMysqlMigrations(
  pool: { getConnection(): Promise<MysqlMigrationConnection & { destroy(): void }> },
  plan: MysqlMigrationPlan
): Promise<void> {
  validateCatalog(plan);
  const connection = await pool.getConnection();
  const errors: unknown[] = [];
  let lockName: string | undefined;
  let reusable = true;
  let compacting = false;
  try {
    // GET_LOCK is instance-wide. Key the whole migration plan by the selected schema, not
    // the URL, account or edition. Hashing keeps even long multibyte names within 64 characters.
    const [identityRows] = await connection.query(
      'SELECT IF(@@lower_case_table_names = 0, DATABASE(), LOWER(DATABASE())) AS database_name'
    );
    const database = (identityRows as { database_name: unknown }[])[0]?.database_name;
    if (typeof database !== 'string' || !database)
      throw new Error('DATABASE_MIGRATION_LOCK_UNAVAILABLE');
    const key = createHash('sha256')
      .update('myagentroam:server:migrations:')
      .update(database)
      .digest('hex');
    // If the acquisition response is lost, the session may already own the lock.
    reusable = false;
    const [lockRows] = await connection.execute('SELECT GET_LOCK(?, 30) AS acquired', [key]);
    const acquired = (lockRows as { acquired: number }[])[0]?.acquired;
    reusable = acquired === 0;
    if (acquired !== 1) throw new Error('DATABASE_MIGRATION_LOCK_UNAVAILABLE');
    lockName = key;
    const identity = await assertDatabaseIdentity(connection, {
      edition: plan.edition,
      ledger: 'namespaced',
      enterpriseTables: plan.enterprise?.[0]?.installationTables,
      recoverEmptyLedger: true
    });
    let history: HistoryRow[] = [];
    const replacements: HistoryRow[] = [];
    if (identity !== 'empty') {
      await validateMysqlSchema(connection, { schema_migrations: SERVER_MIGRATION_LEDGER_SQL });
      const [rows] = await connection.query(
        `SELECT namespace,version,name,checksum,status,completed_at,error_summary
         FROM schema_migrations ORDER BY namespace,version`
      );
      history = validateHistory(normalizeReleasedHistory(rows, plan, replacements), plan);
      if (replacements.length) {
        // SHOW CREATE TABLE omits triggers that can turn ledger compaction into business writes.
        const [triggers] = await connection.query(
          `SELECT 1 FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA=DATABASE()
           AND EVENT_OBJECT_TABLE='schema_migrations' AND EVENT_MANIPULATION IN ('DELETE','UPDATE') LIMIT 1`
        );
        if (!Array.isArray(triggers) || triggers.length)
          throw new Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      }
      // A failed DDL may have partially committed. Only its original migration can
      // resume it. In every case, defer the ledger rewrite until final validation.
      if (replacements.length && history.every((row) => row.status === 'COMPLETED')) {
        await plan.validateBaseline?.(
          connection,
          history.findLast((row) => row.namespace === 'core')!.version,
          history.findLast((row) => row.namespace === 'enterprise')?.version
        );
      }
    }
    if (identity === 'empty') await connection.query(SERVER_MIGRATION_LEDGER_SQL);
    for (const namespace of ['core', 'enterprise'] as const) {
      for (const migration of plan[namespace] ?? []) {
        if (
          history.some(
            (row) =>
              row.namespace === namespace &&
              row.version === migration.version &&
              row.status === 'COMPLETED'
          )
        )
          continue;
        await connection.execute(
          `INSERT INTO schema_migrations
           (namespace,version,name,checksum,status,started_at,completed_at,error_summary)
           VALUES (?,?,?,?,'STARTED',?,NULL,NULL)
           ON DUPLICATE KEY UPDATE status='STARTED',started_at=VALUES(started_at),completed_at=NULL,error_summary=NULL`,
          [namespace, migration.version, migration.name, migration.checksum, Date.now()]
        );
        try {
          await migration.up(connection, plan.edition);
          await connection.execute(
            "UPDATE schema_migrations SET status='COMPLETED',completed_at=?,error_summary=NULL WHERE namespace=? AND version=?",
            [Date.now(), namespace, migration.version]
          );
        } catch (error) {
          await connection.execute(
            "UPDATE schema_migrations SET status='FAILED',error_summary=? WHERE namespace=? AND version=? AND status='STARTED'",
            ['SERVER_DATABASE_MIGRATION_STEP_FAILED', namespace, migration.version]
          );
          throw error;
        }
      }
    }
    await plan.validate(connection);
    if (replacements.length) {
      compacting = true;
      await connection.query('START TRANSACTION');
      await compactReleasedHistory(connection, replacements);
      await connection.query('COMMIT');
      compacting = false;
    }
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      // Never unlock or pool a session whose compaction transaction is unresolved.
      if (compacting) await connection.query('ROLLBACK');
      if (lockName) {
        const [rows] = await connection.execute('SELECT RELEASE_LOCK(?) AS released', [lockName]);
        reusable = (rows as { released: number }[])[0]?.released === 1;
        if (!reusable) errors.push(new Error('DATABASE_MIGRATION_UNLOCK_FAILED'));
      }
    } catch (error) {
      errors.push(error);
    } finally {
      if (reusable) connection.release();
      else connection.destroy();
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, 'DATABASE_MIGRATION_FAILED', { cause: errors[0] });
}

// Map only exact released prefixes to their equivalent installation rows. The
// regular history validator still checks every suffix and cross-namespace dependency.
function normalizeReleasedHistory(
  rows: unknown,
  plan: MysqlMigrationPlan,
  replacements: HistoryRow[]
): unknown {
  if (!Array.isArray(rows)) return rows;
  // Check the original records before replacing a released prefix with one synthetic row.
  for (const row of rows) {
    if (
      !row ||
      (row.status === 'COMPLETED') !== (row.completed_at !== null) ||
      (row.status === 'FAILED') !== (row.error_summary !== null)
    )
      throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
  }
  for (const namespace of ['core', 'enterprise'] as const) {
    const baseline = plan[namespace]?.[0];
    const prefix = baseline?.releasedHistory;
    if (!baseline || !prefix || !prefix.length) continue;
    const index = rows.findIndex((row) => row?.namespace === namespace);
    if (index < 0 || rows[index].version !== prefix[0]!.version) continue;
    for (const [offset, expected] of prefix.entries()) {
      const row = rows[index + offset];
      if (
        row?.namespace !== namespace ||
        row.version !== expected.version ||
        row.status !== 'COMPLETED'
      )
        throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
      if (row.name !== expected.name || row.checksum !== expected.checksum)
        throw new Error('SERVER_DATABASE_MIGRATION_CHECKSUM_MISMATCH');
    }
    const row: HistoryRow = {
      namespace,
      version: baseline.version,
      name: baseline.name,
      checksum: baseline.checksum,
      status: 'COMPLETED'
    };
    replacements.push(row);
    rows.splice(index, prefix.length, row);
  }
  return rows;
}

async function compactReleasedHistory(
  connection: MysqlMigrationConnection,
  replacements: HistoryRow[]
): Promise<void> {
  for (const row of replacements) {
    await connection.execute('DELETE FROM schema_migrations WHERE namespace=? AND version<?', [
      row.namespace,
      row.version
    ]);
    await connection.execute(
      'UPDATE schema_migrations SET name=?,checksum=? WHERE namespace=? AND version=?',
      [row.name, row.checksum, row.namespace, row.version]
    );
  }
}

function validateCatalog(plan: MysqlMigrationPlan): void {
  if (
    plan.core.length === 0 ||
    (plan.edition === 'personal' && (plan.enterprise?.length ?? 0) !== 0) ||
    (plan.edition === 'enterprise' && (plan.enterprise?.length ?? 0) === 0)
  )
    throw new Error('SERVER_DATABASE_MIGRATION_CATALOG_INVALID');
  const latestCoreVersion = plan.core.at(-1)!.version;
  for (const namespace of ['core', 'enterprise'] as const) {
    const catalog = plan[namespace] ?? [];
    const baselineVersion = catalog[0]?.version;
    if (catalog.length > 0 && !Number.isSafeInteger(baselineVersion))
      throw new Error('SERVER_DATABASE_MIGRATION_CATALOG_INVALID');
    for (const [index, migration] of catalog.entries()) {
      if (
        migration.version !== baselineVersion! + index ||
        !/^[a-z][a-z0-9_]{0,127}$/u.test(migration.name) ||
        !/^[a-f0-9]{64}$/u.test(migration.checksum) ||
        (namespace === 'core' && migration.minimumCoreVersion !== undefined) ||
        (namespace === 'enterprise' &&
          (!Number.isSafeInteger(migration.minimumCoreVersion) ||
            migration.minimumCoreVersion! < 1 ||
            migration.minimumCoreVersion! > latestCoreVersion))
      )
        throw new Error('SERVER_DATABASE_MIGRATION_CATALOG_INVALID');
    }
  }
}

function validateHistory(rows: unknown, plan: MysqlMigrationPlan): HistoryRow[] {
  if (!Array.isArray(rows)) throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
  const history: HistoryRow[] = [];
  const counts = { core: 0, enterprise: 0 };
  const incomplete = { core: false, enterprise: false };
  const catalogs = {
    core: new Map(plan.core.map((migration) => [migration.version, migration])),
    enterprise: new Map((plan.enterprise ?? []).map((migration) => [migration.version, migration]))
  };
  for (const raw of rows) {
    const row = raw as Partial<HistoryRow> | null;
    if (
      !row ||
      (row.namespace !== 'core' && row.namespace !== 'enterprise') ||
      !Number.isSafeInteger(row.version) ||
      (row.status !== 'STARTED' && row.status !== 'COMPLETED' && row.status !== 'FAILED')
    )
      throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
    const namespace = row.namespace;
    const catalog = plan[namespace] ?? [];
    const baselineVersion = catalog[0]?.version;
    const latestVersion = catalog.at(-1)?.version;
    if (baselineVersion === undefined || latestVersion === undefined)
      throw new Error('SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED');
    if (row.version! < baselineVersion)
      throw new Error('SERVER_DATABASE_MIGRATION_BASELINE_UNSUPPORTED');
    if (row.version! > latestVersion)
      throw new Error('SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED');
    if (row.version !== baselineVersion + counts[namespace] || incomplete[namespace])
      throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
    const migration = catalogs[namespace].get(row.version!);
    if (!migration) throw new Error('SERVER_DATABASE_MIGRATION_VERSION_UNSUPPORTED');
    if (row.checksum !== migration.checksum || row.name !== migration.name)
      throw new Error('SERVER_DATABASE_MIGRATION_CHECKSUM_MISMATCH');
    counts[namespace]++;
    incomplete[namespace] = row.status !== 'COMPLETED';
    history.push(row as HistoryRow);
  }
  const completedCoreVersion = Math.max(
    0,
    ...history
      .filter((row) => row.namespace === 'core' && row.status === 'COMPLETED')
      .map((row) => row.version)
  );
  for (const row of history) {
    const migration = catalogs.enterprise.get(row.version);
    if (
      row.namespace === 'enterprise' &&
      migration !== undefined &&
      migration.minimumCoreVersion! > completedCoreVersion
    )
      throw new Error('SERVER_DATABASE_MIGRATION_HISTORY_INVALID');
  }
  return history;
}
