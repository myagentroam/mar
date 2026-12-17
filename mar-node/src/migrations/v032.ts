import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';
import { NODE_SCHEMA_MIGRATION_V27 } from './v027.js';
import { NODE_SCHEMA_MIGRATION_V28 } from './v028.js';
import { NODE_SCHEMA_MIGRATION_V29 } from './v029.js';
import { NODE_SCHEMA_MIGRATION_V30 } from './v030.js';

import { NODE_SCHEMA_MIGRATION_V31 } from './v031.js';
// No transcript, command content or credentials are copied into the signal outbox.
const sql = `CREATE TABLE work_signals (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session TEXT NOT NULL, input TEXT NOT NULL,
 kind TEXT NOT NULL, context TEXT NOT NULL, expires INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX work_signals_input ON work_signals(workspace,session,input);`;

export const NODE_SCHEMA_MIGRATION_V32: NodeSchemaMigration = {
  version: 32,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V31.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      for (const migration of [
        NODE_SCHEMA_MIGRATION_V25,
        NODE_SCHEMA_MIGRATION_V26,
        NODE_SCHEMA_MIGRATION_V27,
        NODE_SCHEMA_MIGRATION_V28,
        NODE_SCHEMA_MIGRATION_V29,
        NODE_SCHEMA_MIGRATION_V30,
        NODE_SCHEMA_MIGRATION_V31
      ])
        reference.exec(migration.sql);
      reference.exec(sql);
    });
  }
};
