import { assertNodeSchemaFromV32 } from './v032.js';
import type { NodeSchemaMigration } from './types.js';
const sql = `CREATE TABLE hosted_mini_app_inputs (
 delivery_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, conversation_id TEXT NOT NULL,
 app_id TEXT NOT NULL, deadline INTEGER NOT NULL, callback INTEGER NOT NULL,
 state TEXT NOT NULL, prompt TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX hosted_mini_app_expiry ON hosted_mini_app_inputs(state,updated_at);`;
export const miniAppAdmissionMigration: NodeSchemaMigration = {
  version: 33,
  sql,
  assert: (db) => assertNodeSchemaFromV32(db, sql)
};
