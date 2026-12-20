// SQLite fixture only. Production Server installations use the MySQL migration plan.
export const SQLITE_TEST_SCHEMA = `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
CREATE TABLE user_sessions (
    session_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf_token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
  , ip_address TEXT NOT NULL DEFAULT 'unknown', user_agent TEXT NOT NULL DEFAULT 'unknown', public_id TEXT, last_accessed_at INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX user_sessions_active_user_idx ON user_sessions(user_id, expires_at) WHERE revoked_at IS NULL;
CREATE TABLE node_registration_tokens (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_by_user_id INTEGER NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, consumed_at INTEGER, revoked_at INTEGER
  ) STRICT;
CREATE TABLE node_credentials (node_id TEXT PRIMARY KEY, credential_hash TEXT NOT NULL UNIQUE, issued_at INTEGER NOT NULL, revoked_at INTEGER) STRICT;
CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY, event_type TEXT NOT NULL, actor_user_id INTEGER REFERENCES users(id), ip_address TEXT, metadata TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
CREATE UNIQUE INDEX user_sessions_public_id_idx ON user_sessions(public_id);
CREATE INDEX user_sessions_active_lru_idx
         ON user_sessions(user_id, last_accessed_at, created_at, session_hash)
         WHERE revoked_at IS NULL;
CREATE TABLE "nodes" (
          id TEXT PRIMARY KEY, display_name TEXT, registered_address TEXT NOT NULL DEFAULT 'unknown',
          metadata TEXT NOT NULL DEFAULT '{}', disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)), last_heartbeat_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        , owner_user_id INTEGER NOT NULL DEFAULT 1 REFERENCES users(id) ON DELETE CASCADE, idle_upgrade_enabled INTEGER NOT NULL DEFAULT 1 CHECK (idle_upgrade_enabled IN (0, 1))) STRICT;
CREATE TABLE "users" (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 1 AND 80),
        email TEXT UNIQUE,
        nickname TEXT,
        is_admin INTEGER NOT NULL CHECK (is_admin IN (0, 1)),
        password_hash TEXT NOT NULL,
        must_change_password INTEGER NOT NULL CHECK (must_change_password IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE UNIQUE INDEX users_single_admin_idx ON users(is_admin) WHERE is_admin = 1;
CREATE INDEX nodes_owner_user_idx ON nodes(owner_user_id, created_at);
CREATE INDEX node_registration_tokens_creator_idx ON node_registration_tokens(created_by_user_id, expires_at);
CREATE TABLE environment_secrets (
         id TEXT PRIMARY KEY,
         scope TEXT NOT NULL CHECK (scope IN ('SYSTEM', 'PERSONAL', 'NODE')),
         owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
         node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
         name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
         value TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL,
         CHECK (
           (scope = 'SYSTEM' AND owner_user_id IS NULL AND node_id IS NULL) OR
           (scope = 'PERSONAL' AND owner_user_id IS NOT NULL AND node_id IS NULL) OR
           (scope = 'NODE' AND owner_user_id IS NOT NULL AND node_id IS NOT NULL)
         )
       ) STRICT;
CREATE UNIQUE INDEX environment_secrets_system_name_idx
         ON environment_secrets(name) WHERE scope = 'SYSTEM';
CREATE UNIQUE INDEX environment_secrets_personal_name_idx
         ON environment_secrets(owner_user_id, name) WHERE scope = 'PERSONAL';
CREATE UNIQUE INDEX environment_secrets_node_name_idx
         ON environment_secrets(node_id, name) WHERE scope = 'NODE';
CREATE INDEX environment_secrets_owner_idx
         ON environment_secrets(owner_user_id, scope, updated_at);
CREATE TABLE node_upgrade_attempts (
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
        ) STRICT;
CREATE INDEX node_upgrade_attempts_node_time ON node_upgrade_attempts (node_id, created_at DESC, attempt_id DESC);`;
