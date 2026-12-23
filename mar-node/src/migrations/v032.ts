import { DatabaseSync } from 'node:sqlite';

// Frozen installation schema. Preserve SQLite's stored DDL for exact comparison on reopen.
export const NODE_SCHEMA_VERSION_V32 = 32;
export const NODE_SCHEMA_V32 = `CREATE TABLE "agent_sessions" (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    runner TEXT NOT NULL CHECK (runner IN ('mar-agent', 'codex', 'claude-code', 'opencode')),
    pin_order INTEGER CHECK (pin_order IS NULL OR pin_order >= 0),
    metadata TEXT NOT NULL CHECK (json_valid(metadata))
  , parent_session_id TEXT) STRICT;
CREATE TABLE automation_execution_receipts (
  id TEXT PRIMARY KEY,
  receipt TEXT CHECK (receipt IS NULL OR json_valid(receipt))
) STRICT;
CREATE TABLE automation_session_removals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL
) STRICT;
CREATE TABLE automation_webhook_deliveries (
  task_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('github','gitlab')),
  delivery_id TEXT NOT NULL,
  PRIMARY KEY (task_id,channel,delivery_id)
) STRICT;
CREATE TABLE conversation_directory_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  channel TEXT NOT NULL DEFAULT 'directory' CHECK (channel IN ('directory','memory')),
  change_json TEXT NOT NULL CHECK (json_valid(change_json)),
  UNIQUE (conversation_id, channel, version)
) STRICT;
CREATE TABLE conversation_directory_state (
  conversation_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL CHECK (user_id > 0),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0,1))
, memory_version INTEGER NOT NULL DEFAULT 0 CHECK (memory_version >= 0)) STRICT;
CREATE TABLE conversation_inbox_recovery (
 conversation_id TEXT PRIMARY KEY, protected_names TEXT NOT NULL CHECK(json_valid(protected_names))
) STRICT;
CREATE TABLE "conversation_template_publish_jobs" (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    draft_revision INTEGER NOT NULL CHECK (draft_revision > 0),
    stage TEXT NOT NULL CHECK (
      stage IN ('VALIDATING','ENUMERATING','COPYING','SCANNING','MANIFEST','SEALED','REGISTERED')
    ),
    status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED')),
    version_id TEXT,
    error_code TEXT,
    error_summary TEXT,
    requested_by_user_id INTEGER NOT NULL CHECK (requested_by_user_id > 0),
    draft TEXT NOT NULL CHECK (json_valid(draft)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
  ) STRICT;
CREATE TABLE conversation_template_versions (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    draft_revision INTEGER NOT NULL CHECK (draft_revision > 0),
    status TEXT NOT NULL CHECK (status IN ('AVAILABLE','DISABLED','CORRUPTED','RETAINED')),
    storage_key TEXT NOT NULL UNIQUE,
    manifest TEXT NOT NULL CHECK (json_valid(manifest)),
    content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
    manifest_hash TEXT NOT NULL CHECK (length(manifest_hash) = 64),
    file_count INTEGER NOT NULL CHECK (file_count >= 0),
    total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
    host_policy_version INTEGER NOT NULL CHECK (host_policy_version > 0),
    published_by_user_id INTEGER NOT NULL CHECK (published_by_user_id > 0),
    published_at INTEGER NOT NULL CHECK (published_at >= 0),
    reference_count INTEGER NOT NULL DEFAULT 0 CHECK (reference_count >= 0), mcp_config_hash TEXT NOT NULL DEFAULT '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945'
    CHECK (length(mcp_config_hash) = 64),
    UNIQUE (template_id, version_number)
  ) STRICT;
CREATE TABLE "hosted_conversation_messages" (
    conversation_id TEXT NOT NULL,
    client_message_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','INTERRUPTED')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0), user_text_present INTEGER NOT NULL DEFAULT 1
      CHECK (user_text_present IN (0,1)),
    PRIMARY KEY (conversation_id, client_message_id)
  ) STRICT;
CREATE TABLE "hosted_conversations" (
    id TEXT PRIMARY KEY,
    user_storage_key TEXT NOT NULL,
    conversation_storage_key TEXT NOT NULL,
    client_request_id TEXT,
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    template_id TEXT NOT NULL,
    template_name TEXT NOT NULL,
    active_version_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE')),
    model_id TEXT NOT NULL,
    template_deleted INTEGER NOT NULL DEFAULT 0 CHECK (template_deleted IN (0,1)),
    used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
    max_bytes INTEGER NOT NULL CHECK (max_bytes > 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    last_activity_at INTEGER NOT NULL CHECK (last_activity_at >= 0),
    UNIQUE (user_storage_key, conversation_storage_key),
    UNIQUE (user_storage_key, client_request_id)
  ) STRICT;
CREATE TABLE mcp_installations (
      target_kind TEXT NOT NULL CHECK (target_kind IN ('NODE','WORKSPACE')),
      target_id TEXT NOT NULL, catalog_entry_id TEXT NOT NULL, server_name TEXT NOT NULL,
      display_name TEXT NOT NULL, version TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
      runtime TEXT NOT NULL CHECK (json_valid(runtime)),
      configuration TEXT NOT NULL CHECK (json_valid(configuration)), installed_at INTEGER NOT NULL,
      PRIMARY KEY (target_kind,target_id,server_name),
      CHECK ((target_kind='NODE' AND target_id='') OR (target_kind='WORKSPACE' AND target_id<>''))
    ) STRICT;
CREATE TABLE model_usage_outbox (
  namespace TEXT NOT NULL,
  record_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY(namespace, record_id)
) STRICT;
CREATE TABLE node_schema_migrations (
      version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL
    ) STRICT;
CREATE TABLE node_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings TEXT NOT NULL CHECK (json_valid(settings) AND json_type(settings) = 'object')
) STRICT;
CREATE TABLE "scheduled_session_occurrences" (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, due_at INTEGER NOT NULL CHECK (due_at >= 0),
  status TEXT NOT NULL CHECK (status IN ('CLAIMED','WAITING','SUBMITTING','SUBMITTED','SUCCEEDED','SKIPPED','FAILED','CANCELLED')),
  code TEXT, run_id TEXT, created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  task_snapshot TEXT CHECK (task_snapshot IS NULL OR json_valid(task_snapshot)),
  expires_at INTEGER, actual_started_at INTEGER, ended_at INTEGER, execution_session_id TEXT,
  webhook_channel TEXT CHECK (webhook_channel IN ('github','gitlab'))
) STRICT;
CREATE TABLE "scheduled_session_proposals" (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    proposed_by_user_id INTEGER NOT NULL CHECK (proposed_by_user_id > 0),
    base_revision INTEGER NOT NULL CHECK (base_revision > 0),
    objective TEXT CHECK (objective IS NULL OR length(objective) BETWEEN 1 AND 20000),
    timezone TEXT,
    status TEXT NOT NULL CHECK (status IN ('PENDING','ACCEPTED','REJECTED','STALE')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    resolved_at INTEGER
  , name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 160), triggers TEXT CHECK (triggers IS NULL OR json_valid(triggers))) STRICT;
CREATE TABLE "scheduled_session_tasks" (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  new_session TEXT CHECK (new_session IS NULL OR json_valid(new_session)),
  workspace_id TEXT NOT NULL,
  runner TEXT NOT NULL CHECK (runner IN ('mar-agent','codex','claude-code','opencode')),
  owner_user_id INTEGER NOT NULL CHECK (owner_user_id > 0),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  objective TEXT NOT NULL CHECK (length(objective) BETWEEN 1 AND 20000),
  triggers TEXT NOT NULL CHECK (json_valid(triggers)),
  timezone TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  revision INTEGER NOT NULL CHECK (revision > 0),
  next_run_at INTEGER CHECK (next_run_at IS NULL OR next_run_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  notify_on_terminal INTEGER NOT NULL DEFAULT 0 CHECK (notify_on_terminal IN (0,1)),
  grace_minutes INTEGER NOT NULL DEFAULT 60 CHECK (grace_minutes BETWEEN 0 AND 60), webhook_enabled INTEGER NOT NULL DEFAULT 0 CHECK (webhook_enabled IN (0,1)), webhook_generation INTEGER NOT NULL DEFAULT 1 CHECK (webhook_generation > 0),
  CHECK (session_id IS NULL OR new_session IS NULL),
  CHECK (session_id IS NOT NULL OR new_session IS NOT NULL OR (enabled=0 AND next_run_at IS NULL))
) STRICT;
CREATE TABLE "terminal_sessions" (
      id TEXT PRIMARY KEY, workspace_id TEXT,
      profile_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('RUNNING', 'EXITED', 'CLOSED')),
      exit_code INTEGER, rows INTEGER NOT NULL CHECK (rows > 0 AND rows <= 1000),
      cols INTEGER NOT NULL CHECK (cols > 0 AND cols <= 1000),
      latest_sequence INTEGER NOT NULL CHECK (latest_sequence >= 0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
CREATE TABLE whiteboards (
  owner_session_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL,
  next_entry INTEGER NOT NULL,
  entries TEXT NOT NULL,
  recent_changes TEXT NOT NULL
);
CREATE TABLE work_signals (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session TEXT NOT NULL, input TEXT NOT NULL,
 kind TEXT NOT NULL, context TEXT NOT NULL, expires INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('DIRECTORY', 'GIT_WORKSPACE')),
      git_summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    , settings TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(settings) AND json_type(settings) = 'object')) STRICT;
CREATE TRIGGER automation_webhook_delete AFTER DELETE ON scheduled_session_tasks BEGIN
  DELETE FROM automation_webhook_deliveries WHERE task_id=OLD.id;
END;
CREATE INDEX agent_sessions_workspace_parent ON agent_sessions(workspace_id, parent_session_id);
CREATE INDEX conversation_template_publish_jobs_status
    ON conversation_template_publish_jobs(status, updated_at);
CREATE INDEX conversation_template_publish_jobs_template
    ON conversation_template_publish_jobs(template_id, created_at, id);
CREATE INDEX conversation_template_versions_template_status
    ON conversation_template_versions(template_id, status, published_at);
CREATE INDEX hosted_conversations_template
    ON hosted_conversations(template_id, status, id);
CREATE INDEX model_usage_outbox_updated ON model_usage_outbox(updated_at);
CREATE INDEX scheduled_session_occurrences_recent ON scheduled_session_occurrences(task_id,due_at DESC);
CREATE UNIQUE INDEX scheduled_session_occurrences_time ON scheduled_session_occurrences(task_id,due_at) WHERE webhook_channel IS NULL;
CREATE INDEX scheduled_session_occurrences_unfinished ON scheduled_session_occurrences(status)
  WHERE status IN ('CLAIMED','SUBMITTING','SUBMITTED');
CREATE INDEX scheduled_session_occurrences_waiting ON scheduled_session_occurrences(expires_at) WHERE status='WAITING';
CREATE INDEX scheduled_session_proposals_pending
    ON scheduled_session_proposals(task_id, status, created_at DESC);
CREATE INDEX scheduled_session_tasks_due ON scheduled_session_tasks(enabled, next_run_at);
CREATE INDEX scheduled_session_tasks_session ON scheduled_session_tasks(session_id, id);
CREATE INDEX scheduled_session_tasks_workspace ON scheduled_session_tasks(workspace_id, id);
CREATE INDEX work_signals_input ON work_signals(workspace,session,input);
INSERT INTO node_settings (id,settings) VALUES (1,'{"runnerDefaults":{}}');`;

const schema = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT name,sql FROM sqlite_master
  WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type,name`
    )
    .all()
    .map(({ name, sql }) => [
      name,
      name === 'node_schema_migrations'
        ? String(sql).replace(/\s+/g, '')
        : String(sql).replace(/\s+/g, ' ').trim()
    ]);

export function assertNodeSchemaV32(database: DatabaseSync): void {
  assertNodeSchemaFromV32(database, '');
}
export function assertNodeSchemaFromV32(database: DatabaseSync, additions: string): void {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(NODE_SCHEMA_V32);
    reference.exec(additions);
    const actual = new Map(schema(database).map(([name, ddl]) => [name, ddl] as const));
    const expected = new Map(schema(reference).map(([name, ddl]) => [name, ddl] as const));
    for (const [name, ddl] of expected)
      if (actual.get(name) !== ddl) throw new Error(`NODE_DATABASE_SCHEMA_INVALID:${String(name)}`);
    for (const name of actual.keys())
      if (!expected.has(name)) throw new Error(`NODE_DATABASE_SCHEMA_INVALID:${String(name)}`);
    // The primary key constrains the settings row to id 1, but cannot require it to exist.
    if (!database.prepare('SELECT 1 FROM node_settings WHERE id=1').get())
      throw new Error('NODE_DATABASE_SCHEMA_INVALID:node_settings');
  } finally {
    reference.close();
  }
}
