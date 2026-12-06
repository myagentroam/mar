import type { DatabaseSync } from 'node:sqlite';
import type { SqlRow } from './support.js';

export function up(database: DatabaseSync): void {
  const columns = database.prepare('PRAGMA table_info(nodes)').all() as SqlRow[];
  const hasIdleUpgrade = columns.some((column) => column['name'] === 'idle_upgrade_enabled');
  database.exec('BEGIN IMMEDIATE');
  try {
    if (!hasIdleUpgrade)
      database.exec(
        'ALTER TABLE nodes ADD COLUMN idle_upgrade_enabled INTEGER NOT NULL DEFAULT 1 CHECK (idle_upgrade_enabled IN (0, 1))'
      );
    database.exec(
      `CREATE TABLE IF NOT EXISTS node_upgrade_attempts (
          attempt_id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          origin TEXT NOT NULL CHECK (origin IN ('MANUAL', 'AUTO')),
          source_version TEXT NOT NULL,
          target_version TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('WAITING_FOR_RUNS','UPGRADING','SUCCEEDED','FAILED','CANCELLED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER,
          failure TEXT
        ) STRICT`
    );
    database.exec(
      'CREATE INDEX IF NOT EXISTS node_upgrade_attempts_node_time ON node_upgrade_attempts (node_id, created_at DESC, attempt_id DESC)'
    );
    database
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(19, Date.now());
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
