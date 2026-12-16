import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';
import { NODE_SCHEMA_MIGRATION_V27 } from './v027.js';
import { NODE_SCHEMA_MIGRATION_V28 } from './v028.js';
import { NODE_SCHEMA_MIGRATION_V29 } from './v029.js';
import { NODE_SCHEMA_MIGRATION_V30 } from './v030.js';

// Old partial uploads shared the inbox with legitimate .*.upload files. Preserve the
// exceptions until the first successful store recovery, even if hosting is disabled.
const sql = `CREATE TABLE conversation_inbox_recovery (
 conversation_id TEXT PRIMARY KEY, protected_names TEXT NOT NULL CHECK(json_valid(protected_names))
) STRICT;
INSERT INTO conversation_inbox_recovery
SELECT c.id, (SELECT json_group_array(f.relative_path) FROM conversation_files f
 WHERE f.conversation_id=c.id AND f.category='UPLOAD' AND f.relative_path GLOB '.*.upload')
FROM hosted_conversations c;
DROP TABLE conversation_files;`;

export const NODE_SCHEMA_MIGRATION_V31: NodeSchemaMigration = {
  version: 31,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V30.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      for (const migration of [
        NODE_SCHEMA_MIGRATION_V25,
        NODE_SCHEMA_MIGRATION_V26,
        NODE_SCHEMA_MIGRATION_V27,
        NODE_SCHEMA_MIGRATION_V28,
        NODE_SCHEMA_MIGRATION_V29,
        NODE_SCHEMA_MIGRATION_V30
      ])
        reference.exec(migration.sql);
      reference.exec(sql);
    });
  }
};
