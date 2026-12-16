import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';
import { NODE_SCHEMA_MIGRATION_V27 } from './v027.js';
import { NODE_SCHEMA_MIGRATION_V28 } from './v028.js';

import { NODE_SCHEMA_MIGRATION_V29 } from './v029.js';

// Preserve the delivery order across channels without consuming directory versions.
const sql = `ALTER TABLE conversation_directory_state ADD COLUMN memory_version INTEGER NOT NULL DEFAULT 0 CHECK (memory_version >= 0);
ALTER TABLE conversation_directory_changes RENAME TO old_directory_changes;
CREATE TABLE conversation_directory_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  channel TEXT NOT NULL DEFAULT 'directory' CHECK (channel IN ('directory','memory')),
  change_json TEXT NOT NULL CHECK (json_valid(change_json)),
  UNIQUE (conversation_id, channel, version)
) STRICT;
INSERT INTO conversation_directory_changes(id,conversation_id,version,change_json) SELECT id,conversation_id,version,change_json FROM old_directory_changes;
DROP TABLE old_directory_changes;`;

export const NODE_SCHEMA_MIGRATION_V30: NodeSchemaMigration = {
  version: 30,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V29.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      reference.exec(NODE_SCHEMA_MIGRATION_V25.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V26.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V27.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V28.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V29.sql);
      reference.exec(sql);
    });
  }
};
