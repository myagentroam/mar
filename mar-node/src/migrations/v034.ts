import { assertNodeSchemaFromV32 } from './v032.js';
import { miniAppAdmissionMigration } from './v033.js';
import type { NodeSchemaMigration } from './types.js';

const sql = `CREATE TABLE browser_bookmarks (
 ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL,
 browser_scope TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL,
 UNIQUE(user_id,browser_scope,url)
) STRICT;`;
export const browserBookmarkMigration: NodeSchemaMigration = {
  version: 34,
  sql,
  assert: (db) => assertNodeSchemaFromV32(db, miniAppAdmissionMigration.sql + sql)
};
