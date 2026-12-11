import type { NodeSchemaMigration } from './types.js';
import { assertNodeSchemaV24 } from './v024.js';
import { NODE_SCHEMA_MIGRATION_V25 } from './v025.js';
import { NODE_SCHEMA_MIGRATION_V26 } from './v026.js';

// Only timed occurrences have a unique scheduled minute. Webhooks may arrive together;
// their delivery identities outlive the bounded execution history.
const sql = `ALTER TABLE scheduled_session_tasks ADD COLUMN webhook_enabled INTEGER NOT NULL DEFAULT 0 CHECK (webhook_enabled IN (0,1));
ALTER TABLE scheduled_session_tasks ADD COLUMN webhook_generation INTEGER NOT NULL DEFAULT 1 CHECK (webhook_generation > 0);
CREATE TABLE automation_webhook_deliveries (
  task_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('github','gitlab')),
  delivery_id TEXT NOT NULL,
  PRIMARY KEY (task_id,channel,delivery_id)
) STRICT;
CREATE TABLE _node_v27_occurrences (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, due_at INTEGER NOT NULL CHECK (due_at >= 0),
  status TEXT NOT NULL CHECK (status IN ('CLAIMED','WAITING','SUBMITTING','SUBMITTED','SUCCEEDED','SKIPPED','FAILED','CANCELLED')),
  code TEXT, run_id TEXT, created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  task_snapshot TEXT CHECK (task_snapshot IS NULL OR json_valid(task_snapshot)),
  expires_at INTEGER, actual_started_at INTEGER, ended_at INTEGER, execution_session_id TEXT,
  webhook_channel TEXT CHECK (webhook_channel IN ('github','gitlab'))
) STRICT;
INSERT INTO _node_v27_occurrences (id,task_id,due_at,status,code,run_id,created_at,updated_at,task_snapshot,expires_at,actual_started_at,ended_at,execution_session_id)
  SELECT id,task_id,due_at,status,code,run_id,created_at,updated_at,task_snapshot,expires_at,actual_started_at,ended_at,execution_session_id FROM scheduled_session_occurrences;
DROP TABLE scheduled_session_occurrences;
ALTER TABLE _node_v27_occurrences RENAME TO scheduled_session_occurrences;
CREATE UNIQUE INDEX scheduled_session_occurrences_time ON scheduled_session_occurrences(task_id,due_at) WHERE webhook_channel IS NULL;
CREATE INDEX scheduled_session_occurrences_recent ON scheduled_session_occurrences(task_id,due_at DESC);
CREATE INDEX scheduled_session_occurrences_unfinished ON scheduled_session_occurrences(status)
  WHERE status IN ('CLAIMED','SUBMITTING','SUBMITTED');
CREATE INDEX scheduled_session_occurrences_waiting ON scheduled_session_occurrences(expires_at) WHERE status='WAITING';
CREATE TRIGGER automation_webhook_delete AFTER DELETE ON scheduled_session_tasks BEGIN
  DELETE FROM automation_webhook_deliveries WHERE task_id=OLD.id;
END;`;

export const NODE_SCHEMA_MIGRATION_V27: NodeSchemaMigration = {
  version: 27,
  sql,
  preflight: NODE_SCHEMA_MIGRATION_V26.assert,
  assert(database) {
    assertNodeSchemaV24(database, (reference) => {
      reference.exec(NODE_SCHEMA_MIGRATION_V25.sql);
      reference.exec(NODE_SCHEMA_MIGRATION_V26.sql);
      reference.exec(sql);
    });
  }
};
