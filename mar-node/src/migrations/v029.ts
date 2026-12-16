import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';
import { NODE_SCHEMA_MIGRATION_V27 } from './v027.js';
import { NODE_SCHEMA_MIGRATION_V28 } from './v028.js';

// Keep directory delivery facts independent from the per-conversation runtime index.
const sql = `DROP INDEX hosted_conversations_user_pin_activity;
ALTER TABLE hosted_conversations DROP COLUMN title;
ALTER TABLE hosted_conversations DROP COLUMN title_source;
ALTER TABLE hosted_conversations DROP COLUMN pinned_at;
CREATE TABLE conversation_directory_state (
  conversation_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL CHECK (user_id > 0),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0,1))
) STRICT;
CREATE TABLE conversation_directory_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  change_json TEXT NOT NULL CHECK (json_valid(change_json)),
  UNIQUE (conversation_id, version)
) STRICT;`;

export const NODE_SCHEMA_MIGRATION_V29: NodeSchemaMigration = {
  version: 29,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V28.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      reference.exec(NODE_SCHEMA_MIGRATION_V25.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V26.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V27.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V28.sql);
      reference.exec(sql);
    });
  }
};
