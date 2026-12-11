import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';
import { NODE_SCHEMA_MIGRATION_V27 } from './v027.js';

// Durable admission and Session-removal receipts, not task definitions or trigger history.
const sql = `CREATE TABLE automation_execution_receipts (
  id TEXT PRIMARY KEY,
  receipt TEXT CHECK (receipt IS NULL OR json_valid(receipt))
) STRICT;
CREATE TABLE automation_session_removals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL
) STRICT;`;

export const NODE_SCHEMA_MIGRATION_V28: NodeSchemaMigration = {
  version: 28,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V27.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      reference.exec(NODE_SCHEMA_MIGRATION_V25.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V26.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V27.sql);
      reference.exec(sql);
    });
  }
};
