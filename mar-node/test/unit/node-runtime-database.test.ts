import { hourlyTriggers } from './scheduled-task-fixtures.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeDatabase } from '../../src/database.js';
import { migrate, NODE_SCHEMA_MIGRATIONS } from '../../src/database.js';
import { NODE_SCHEMA_MIGRATION_DEMO } from '../../src/migrations/demo.js';
import { NODE_SCHEMA_V13 } from '../../src/migrations/v013.js';
import { NODE_SCHEMA_MIGRATION_V14 } from '../../src/migrations/v014.js';
import { NODE_SCHEMA_MIGRATION_V15 } from '../../src/migrations/v015.js';
import { NODE_SCHEMA_MIGRATION_V16 } from '../../src/migrations/v016.js';
import { ScheduledSessionStore } from '../support/legacy-scheduled-session-store.js';
import { WhiteboardStore } from '../../src/orchestration/whiteboard/whiteboard-store.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

describe('Node SQLite session records', () => {
  it('preserves a whiteboard and its next entry ID across reopen, and removes boards with their owners', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-whiteboard-reopen-'));
    directories.push(directory);
    const path = join(directory, 'node.db');
    const database = new NodeDatabase(path, 'whiteboard-persistence');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const seed = new WhiteboardStore(database.raw);
    try {
      for (const session of ['first-owner', 'second-owner']) {
        database.saveNativeSessionMetadata({
          runner: 'mar-agent',
          externalSessionId: session,
          workspaceId: workspace.id
        });
        seed.update(session, session, {
          expectedBoardId: session,
          ops: [{ op: 'add', content: 'Remember across runs' }]
        });
      }
    } finally {
      database.close();
    }
    const reopened = new NodeDatabase(path, 'whiteboard-persistence');
    try {
      const board = new WhiteboardStore(reopened.raw);
      expect(board.read('first-owner')).toMatchObject({
        boardRevision: 1,
        entries: [{ id: 'w1' }],
        recentChanges: [{ boardRevision: 1 }]
      });
      expect(
        board.update('first-owner', 'first-owner', {
          expectedBoardId: 'first-owner',
          ops: [
            { op: 'clear', expectedBoardRevision: 1 },
            { op: 'add', content: 'New decision' }
          ]
        })
      ).toMatchObject({ added: [{ id: 'w2', revision: 1 }] });
      expect(reopened.deleteSessionRecord('first-owner').removed).toBe(true);
      expect(board.read('first-owner')).toMatchObject({
        boardRevision: 0,
        entries: [],
        recentChanges: []
      });
      expect(board.read('second-owner').boardRevision).toBe(1);
      reopened.removeWorkspace(workspace.id);
      expect(reopened.raw.prepare('SELECT * FROM whiteboards').all()).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it('rolls back the parent column, index and source JSON when v22 fails', () => {
    const database = new DatabaseSync(':memory:');
    const earlier = NODE_SCHEMA_MIGRATIONS.filter(({ version }) => version <= 21);
    migrate(database, earlier);
    database.exec(
      "INSERT INTO workspaces (id,path,kind,created_at,updated_at) VALUES ('w','/tmp/w','DIRECTORY',1,1)"
    );
    database
      .prepare(
        "INSERT INTO agent_sessions (id,workspace_id,runner,pin_order,metadata) VALUES ('child','w','codex',NULL,?)"
      )
      .run(JSON.stringify({ version: 1, parentSessionId: 'root' }));
    const migration = NODE_SCHEMA_MIGRATIONS.find(({ version }) => version === 22)!;
    expect(() =>
      migrate(database, [
        ...earlier,
        {
          ...migration,
          sql: `${migration.sql}\nINSERT INTO nonexistent_v22_test_table VALUES (1);`
        }
      ])
    ).toThrow();
    expect(database.prepare('PRAGMA table_info(agent_sessions)').all()).not.toContainEqual(
      expect.objectContaining({ name: 'parent_session_id' })
    );
    expect(
      database
        .prepare("SELECT name FROM sqlite_master WHERE name='agent_sessions_workspace_parent'")
        .get()
    ).toBeUndefined();
    const row = database.prepare("SELECT metadata FROM agent_sessions WHERE id='child'").get();
    expect(JSON.parse(String(row?.['metadata']))).toEqual({ version: 1, parentSessionId: 'root' });
    expect(
      database.prepare('SELECT max(version) AS version FROM node_schema_migrations').get()
    ).toMatchObject({ version: 21 });
    migrate(database, NODE_SCHEMA_MIGRATIONS);
    expect(
      database.prepare("SELECT parent_session_id FROM agent_sessions WHERE id='child'").get()
    ).toMatchObject({ parent_session_id: 'root' });
    database.close();
  });
  it('backfills v18 creation parents and preserves relationships across metadata updates and restarts', async () => {
    const { path } = await databasePath('parent-migration');
    const original = new DatabaseSync(path);
    migrate(
      original,
      NODE_SCHEMA_MIGRATIONS.filter(({ version }) => version <= 18)
    );
    const workspace = { id: 'parent-workspace' };
    original
      .prepare(
        "INSERT INTO workspaces (id,path,kind,created_at,updated_at) VALUES (?, '/parent-migration', 'DIRECTORY', 1, 1)"
      )
      .run(workspace.id);
    for (const id of ['legacy', 'linked'])
      original
        .prepare(
          "INSERT INTO agent_sessions (id,workspace_id,runner,pin_order,metadata) VALUES (?, ?, 'codex', 0, ?)"
        )
        .run(
          id,
          workspace.id,
          JSON.stringify({
            version: 1,
            customTitle: id,
            sessionPrompt: 'Keep instructions',
            ...(id === 'linked' ? { parentSessionId: 'parent' } : {})
          })
        );
    original.close();
    for (let iteration = 0; iteration < 2; iteration += 1) {
      const reopened = new NodeDatabase(path, 'node-a');
      expect(reopened.getSessionRecord('legacy')?.metadata).toMatchObject({
        parentSessionId: null,
        customTitle: 'legacy',
        sessionPrompt: 'Keep instructions'
      });
      expect(reopened.getSessionRecord('linked')?.metadata).toMatchObject({
        parentSessionId: 'parent',
        customTitle: iteration === 0 ? 'linked' : 'Renamed'
      });
      expect(
        reopened.listChildSessionRecords(workspace.id, 'parent').map((entry) => entry.id)
      ).toEqual(['linked']);
      const stored = reopened.raw
        .prepare(
          "SELECT parent_session_id, json_type(metadata, '$.parentSessionId') AS duplicate FROM agent_sessions WHERE id = ?"
        )
        .get('linked');
      expect(stored).toMatchObject({ parent_session_id: 'parent', duplicate: null });
      expect(
        reopened.raw
          .prepare(
            'EXPLAIN QUERY PLAN SELECT id FROM agent_sessions WHERE workspace_id = ? AND parent_session_id = ?'
          )
          .all(workspace.id, 'parent')
      ).toEqual([
        expect.objectContaining({
          detail: expect.stringContaining('agent_sessions_workspace_parent')
        })
      ]);
      expect(reopened.raw.prepare('PRAGMA foreign_key_list(agent_sessions)').all()).toEqual([]);
      reopened.saveNativeSessionMetadata({
        runner: 'codex',
        externalSessionId: 'linked',
        workspaceId: workspace.id,
        customTitle: 'Renamed',
        parentSessionId: 'other-parent'
      });
      expect(reopened.getSessionRecord('linked')?.metadata.parentSessionId).toBe('parent');
      reopened.close();
    }
  });
  it('creates only one session table in a new database, keyed by the native ID', async () => {
    const database = await createDatabase('node-a');
    expect(
      database.raw.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 }
    ]);
    expect(foreignKeyList(database.raw)).toEqual([]);
    expect(database.raw.prepare('PRAGMA table_info(agent_sessions)').all()).toEqual(
      expect.arrayContaining(
        ['id', 'workspace_id', 'runner', 'pin_order', 'metadata'].map((name) =>
          expect.objectContaining({ name })
        )
      )
    );
    expect(
      database.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'native_session_metadata'"
        )
        .get()
    ).toBeUndefined();
    expect(
      database.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversation_directory_changes','conversation_directory_state','conversation_template_versions','conversation_template_publish_jobs','hosted_conversations','conversation_files') ORDER BY name"
        )
        .all()
    ).toEqual([
      { name: 'conversation_directory_changes' },
      { name: 'conversation_directory_state' },
      { name: 'conversation_template_publish_jobs' },
      { name: 'conversation_template_versions' },
      { name: 'hosted_conversations' }
    ]);
    expect(database.raw.prepare('PRAGMA table_info(hosted_conversations)').all()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'title' }),
        expect.objectContaining({ name: 'title_source' }),
        expect.objectContaining({ name: 'pinned_at' }),
        expect.objectContaining({ name: 'recoverable_until' })
      ])
    );
    expect(
      database.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='conversation_directory_changes' AND name='conversation_directory_changes_queue'"
        )
        .get()
    ).toBeUndefined();
    expect(database.raw.prepare('PRAGMA table_info(hosted_conversation_messages)').all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'user_text_present', dflt_value: '1' })
      ])
    );
    expect(
      database.saveRunnerDefaults({
        runner: 'opencode',
        modelId: 'opencode/model',
        effort: '',
        access: 'default'
      })
    ).toMatchObject({ runner: 'opencode', modelId: 'opencode/model', effort: '' });
    expect(
      database.saveRunnerDefaults({
        runner: 'mar-agent',
        modelId: 'coding',
        effort: 'medium',
        access: 'full-access'
      })
    ).toMatchObject({ runner: 'mar-agent', modelId: 'coding', access: 'full-access' });
    const workspace = database.saveWorkspace({
      path: '/mar-agent-workspace',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveNativeSessionMetadata({
      runner: 'mar-agent',
      externalSessionId: 'mar-agent-session',
      workspaceId: workspace.id,
      customTitle: 'MAR Agent session'
    });
    expect(
      database.getNativeSessionMetadata('mar-agent', 'mar-agent-session', workspace.id)
    ).toMatchObject({ customTitle: 'MAR Agent session' });
    expect(
      database.raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'")
        .get()
    ).toBeUndefined();
    expect(
      database.raw
        .prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name = 'run_events'")
        .get()
    ).toBeUndefined();
    database.close();
  });

  it('migrates existing conversations without importing them into directory sync state', () => {
    const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    migrate(
      database,
      NODE_SCHEMA_MIGRATIONS.filter(({ version }) => version <= 28)
    );
    const hash = '0'.repeat(64);
    database
      .prepare(
        `INSERT INTO conversation_template_versions
         (id,template_id,version_number,draft_revision,status,storage_key,manifest,
          content_hash,manifest_hash,file_count,total_bytes,host_policy_version,
          published_by_user_id,published_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'version-1',
        'template-1',
        1,
        1,
        'AVAILABLE',
        'storage-1',
        '{}',
        hash,
        hash,
        0,
        0,
        1,
        1,
        1
      );
    database
      .prepare(
        `INSERT INTO hosted_conversations
         (id,user_storage_key,conversation_storage_key,client_request_id,node_id,session_id,
          template_id,template_name,active_version_id,title,status,model_id,template_deleted,
          used_bytes,max_bytes,created_at,updated_at,last_activity_at,pinned_at,title_source)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'conversation-1',
        'user-1',
        'conversation-1',
        'request-1',
        'node-1',
        'hosted-session-1',
        'template-1',
        'Research',
        'version-1',
        'Legacy title',
        'ACTIVE',
        'model-1',
        0,
        0,
        1024,
        1,
        1,
        1,
        1,
        'CUSTOM'
      );
    database
      .prepare(
        `INSERT INTO hosted_conversation_messages
         (conversation_id,client_message_id,run_id,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?)`
      )
      .run('conversation-1', 'message-1', 'run-1', 'SUCCEEDED', 1, 1);
    database
      .prepare(
        `INSERT INTO conversation_files
         (id,conversation_id,category,relative_path,display_name,mime_type,size,source,
          turn_id,item_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'file-1',
        'conversation-1',
        'OUTPUT',
        'result.txt',
        'result.txt',
        'text/plain',
        1,
        'AGENT',
        null,
        null,
        1,
        1
      );

    migrate(database, NODE_SCHEMA_MIGRATIONS);

    expect(database.prepare('SELECT id,session_id FROM hosted_conversations').get()).toEqual({
      id: 'conversation-1',
      session_id: 'hosted-session-1'
    });
    expect(database.prepare('SELECT * FROM conversation_directory_state').all()).toEqual([]);
    expect(database.prepare('SELECT * FROM conversation_directory_changes').all()).toEqual([]);
    expect(database.prepare('SELECT * FROM hosted_conversation_messages').all()).toHaveLength(1);
    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name='conversation_files'").get()
    ).toBeUndefined();
    expect(database.prepare('SELECT * FROM conversation_inbox_recovery').all()).toEqual([
      { conversation_id: 'conversation-1', protected_names: '[]' }
    ]);
    expect(database.prepare('PRAGMA table_info(hosted_conversations)').all()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'title' }),
        expect.objectContaining({ name: 'title_source' }),
        expect.objectContaining({ name: 'pinned_at' })
      ])
    );
    expect(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='conversation_directory_changes' AND name='conversation_directory_changes_queue'"
        )
        .get()
    ).toBeUndefined();
    expect(
      database.prepare('SELECT max(version) AS version FROM node_schema_migrations').get()
    ).toEqual({ version: 32 });
    database.close();
  });

  it('reopens the current database after a Node restart', async () => {
    const { path } = await databasePath('current-reopen');
    const first = new NodeDatabase(path, 'node-a');
    const workspace = first.saveWorkspace({
      path: '/reopen-workspace',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    first.close();

    const reopened = new NodeDatabase(path, 'node-a');
    expect(
      reopened.raw.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 }
    ]);
    expect(foreignKeyList(reopened.raw)).toEqual([]);
    expect(reopened.getWorkspace(workspace.id)).toMatchObject({ path: '/reopen-workspace' });
    reopened.close();
  });

  it('backfills missing Session Prompt metadata from v17 and preserves records across repeated reopen', async () => {
    const { path } = await databasePath('v17-session-prompt');
    const original = new DatabaseSync(path);
    migrate(
      original,
      NODE_SCHEMA_MIGRATIONS.filter(({ version }) => version <= 17)
    );
    const workspace = { id: 'prompt-workspace' };
    original
      .prepare(
        "INSERT INTO workspaces (id,path,kind,created_at,updated_at) VALUES (?, '/v17-session-prompt', 'DIRECTORY', 1, 1)"
      )
      .run(workspace.id);
    const legacyMetadata = {
      version: 1,
      customTitle: 'Preserved title',
      runnerTitle: 'Preserved Runner title',
      runnerTitlePending: false,
      model: null,
      effort: null,
      access: null
    };
    original
      .prepare(
        "INSERT INTO agent_sessions (id,workspace_id,runner,pin_order,metadata) VALUES ('legacy-thread', ?, 'codex', 0, ?)"
      )
      .run(workspace.id, JSON.stringify(legacyMetadata));
    original.close();

    const upgraded = new NodeDatabase(path, 'node-a');
    expect(
      upgraded.raw.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 }
    ]);
    expect(upgraded.getNativeSessionMetadata('codex', 'legacy-thread', workspace.id)).toMatchObject(
      {
        customTitle: 'Preserved title',
        runnerTitle: 'Preserved Runner title',
        modelId: null,
        sessionPrompt: null,
        pinnedAt: 1,
        pinOrder: 0
      }
    );
    const migratedMetadata = upgraded.raw
      .prepare('SELECT metadata FROM agent_sessions WHERE id=?')
      .get('legacy-thread') as { readonly metadata: string };
    expect(JSON.parse(migratedMetadata.metadata)).toEqual({
      version: 1,
      customTitle: 'Preserved title',
      runnerTitle: 'Preserved Runner title',
      runnerTitlePending: false,
      modelId: null,
      effort: null,
      access: null,
      sessionPrompt: null
    });
    expect(upgraded.getSessionRecord('legacy-thread')?.metadata.parentSessionId).toBeNull();
    upgraded.close();

    const reopened = new NodeDatabase(path, 'node-a');
    expect(
      reopened.raw.prepare('SELECT metadata FROM agent_sessions WHERE id=?').get('legacy-thread')
    ).toEqual(migratedMetadata);
    expect(reopened.getWorkspace(workspace.id)).toMatchObject({ path: '/v17-session-prompt' });
    reopened.close();
  });

  it('downgrades the exact empty obsolete v16 schema without deleting other records', async () => {
    const { path } = await databasePath('obsolete-v16-empty');
    const old = obsoleteV16Database(path);
    old.exec(`
      INSERT INTO workspaces (id,path,kind,created_at,updated_at)
      VALUES ('kept','/kept','DIRECTORY',1,1);
    `);
    old.close();

    const restored = new NodeDatabase(path, 'node-a');
    expect(
      restored.raw.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 }
    ]);
    expect(restored.getWorkspace('kept')).toMatchObject({ path: '/kept' });
    expect(
      (
        restored.raw.prepare('PRAGMA table_info(scheduled_session_tasks)').all() as {
          name: string;
        }[]
      ).map((column) => column.name)
    ).not.toContain('notify_user_id');
    restored.close();

    const reopened = new NodeDatabase(path, 'node-a');
    expect(reopened.getWorkspace('kept')).toMatchObject({ path: '/kept' });
    reopened.close();
  });

  it('upgrades populated obsolete v16 scheduling without restoring its tasks or recipients', async () => {
    const { path } = await databasePath('obsolete-v16-task');
    const old = obsoleteV16Database(path);
    old.exec(`
      INSERT INTO workspaces (id,path,kind,created_at,updated_at)
      VALUES ('w','/schedule','DIRECTORY',1,1);
      INSERT INTO agent_sessions (id,workspace_id,runner,metadata)
      VALUES ('s','w','codex','{}');
      INSERT INTO scheduled_session_tasks
        (id,session_id,workspace_id,runner,owner_user_id,notify_user_id,
         objective,cron,timezone,enabled,revision,created_at,updated_at)
      VALUES ('t','s','w','codex',17,19,'Check','0 * * * *','UTC',1,1,1,1);
    `);
    expect(() =>
      migrate(
        old,
        NODE_SCHEMA_MIGRATIONS.filter(({ version }) => version <= 27)
      )
    ).toThrow('NODE_DATABASE_DOWNGRADE_UNSAFE');
    expect(
      old.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }]);
    expect(
      old.prepare('SELECT owner_user_id,notify_user_id FROM scheduled_session_tasks').get()
    ).toEqual({ owner_user_id: 17, notify_user_id: 19 });
    old.close();

    const restored = new NodeDatabase(path, 'node-a');
    try {
      expect(restored.getWorkspace('w')).toMatchObject({ path: '/schedule' });
      expect(
        restored.raw
          .prepare('SELECT owner_user_id,enabled,triggers FROM scheduled_session_tasks')
          .get()
      ).toEqual({ owner_user_id: 17, enabled: 0, triggers: '[]' });
      expect(restored.raw.prepare('SELECT id FROM automation_execution_receipts').all()).toEqual(
        []
      );
    } finally {
      restored.close();
    }
  });

  it('rejects a different v16 schema without modifying its ledger or columns', async () => {
    const { path } = await databasePath('unknown-v16');
    const old = obsoleteV16Database(path);
    old.exec('CREATE TABLE unknown_future (id INTEGER PRIMARY KEY) STRICT');
    old.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow('NODE_DATABASE_VERSION_UNSUPPORTED');
    const unchanged = new DatabaseSync(path, { readOnly: true });
    expect(
      unchanged.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }]);
    expect(
      (
        unchanged.prepare('PRAGMA table_info(scheduled_session_tasks)').all() as {
          name: string;
        }[]
      ).map((column) => column.name)
    ).toContain('notify_user_id');
    unchanged.close();
  });

  it('rebuilds every historical foreign-key table without losing business data or indexes', () => {
    const database = createV15Database();
    seedV15Relations(database);
    const before = relationSnapshot(database);

    migrate(database, [
      NODE_SCHEMA_MIGRATION_V14,
      NODE_SCHEMA_MIGRATION_V15,
      NODE_SCHEMA_MIGRATION_V16
    ]);
    expect(relationSnapshot(database)).toEqual(before);
    expect(foreignKeyList(database)).toEqual([]);
    expect(database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all()
    ).toEqual([
      { name: 'conversation_files_conversation_updated' },
      { name: 'conversation_template_publish_jobs_status' },
      { name: 'conversation_template_publish_jobs_template' },
      { name: 'conversation_template_versions_template_status' },
      { name: 'hosted_conversations_template' },
      { name: 'hosted_conversations_user_pin_activity' },
      { name: 'scheduled_session_occurrences_recent' },
      { name: 'scheduled_session_proposals_pending' },
      { name: 'scheduled_session_tasks_due' }
    ]);

    migrate(database, [
      NODE_SCHEMA_MIGRATION_V14,
      NODE_SCHEMA_MIGRATION_V15,
      NODE_SCHEMA_MIGRATION_V16
    ]);
    expect(relationSnapshot(database)).toEqual(before);
    expect(
      database.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }]);
    database.close();
  });

  it('upgrades an append-column terminal schema and preserves every terminal field', () => {
    const database = createV15Database();
    database.exec(`
      INSERT INTO workspaces (id,path,kind,git_summary,created_at,updated_at,preserve_git_config)
      VALUES ('terminal-workspace','/terminal-workspace','DIRECTORY',NULL,1,1,1);
      PRAGMA foreign_keys=OFF;
      ALTER TABLE terminal_sessions RENAME TO _legacy_terminal_sessions;
      CREATE TABLE terminal_sessions (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('RUNNING', 'EXITED', 'CLOSED')),
        exit_code INTEGER,
        rows INTEGER NOT NULL CHECK (rows > 0 AND rows <= 1000),
        cols INTEGER NOT NULL CHECK (cols > 0 AND cols <= 1000),
        latest_sequence INTEGER NOT NULL CHECK (latest_sequence >= 0),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL
      ) STRICT;
      INSERT INTO terminal_sessions
        (id,profile_id,state,exit_code,rows,cols,latest_sequence,created_at,updated_at,workspace_id)
      VALUES ('terminal-legacy','profile-legacy','EXITED',17,40,120,9,10,11,'terminal-workspace');
      DROP TABLE _legacy_terminal_sessions;
      PRAGMA foreign_keys=ON;
    `);

    migrate(database, [
      NODE_SCHEMA_MIGRATION_V14,
      NODE_SCHEMA_MIGRATION_V15,
      NODE_SCHEMA_MIGRATION_V16
    ]);
    expect(database.prepare('SELECT * FROM terminal_sessions').all()).toEqual([
      {
        id: 'terminal-legacy',
        workspace_id: 'terminal-workspace',
        profile_id: 'profile-legacy',
        state: 'EXITED',
        exit_code: 17,
        rows: 40,
        cols: 120,
        latest_sequence: 9,
        created_at: 10,
        updated_at: 11
      }
    ]);
    expect(
      (database.prepare('PRAGMA table_info(terminal_sessions)').all() as { name: string }[]).map(
        (column) => column.name
      )
    ).toEqual([
      'id',
      'workspace_id',
      'profile_id',
      'state',
      'exit_code',
      'rows',
      'cols',
      'latest_sequence',
      'created_at',
      'updated_at'
    ]);
    expect(foreignKeyList(database)).toEqual([]);
    database.close();
  });

  it('removes all empty obsolete tables while preserving the v15 ledger until v16 commits', () => {
    const database = createV15Database();
    for (const table of [
      'worktree_snapshots',
      'worktree_shares',
      'share_invitations',
      'share_participants',
      'share_sessions'
    ])
      database.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY) STRICT`);
    database.exec('CREATE INDEX worktree_shares_open_workspace_idx ON worktree_shares(id)');

    migrate(database, [
      NODE_SCHEMA_MIGRATION_V14,
      NODE_SCHEMA_MIGRATION_V15,
      NODE_SCHEMA_MIGRATION_V16
    ]);
    expect(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('worktree_snapshots','worktree_shares','share_invitations','share_participants','share_sessions')"
        )
        .all()
    ).toEqual([]);
    expect(foreignKeyList(database)).toEqual([]);
    database.close();
  });

  it('rejects a non-empty obsolete table without changing the source database', () => {
    const database = createV15Database();
    database.exec(
      "CREATE TABLE worktree_snapshots (id TEXT PRIMARY KEY) STRICT; INSERT INTO worktree_snapshots VALUES ('snapshot-1')"
    );

    expect(() =>
      migrate(database, [
        NODE_SCHEMA_MIGRATION_V14,
        NODE_SCHEMA_MIGRATION_V15,
        NODE_SCHEMA_MIGRATION_V16
      ])
    ).toThrow('NODE_DATABASE_OBSOLETE_TABLE_NOT_EMPTY:worktree_snapshots');
    expect(
      database.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }]);
    expect(database.prepare('SELECT * FROM worktree_snapshots').all()).toEqual([
      { id: 'snapshot-1' }
    ]);
    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name LIKE '_node_v16_%'").all()
    ).toEqual([]);
    database.close();
  });

  it('upgrades the missing agent_runs reference that previously blocked Workspace removal', () => {
    const database = createV15Database();
    database.exec(`
      INSERT INTO workspaces(id,path,kind,created_at,updated_at)
      VALUES ('legacy-workspace','/legacy-workspace','DIRECTORY',1,1);
      CREATE TABLE worktree_snapshots (
        id TEXT PRIMARY KEY,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL
      ) STRICT;
    `);
    expect(() =>
      database.prepare('DELETE FROM workspaces WHERE id=?').run('legacy-workspace')
    ).toThrow('no such table: main.agent_runs');
    migrate(database);
    expect(
      database.prepare("SELECT 1 FROM sqlite_master WHERE name='worktree_snapshots'").get()
    ).toBeUndefined();
    expect(
      database.prepare('DELETE FROM workspaces WHERE id=?').run('legacy-workspace').changes
    ).toBe(1);
    expect(foreignKeyList(database)).toEqual([]);
    database.close();
  });

  it('rejects and rolls back a future migration that attempts to introduce a foreign key', () => {
    const database = new NodeDatabase(':memory:', 'future-key');
    expect(() =>
      migrate(database.raw, [
        ...NODE_SCHEMA_MIGRATIONS,
        {
          version: NODE_SCHEMA_MIGRATIONS.at(-1)!.version + 1,
          sql: 'CREATE TABLE future_key (id TEXT PRIMARY KEY,workspace_id TEXT REFERENCES workspaces(id)) STRICT',
          assert: () => undefined
        }
      ])
    ).toThrow('NODE_DATABASE_SCHEMA_INVALID:foreign_keys:future_key');
    expect(
      database.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='future_key'").get()
    ).toBeUndefined();
    expect(
      database.raw.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 }
    ]);
    expect(foreignKeyList(database.raw)).toEqual([]);
    database.close();
  });

  it('checks Workspace parents without consulting retired automation bindings', () => {
    const database = new NodeDatabase(':memory:', 'parent-checks');
    expect(() =>
      database.saveNativeSessionMetadata({
        runner: 'codex',
        externalSessionId: 'missing',
        workspaceId: 'missing'
      })
    ).toThrow('WORKSPACE_NOT_FOUND');
    expect(() =>
      database.saveTerminalSession({
        id: 'missing',
        workspaceId: 'missing',
        profileId: 'shell',
        state: 'RUNNING',
        exitCode: null,
        rows: 24,
        cols: 80,
        latestSequence: 0,
        createdAt: 1,
        updatedAt: 1
      })
    ).toThrow('WORKSPACE_NOT_FOUND');
    const workspace = database.saveWorkspace({
      path: '/parent-check',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'scheduled',
      workspaceId: workspace.id
    });
    new ScheduledSessionStore(database.raw).create({
      sessionId: 'scheduled',
      workspaceId: workspace.id,
      runner: 'codex',
      ownerUserId: 1,
      objective: 'Check',
      name: 'Schedule',
      triggers: hourlyTriggers,
      timezone: 'UTC'
    });
    database.saveNativeSessionMetadata({
      runner: 'opencode',
      externalSessionId: 'scheduled',
      workspaceId: workspace.id
    });
    expect(database.listSessionRecords(workspace.id)).toMatchObject([
      { id: 'scheduled', runner: 'opencode' }
    ]);
    expect(new ScheduledSessionStore(database.raw).list(workspace.id).tasks).toMatchObject([
      { sessionId: 'scheduled', runner: 'codex' }
    ]);
    database.close();
  });

  it('rejects unknown tables, extra structure, extra indexes, triggers, and dangling relations before v16', () => {
    const cases = [
      {
        label: 'unknown table',
        setup: (database: DatabaseSync) =>
          database.exec('CREATE TABLE unknown_future (id INTEGER PRIMARY KEY) STRICT'),
        error: 'NODE_DATABASE_SCHEMA_INVALID:table:unknown_future'
      },
      {
        label: 'extra column',
        setup: (database: DatabaseSync) =>
          database.exec('ALTER TABLE scheduled_session_tasks ADD COLUMN future TEXT'),
        error: 'NODE_DATABASE_SCHEMA_INVALID:scheduled_session_tasks'
      },
      {
        label: 'extra index',
        setup: (database: DatabaseSync) =>
          database.exec('CREATE INDEX unexpected_workspace_index ON workspaces(path)'),
        error: 'NODE_DATABASE_SCHEMA_INVALID'
      },
      {
        label: 'trigger',
        setup: (database: DatabaseSync) =>
          database.exec(
            'CREATE TRIGGER unexpected_workspace_trigger AFTER INSERT ON workspaces BEGIN SELECT 1; END'
          ),
        error: 'NODE_DATABASE_SCHEMA_INVALID:triggers'
      },
      {
        label: 'dangling relation',
        setup: (database: DatabaseSync) => {
          database.exec('PRAGMA foreign_keys=OFF');
          database.exec(
            "INSERT INTO agent_sessions (id,workspace_id,runner,metadata) VALUES ('dangling','missing-workspace','codex','{}')"
          );
          database.exec('PRAGMA foreign_keys=ON');
        },
        error: 'NODE_DATABASE_SCHEMA_INVALID:foreign_keys'
      }
    ] as const;

    for (const testCase of cases) {
      const database = createV15Database();
      testCase.setup(database);
      expect(() =>
        migrate(database, [
          NODE_SCHEMA_MIGRATION_V14,
          NODE_SCHEMA_MIGRATION_V15,
          NODE_SCHEMA_MIGRATION_V16
        ])
      ).toThrow(testCase.error);
      expect(
        database.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
      ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }]);
      database.close();
    }
  });

  it('rolls back a failed v16 rebuild without changing data or the migration ledger', () => {
    const database = createV15Database();
    seedV15Relations(database);
    const before = relationSnapshot(database);
    const failingV16 = {
      ...NODE_SCHEMA_MIGRATION_V16,
      assert: () => {
        throw new Error('synthetic v16 failure');
      }
    };

    expect(() =>
      migrate(database, [NODE_SCHEMA_MIGRATION_V14, NODE_SCHEMA_MIGRATION_V15, failingV16])
    ).toThrow('synthetic v16 failure');
    expect(relationSnapshot(database)).toEqual(before);
    expect(
      database.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }, { version: 15 }]);
    expect(foreignKeyList(database).length).toBeGreaterThan(0);
    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name LIKE '_node_v16_%'").all()
    ).toEqual([]);
    database.close();
  });

  it('rejects a v14 database missing a scheduled task index', async () => {
    const { path } = await databasePath('schedule-index-missing');
    const first = new NodeDatabase(path, 'node-a');
    first.raw.exec('DROP INDEX scheduled_session_tasks_due');
    first.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow('NODE_DATABASE_SCHEMA_INVALID');
  });

  it('rejects databases older than the compatibility baseline or without a version record', async () => {
    const { path } = await databasePath('unsupported');
    const legacy = new DatabaseSync(path);
    legacy.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY) STRICT;');
    legacy.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow('NODE_DATABASE_VERSION_UNSUPPORTED');
  });

  it.each([1, 2, 3, 4])(
    'compacts a complete v%s-v12 ledger into the v13 baseline without changing application data',
    async (firstVersion) => {
      const { path } = await databasePath(`legacy-ledger-${firstVersion}`);
      const first = new DatabaseSync(path);
      migrate(first, []);
      const workspace = { id: 'legacy-workspace' };
      first
        .prepare(
          "INSERT INTO workspaces (id,path,kind,created_at,updated_at) VALUES (?, '/legacy-workspace', 'DIRECTORY', 1, 1)"
        )
        .run(workspace.id);
      first.prepare('DELETE FROM node_schema_migrations').run();
      for (let version = firstVersion; version <= 12; version++)
        first.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(version);
      first.close();

      const reopened = new NodeDatabase(path, 'node-a');
      expect(reopened.raw.prepare('SELECT version FROM node_schema_migrations').all()).toEqual([
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
        { version: 19 },
        { version: 20 },
        { version: 21 },
        { version: 22 },
        { version: 23 },
        { version: 24 },
        { version: 25 },
        { version: 26 },
        { version: 27 },
        { version: 28 },
        { version: 29 },
        { version: 30 },
        { version: 31 },
        { version: 32 }
      ]);
      expect(reopened.getWorkspace(workspace.id)).toMatchObject({ path: '/legacy-workspace' });
      reopened.close();
    }
  );

  it('upgrades the released v12 SQLite schema and preserves Workspace and Session records', async () => {
    const { path } = await databasePath('released-v12');
    const legacy = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    legacy.exec(
      await readFile(new URL('../fixtures/node-v12-schema.sql', import.meta.url), 'utf8')
    );
    for (let version = 4; version <= 12; version++)
      legacy.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(version);
    legacy
      .prepare(
        "INSERT INTO workspaces (id,path,kind,created_at,updated_at) VALUES ('w','/legacy','DIRECTORY',1,1)"
      )
      .run();
    legacy
      .prepare(
        "INSERT INTO agent_sessions (id,workspace_id,runner,metadata) VALUES ('session','w','codex','{}')"
      )
      .run();
    legacy.close();

    for (let reopen = 0; reopen < 2; reopen++) {
      const upgraded = new NodeDatabase(path, 'node-a');
      expect(upgraded.raw.prepare('SELECT version FROM node_schema_migrations').all()).toEqual([
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
        { version: 19 },
        { version: 20 },
        { version: 21 },
        { version: 22 },
        { version: 23 },
        { version: 24 },
        { version: 25 },
        { version: 26 },
        { version: 27 },
        { version: 28 },
        { version: 29 },
        { version: 30 },
        { version: 31 },
        { version: 32 }
      ]);
      expect(upgraded.getWorkspace('w')?.path).toBe('/legacy');
      expect(
        upgraded.raw.prepare("SELECT id,runner FROM agent_sessions WHERE id='session'").get()
      ).toEqual({
        id: 'session',
        runner: 'codex'
      });
      expect(upgraded.raw.prepare('PRAGMA integrity_check').get()).toEqual({
        integrity_check: 'ok'
      });
      expect(upgraded.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      upgraded.close();
    }
  });

  it('leaves the released v12 migration ledger intact when its schema is incomplete', async () => {
    const { path } = await databasePath('invalid-released-v12');
    const legacy = new DatabaseSync(path);
    legacy.exec(
      await readFile(new URL('../fixtures/node-v12-schema.sql', import.meta.url), 'utf8')
    );
    for (let version = 4; version <= 12; version++)
      legacy.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(version);
    legacy.exec('DROP INDEX hosted_conversations_template');
    legacy.close();

    expect(() => new NodeDatabase(path, 'node-a')).toThrow(
      'NODE_DATABASE_SCHEMA_INVALID:hosted_conversations_template'
    );
    const unchanged = new DatabaseSync(path);
    expect(
      unchanged.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual(Array.from({ length: 9 }, (_, index) => ({ version: index + 4 })));
    unchanged.close();
  });

  it('rejects a database with the correct version but an incomplete baseline schema', async () => {
    const { path } = await databasePath('invalid-baseline');
    const legacy = new DatabaseSync(path);
    legacy.exec(
      'CREATE TABLE node_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;'
    );
    legacy.prepare('INSERT INTO node_schema_migrations VALUES (13, 13)').run();
    legacy.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow(
      'NODE_DATABASE_SCHEMA_INVALID:agent_sessions'
    );
  });

  it('moves pinned sessions directly across multiple rows in one transaction', async () => {
    const database = await createDatabase('node-pin-move');
    const workspace = database.saveWorkspace({
      path: '/workspace',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    for (const id of ['three', 'two', 'one'])
      database.saveNativeSessionMetadata({
        runner: 'codex',
        externalSessionId: id,
        workspaceId: workspace.id,
        pinned: true
      });
    const order = () =>
      database.listSessionRecords(workspace.id).map((record) => [record.id, record.pinOrder]);
    database.movePinnedSession('one', 'down', { sessionId: 'three', position: 'after' });
    expect(order()).toEqual([
      ['two', 0],
      ['three', 1],
      ['one', 2]
    ]);
    database.movePinnedSession('one', 'up', { sessionId: 'two', position: 'before' });
    expect(order()).toEqual([
      ['one', 0],
      ['two', 1],
      ['three', 2]
    ]);
    expect(() =>
      database.movePinnedSession('one', 'down', { sessionId: 'missing', position: 'after' })
    ).toThrow('SESSION_PIN_MOVE_INVALID');
    expect(order()).toEqual([
      ['one', 0],
      ['two', 1],
      ['three', 2]
    ]);

    // A failed write must not leave the displaced rows half reordered.
    database.raw.exec(
      "CREATE TRIGGER fail_pin_move BEFORE UPDATE OF pin_order ON agent_sessions WHEN NEW.id = 'three' BEGIN SELECT RAISE(ABORT, 'blocked'); END"
    );
    expect(() =>
      database.movePinnedSession('one', 'down', { sessionId: 'three', position: 'after' })
    ).toThrow('blocked');
    expect(order()).toEqual([
      ['one', 0],
      ['two', 1],
      ['three', 2]
    ]);
  });

  it.each([
    ['one', 'three', 'before', ['two', 'one', 'three']],
    ['one', 'three', 'after', ['two', 'three', 'one']],
    ['three', 'one', 'before', ['three', 'one', 'two']],
    ['three', 'one', 'after', ['one', 'three', 'two']],
    ['one', 'two', 'before', ['one', 'two', 'three']],
    ['two', 'one', 'after', ['one', 'two', 'three']],
    ['one', 'one', 'before', ['one', 'two', 'three']]
  ] as const)(
    'inserts %s %s %s using persisted pin slots',
    async (source, target, position, expected) => {
      const database = await createDatabase('pin-insertion');
      const workspace = database.saveWorkspace({
        path: '/workspace',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      for (const id of ['three', 'two', 'one'])
        database.saveNativeSessionMetadata({
          runner: 'codex',
          externalSessionId: id,
          workspaceId: workspace.id,
          pinned: true
        });
      database.movePinnedSession(source, source === 'three' || source === 'two' ? 'up' : 'down', {
        sessionId: target,
        position
      });
      expect(
        database.listSessionRecords(workspace.id).map((record) => [record.id, record.pinOrder])
      ).toEqual(expected.map((id, index) => [id, index]));
    }
  );

  it('creates a record on the first local setting, keeps it after unpinning, and can swap pin order', async () => {
    const database = await createDatabase('node-a');
    const workspace = database.saveWorkspace({
      path: '/workspace',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    expect(database.listSessionRecords(workspace.id)).toEqual([]);

    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'thread-1',
      workspaceId: workspace.id,
      customTitle: 'Session one',
      pinned: true
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'thread-2',
      workspaceId: workspace.id,
      pinned: true
    });
    expect(
      database.listSessionRecords(workspace.id).map((record) => [record.id, record.pinOrder])
    ).toEqual([
      ['thread-2', 0],
      ['thread-1', 1]
    ]);

    database.movePinnedSession('thread-1', 'up');
    expect(
      database.listSessionRecords(workspace.id).map((record) => [record.id, record.pinOrder])
    ).toEqual([
      ['thread-1', 0],
      ['thread-2', 1]
    ]);
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'thread-2',
      workspaceId: workspace.id,
      pinned: false
    });
    expect(database.listSessionRecords(workspace.id)).toHaveLength(2);
    expect(
      database.getNativeSessionMetadata('codex', 'thread-2', workspace.id)?.pinOrder
    ).toBeNull();
    database.close();
  });

  it('removes Workspace resources but leaves retired automation rows untouched', () => {
    const database = new NodeDatabase(':memory:', 'node-workspace-removal');
    const workspaceA = database.saveWorkspace({
      id: 'workspace-a',
      path: '/workspace-a',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const workspaceB = database.saveWorkspace({
      id: 'workspace-b',
      path: '/workspace-b',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'session-a',
      workspaceId: workspaceA.id
    });
    database.saveNativeSessionMetadata({
      runner: 'opencode',
      externalSessionId: 'session-b',
      workspaceId: workspaceB.id
    });
    const store = new ScheduledSessionStore(database.raw);
    const taskA = store.create({
      sessionId: 'session-a',
      workspaceId: workspaceA.id,
      runner: 'codex',
      ownerUserId: 1,
      objective: 'Workspace A task',
      name: 'Schedule',
      triggers: hourlyTriggers,
      timezone: 'UTC'
    });
    const taskB = store.create({
      sessionId: 'session-b',
      workspaceId: workspaceB.id,
      runner: 'opencode',
      ownerUserId: 1,
      objective: 'Workspace B task',
      name: 'Schedule',
      triggers: hourlyTriggers,
      timezone: 'UTC'
    });
    store.claim(taskA.id, taskA.nextRunAt!, taskA.revision);
    store.propose(taskA, 2, { objective: 'Workspace A proposal' });
    store.claim(taskB.id, taskB.nextRunAt!, taskB.revision);
    database.saveTerminalSession({
      id: 'terminal-a',
      workspaceId: workspaceA.id,
      profileId: 'profile-a',
      state: 'EXITED',
      exitCode: 0,
      rows: 24,
      cols: 80,
      latestSequence: 4,
      createdAt: 1,
      updatedAt: 1
    });
    database.saveTerminalSession({
      id: 'terminal-b',
      workspaceId: workspaceB.id,
      profileId: 'profile-b',
      state: 'EXITED',
      exitCode: 0,
      rows: 24,
      cols: 80,
      latestSequence: 5,
      createdAt: 1,
      updatedAt: 1
    });
    const entry = {
      id: 'workspace-entry',
      sourceId: 'official',
      scope: 'ENTERPRISE',
      serverName: 'example/workspace',
      displayName: 'Workspace MCP',
      description: 'Test MCP',
      version: '1.0.0',
      featured: false,
      tags: ['test'] as string[],
      runtime: { transport: 'STDIO', command: 'npx', args: [] as string[] },
      createdAt: 1,
      updatedAt: 1
    } as const;
    database.saveMcpInstallation({
      targetKind: 'NODE',
      entry,
      enabled: true,
      configuration: {}
    });
    database.saveMcpInstallation({
      targetKind: 'WORKSPACE',
      targetId: workspaceA.id,
      entry,
      enabled: true,
      configuration: {}
    });
    database.saveMcpInstallation({
      targetKind: 'WORKSPACE',
      targetId: workspaceB.id,
      entry: { ...entry, id: 'workspace-entry-b', serverName: 'example/workspace-b' },
      enabled: true,
      configuration: {}
    });

    database.raw.exec(`CREATE TRIGGER fail_workspace_delete BEFORE DELETE ON workspaces
      BEGIN SELECT RAISE(ABORT,'synthetic Workspace deletion failure'); END`);
    expect(() => database.removeWorkspace(workspaceA.id)).toThrow(
      'synthetic Workspace deletion failure'
    );
    expect(database.getWorkspace(workspaceA.id)).toBeDefined();
    expect(database.getNativeSessionMetadata('codex', 'session-a', workspaceA.id)).toBeDefined();
    expect(store.getById(taskA.id)).toBeDefined();
    expect(store.recent(taskA.id)).toHaveLength(1);
    expect(store.pendingProposals(taskA.id)).toHaveLength(1);
    expect(database.getTerminalSession('terminal-a')).toMatchObject({ workspaceId: workspaceA.id });
    expect(database.listMcpInstallations('WORKSPACE', workspaceA.id)).toHaveLength(1);
    database.raw.exec('DROP TRIGGER fail_workspace_delete');
    expect(database.removeWorkspace(workspaceA.id)).toMatchObject({ id: workspaceA.id });
    expect(database.getWorkspace(workspaceA.id)).toBeUndefined();
    expect(database.getWorkspace(workspaceB.id)).toBeDefined();
    expect(database.getNativeSessionMetadata('codex', 'session-a', workspaceA.id)).toBeUndefined();
    expect(database.getNativeSessionMetadata('opencode', 'session-b', workspaceB.id)).toBeDefined();
    expect(store.getById(taskA.id)).toBeDefined();
    expect(store.recent(taskA.id)).toHaveLength(1);
    expect(store.pendingProposals(taskA.id)).toHaveLength(1);
    expect(store.getById(taskB.id)).toBeDefined();
    expect(database.getTerminalSession('terminal-a')).toMatchObject({ workspaceId: null });
    expect(database.getTerminalSession('terminal-b')).toMatchObject({ workspaceId: workspaceB.id });
    expect(database.listMcpInstallations('WORKSPACE', workspaceA.id)).toEqual([]);
    expect(database.listMcpInstallations('WORKSPACE', workspaceB.id)).toHaveLength(1);
    expect(database.listMcpInstallations('NODE')).toHaveLength(1);
    database.close();
  });

  it('deletes a Session without changing retired automation rows', () => {
    const database = new NodeDatabase(':memory:', 'node-session-removal');
    const workspace = database.saveWorkspace({
      id: 'workspace-session-removal',
      path: '/workspace-session-removal',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'session-remove-a',
      workspaceId: workspace.id
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'session-remove-b',
      workspaceId: workspace.id
    });
    const store = new ScheduledSessionStore(database.raw);
    const taskA = store.create({
      sessionId: 'session-remove-a',
      workspaceId: workspace.id,
      runner: 'codex',
      ownerUserId: 1,
      objective: 'Remove A',
      name: 'Schedule',
      triggers: hourlyTriggers,
      timezone: 'UTC'
    });
    const taskB = store.create({
      sessionId: 'session-remove-b',
      workspaceId: workspace.id,
      runner: 'codex',
      ownerUserId: 1,
      objective: 'Keep B',
      name: 'Schedule',
      triggers: hourlyTriggers,
      timezone: 'UTC'
    });
    store.claim(taskA.id, taskA.nextRunAt!, taskA.revision);
    store.propose(taskA, 2, { objective: 'Remove A proposal' });

    expect(database.deleteSessionRecord('session-remove-a')).toEqual({ removed: true });
    expect(database.deleteSessionRecord('session-remove-a')).toEqual({ removed: false });
    expect(store.getById(taskA.id)).toMatchObject({
      sessionId: 'session-remove-a',
      enabled: true,
      nextRunAt: taskA.nextRunAt! + 3_600_000
    });
    expect(store.recent(taskA.id)).toHaveLength(1);
    expect(store.pendingProposals(taskA.id)).toHaveLength(1);
    expect(store.getById(taskB.id)).toBeDefined();
    expect(
      database.getNativeSessionMetadata('codex', 'session-remove-b', workspace.id)
    ).toBeDefined();
    database.close();
  });

  it('rejects unsupported migration histories without applying migrations', async () => {
    for (const versions of [
      [99],
      [13, 15],
      Array.from({ length: 8 }, (_, index) => index + 4),
      Array.from({ length: 8 }, (_, index) => index + 5),
      [4, 5, 7, 8, 9, 10, 11, 12]
    ]) {
      const { path } = await databasePath(`history-${versions.join('-')}`);
      const database = new NodeDatabase(path, 'node-a');
      database.raw.prepare('DELETE FROM node_schema_migrations').run();
      for (const version of versions)
        database.raw.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(version);
      database.close();
      expect(() => new NodeDatabase(path, 'node-a')).toThrow(
        versions[0] === 13
          ? 'NODE_DATABASE_MIGRATION_HISTORY_INVALID'
          : 'NODE_DATABASE_VERSION_UNSUPPORTED'
      );
    }
  }, 20_000);

  it('rejects a baseline whose current schema is missing a required index', async () => {
    const { path } = await databasePath('missing-index');
    const database = new NodeDatabase(path, 'node-a');
    database.raw.exec('DROP INDEX hosted_conversations_template');
    database.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow(
      'NODE_DATABASE_SCHEMA_INVALID:hosted_conversations_template'
    );
  });

  it('rejects a v13 table with intact columns but a narrower Runner constraint', async () => {
    const { path } = await databasePath('invalid-runner-constraint');
    const original = new DatabaseSync(path);
    migrate(original, []);
    original.exec(`DROP TABLE runner_defaults;
      CREATE TABLE runner_defaults (
        runner TEXT PRIMARY KEY CHECK (runner IN ('mar-agent')),
        model TEXT NOT NULL, effort TEXT NOT NULL, access TEXT NOT NULL
      ) STRICT;`);
    original.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow(
      'NODE_DATABASE_SCHEMA_INVALID:runner_defaults:runner'
    );
  });

  it('adds the terminal notification default without a separate recipient column at v15', () => {
    const database = new DatabaseSync(':memory:');
    migrate(database, [NODE_SCHEMA_MIGRATION_V14]);
    database.exec(`
      INSERT INTO workspaces (id,path,kind,created_at,updated_at)
      VALUES ('w','/schedule','DIRECTORY',1,1);
      INSERT INTO agent_sessions (id,workspace_id,runner,metadata)
      VALUES ('s','w','codex','{}');
      INSERT INTO scheduled_session_tasks
        (id,session_id,workspace_id,runner,owner_user_id,objective,cron,timezone,enabled,revision,created_at,updated_at)
      VALUES ('t','s','w','codex',17,'Check','0 * * * *','UTC',1,1,1,1);
    `);
    migrate(database, [NODE_SCHEMA_MIGRATION_V14, NODE_SCHEMA_MIGRATION_V15]);
    migrate(database, [NODE_SCHEMA_MIGRATION_V14, NODE_SCHEMA_MIGRATION_V15]);
    expect(
      database.prepare('SELECT owner_user_id,notify_on_terminal FROM scheduled_session_tasks').get()
    ).toEqual({ owner_user_id: 17, notify_on_terminal: 0 });
    expect(
      (
        database.prepare('PRAGMA table_info(scheduled_session_tasks)').all() as { name: string }[]
      ).map((column) => column.name)
    ).not.toContain('notify_user_id');
    database.close();
  });

  it('rejects a development database with the discarded recipient column', async () => {
    const { path } = await databasePath('obsolete-recipient');
    const database = new NodeDatabase(path, 'node-a');
    database.raw.exec('ALTER TABLE scheduled_session_tasks ADD COLUMN notify_user_id INTEGER;');
    database.close();
    expect(() => new NodeDatabase(path, 'node-a')).toThrow('NODE_DATABASE_SCHEMA_INVALID');
  });

  it('keeps the demo outside the production catalog and supports transactional v14 migration', () => {
    expect(NODE_SCHEMA_MIGRATIONS).not.toContain(NODE_SCHEMA_MIGRATION_DEMO);
    const database = new DatabaseSync(':memory:');
    migrate(database, []);
    const v14 = {
      version: 14,
      sql: 'CREATE TABLE future_example (id INTEGER PRIMARY KEY) STRICT;',
      assert: (raw: DatabaseSync) => {
        if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE name='future_example'").get())
          throw new Error('NODE_DATABASE_SCHEMA_INVALID:future_example');
      }
    };
    expect(() =>
      migrate(database, [
        {
          ...v14,
          assert: () => {
            throw new Error('synthetic failure');
          }
        }
      ])
    ).toThrow('synthetic failure');
    expect(database.prepare('SELECT version FROM node_schema_migrations').all()).toEqual([
      { version: 13 }
    ]);
    expect(
      database.prepare("SELECT 1 FROM sqlite_master WHERE name='future_example'").get()
    ).toBeUndefined();
    migrate(database, [v14]);
    migrate(database, [v14]);
    expect(
      database.prepare('SELECT version FROM node_schema_migrations ORDER BY version').all()
    ).toEqual([{ version: 13 }, { version: 14 }]);
    expect(() => migrate(database, [{ ...v14, version: 15 }])).toThrow(
      'NODE_DATABASE_MIGRATION_CATALOG_INVALID'
    );
    database.prepare('UPDATE node_schema_migrations SET version=15 WHERE version=14').run();
    expect(() => migrate(database, [v14, { ...v14, version: 15, sql: 'SELECT 1;' }])).toThrow(
      'NODE_DATABASE_MIGRATION_HISTORY_INVALID'
    );
    database.close();
  });
});

async function databasePath(label: string): Promise<{ path: string }> {
  const directory = await mkdtemp(join(tmpdir(), `mar-node-${label}-`));
  directories.push(directory);
  return { path: join(directory, 'node-runtime.sqlite') };
}

async function createDatabase(nodeId: string): Promise<NodeDatabase> {
  const { path } = await databasePath('records');
  return new NodeDatabase(path, nodeId);
}

function createV15Database(): DatabaseSync {
  const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  migrate(database, [NODE_SCHEMA_MIGRATION_V14, NODE_SCHEMA_MIGRATION_V15]);
  return database;
}

function seedV15Relations(database: DatabaseSync): void {
  database.exec(`
    INSERT INTO workspaces (id,path,kind,git_summary,created_at,updated_at,preserve_git_config)
    VALUES ('workspace-1','/workspace-1','DIRECTORY',NULL,1,1,1),
           ('workspace-2','/workspace-2','DIRECTORY',NULL,1,1,1);
    INSERT INTO agent_sessions (id,workspace_id,runner,pin_order,metadata)
    VALUES ('session-1','workspace-1','codex',NULL,'{}'),
           ('session-2','workspace-2','opencode',NULL,'{}');
    INSERT INTO conversation_template_versions
      (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
       manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,published_at,
       reference_count,mcp_config_hash)
    VALUES ('version-1','template-1',1,1,'AVAILABLE','version_1','{}','${'a'.repeat(64)}',
            '${'b'.repeat(64)}',0,0,1,7,1,1,'${'c'.repeat(64)}');
    INSERT INTO conversation_template_publish_jobs
      (id,template_id,draft_revision,stage,status,version_id,error_code,error_summary,
       requested_by_user_id,draft,created_at,updated_at)
    VALUES ('publish-1','template-1',1,'REGISTERED','SUCCEEDED','version-1',NULL,NULL,7,'{}',1,1);
    INSERT INTO hosted_conversations
      (id,user_storage_key,conversation_storage_key,client_request_id,node_id,session_id,
       template_id,template_name,active_version_id,title,status,model_id,template_deleted,
       used_bytes,max_bytes,created_at,updated_at,last_activity_at,pinned_at,title_source)
    VALUES ('conversation-1','user-1','conversation_1',NULL,'node-1','hosted-session-1',
            'template-1','Template','version-1','Title','ACTIVE','model-1',0,4,1000,1,1,1,NULL,'CUSTOM');
    INSERT INTO conversation_files
      (id,conversation_id,category,relative_path,display_name,mime_type,size,source,turn_id,item_id,created_at,updated_at)
    VALUES ('file-1','conversation-1','OUTPUT','result.txt','result.txt','text/plain',4,'AGENT',NULL,NULL,1,1);
    INSERT INTO hosted_conversation_messages
      (conversation_id,client_message_id,run_id,status,created_at,updated_at,user_text_present)
    VALUES ('conversation-1','message-1','run-1','SUCCEEDED',1,1,1);
    INSERT INTO scheduled_session_tasks
      (id,session_id,workspace_id,runner,owner_user_id,objective,cron,timezone,enabled,revision,
       next_run_at,created_at,updated_at,notify_on_terminal)
    VALUES ('task-1','session-1','workspace-1','codex',7,'Inspect','0 * * * *','UTC',1,2,3600,1,1,1);
    INSERT INTO scheduled_session_occurrences
      (id,task_id,due_at,status,code,run_id,created_at,updated_at)
    VALUES ('occurrence-1','task-1',3600,'SUCCEEDED','DONE','run-1',1,1);
    INSERT INTO scheduled_session_proposals
      (id,task_id,proposed_by_user_id,base_revision,objective,cron,timezone,status,created_at,resolved_at)
    VALUES ('proposal-1','task-1',8,2,'Inspect later',NULL,NULL,'PENDING',1,NULL);
    INSERT INTO terminal_sessions
      (id,workspace_id,profile_id,state,exit_code,rows,cols,latest_sequence,created_at,updated_at)
    VALUES ('terminal-1','workspace-1','profile-1','EXITED',0,24,80,3,1,1);
    INSERT INTO mcp_installations
      (target_kind,target_id,catalog_entry_id,server_name,display_name,version,enabled,runtime,configuration,installed_at)
    VALUES ('WORKSPACE','workspace-1','entry-1','server-1','Server 1','1.0.0',1,
            '{"transport":"STDIO","command":"npx","args":[]}','{}',1);
  `);
}

function relationSnapshot(database: DatabaseSync): Record<string, unknown> {
  return {
    workspaces: database.prepare('SELECT * FROM workspaces ORDER BY id').all(),
    sessions: database.prepare('SELECT * FROM agent_sessions ORDER BY id').all(),
    versions: database.prepare('SELECT * FROM conversation_template_versions ORDER BY id').all(),
    publishJobs: database
      .prepare('SELECT * FROM conversation_template_publish_jobs ORDER BY id')
      .all(),
    conversations: database.prepare('SELECT * FROM hosted_conversations ORDER BY id').all(),
    files: database.prepare('SELECT * FROM conversation_files ORDER BY id').all(),
    messages: database
      .prepare(
        'SELECT * FROM hosted_conversation_messages ORDER BY conversation_id, client_message_id'
      )
      .all(),
    tasks: database.prepare('SELECT * FROM scheduled_session_tasks ORDER BY id').all(),
    occurrences: database.prepare('SELECT * FROM scheduled_session_occurrences ORDER BY id').all(),
    proposals: database.prepare('SELECT * FROM scheduled_session_proposals ORDER BY id').all(),
    terminals: database.prepare('SELECT * FROM terminal_sessions ORDER BY id').all(),
    mcp: database
      .prepare('SELECT * FROM mcp_installations ORDER BY target_kind, target_id, server_name')
      .all()
  };
}

function foreignKeyList(database: DatabaseSync): readonly unknown[] {
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as { name: string }[];
  return tables.flatMap(({ name }) =>
    database.prepare(`PRAGMA foreign_key_list("${name.replaceAll('"', '""')}")`).all()
  );
}

function obsoleteV16Database(path: string): DatabaseSync {
  const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  database.exec(
    `${NODE_SCHEMA_V13}
     ${NODE_SCHEMA_MIGRATION_V14.sql}
     ALTER TABLE scheduled_session_tasks
     ADD COLUMN notify_user_id INTEGER NOT NULL DEFAULT 1 CHECK (notify_user_id > 0);
     ${NODE_SCHEMA_MIGRATION_V15.sql}`
  );
  database.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(13);
  database.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(14);
  database.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(15);
  database.prepare('INSERT INTO node_schema_migrations VALUES (?, 1)').run(16);
  return database;
}
