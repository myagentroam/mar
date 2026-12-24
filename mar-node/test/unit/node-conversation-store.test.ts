import { ConversationFileView } from '../../src/hosting/conversation-file-page.js';
import { conversationBrowserKey } from '@myagentroam/protocol';
import { BrowserBookmarks } from '../../src/browser/browser-bookmarks.js';
import { readMemoryPage } from '../../src/runner/mar-agent/memory-tools.js';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeDatabase } from '../../src/database.js';
import { ConversationStore } from '../../src/hosting/conversation-store.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

describe('Node hosted conversation store', () => {
  it('retains the physical temporary directory and conversation storage hash salt', async () => {
    const directory = await temporaryDirectory('stable-storage-paths');
    const database = new NodeDatabase(join(directory, 'node-runtime.sqlite'), 'node-1');
    const store = new ConversationStore({
      dataDirectory: join(directory, 'data'),
      rootDirectory: join(directory, 'data', 'hosted-conversations'),
      nodeId: 'node-1',
      database
    });

    expect(store.temporaryRootDirectory).toBe(join(tmpdir(), 'myagentroam-hosted-conversations'));
    expect(store.conversationStorageKey('conversation-1')).toBe(
      `conversation_${createHash('sha256')
        .update('myagentroam-hosted-conversation\0node-1\0conversation-1')
        .digest('base64url')}`
    );
    database.close();
  });

  it('binds the template limit before session creation, restores it on failure and rechecks on recovery', async () => {
    const apply = vi.fn(async (_user: string, _key: string, _bytes: number) => {});
    const fixture = await storeFixture('node-1', undefined, { check: async () => {}, apply });
    seedVersion(fixture.database);
    const { conversation, prepared } = await createActiveConversation(fixture, 'quota');
    const { userStorageKey, conversationStorageKey } = prepared;
    expect(apply).toHaveBeenCalledWith(userStorageKey, conversationStorageKey, 1_000_000);
    const next = { ...conversation, quota: { usedBytes: 0, maxBytes: 2_000_000 } };
    await expect(
      fixture.store.saveConversation({ ...next, activeVersionId: 'missing' })
    ).rejects.toThrow();
    expect(apply.mock.calls.slice(-2).map((call) => call[2])).toEqual([2_000_000, 1_000_000]);
    await fixture.store.saveConversation(next);
    apply.mockClear();
    const sparse = join(prepared.paths.filesDirectory, 'sparse.bin');
    await writeFile(sparse, 'ok');
    await truncate(sparse, 4_000_000);
    await fixture.store.rebuildConversationIndex();
    expect(apply).toHaveBeenCalledWith(userStorageKey, conversationStorageKey, 2_000_000);
    expect(fixture.store.publishedFiles(42, 'quota')).toEqual([]);
    expect(
      (await fixture.store.filePage(42, { conversationId: 'quota', path: '' })).files
    ).toMatchObject([{ relativePath: 'sparse.bin', size: 4_000_000 }]);
    apply.mockRejectedValueOnce(new Error('CONVERSATION_QUOTA_EXCEEDED'));
    await expect(fixture.store.saveConversation(conversation)).rejects.toThrow(
      'CONVERSATION_QUOTA_EXCEEDED'
    );
    expect(fixture.store.requireConversation(42, 'quota').quota.maxBytes).toBe(2_000_000);
    apply.mockRejectedValueOnce(new Error('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE'));
    await expect(
      fixture.store.prepareConversationEnvironment(42, 'blocked', 1000000)
    ).rejects.toThrow('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
    await expect(fixture.store.rebuildConversationIndex()).resolves.toHaveLength(1);
    await rm(prepared.paths.conversationDirectory, { recursive: true });
    await expect(fixture.store.rebuildConversationIndex()).rejects.toThrow(
      'CONVERSATION_STORAGE_INVALID'
    );
    expect(fixture.store.requireConversation(42, 'quota').id).toBe('quota');
    fixture.database.close();
  });

  it('rolls back the manifest, quota and staged deletion if SQLite cannot start a write', async () => {
    const apply = vi.fn(async (_user: string, _key: string, _bytes: number) => {});
    const fixture = await storeFixture('node-1', undefined, { check: async () => {}, apply });
    seedVersion(fixture.database);
    const { conversation, prepared } = await createActiveConversation(fixture, 'busy');
    const db = fixture.database.raw;
    // Hold an outer transaction: BEGIN must fail without rolling back its caller.
    db.exec('BEGIN');
    try {
      await expect(
        fixture.store.saveConversation({
          ...conversation,
          quota: { usedBytes: 0, maxBytes: 2_000_000 }
        })
      ).rejects.toThrow();
      expect(apply.mock.calls.map((call) => call[2])).toEqual([1_000_000, 2_000_000, 1_000_000]);
      expect(JSON.parse(await readFile(prepared.paths.manifestPath, 'utf8')).quota.maxBytes).toBe(
        1_000_000
      );
      await expect(fixture.store.permanentDeleteConversation(conversation.id)).rejects.toThrow();
      expect(await readdir(fixture.store.garbageDirectory)).toEqual([]);
      expect(JSON.parse(await readFile(prepared.paths.manifestPath, 'utf8')).id).toBe(
        conversation.id
      );
    } finally {
      db.exec('ROLLBACK');
      fixture.database.close();
    }
  });

  it('recovers an interrupted quota setup without losing a committed conversation', async () => {
    const fixture = await storeFixture('node-1', undefined, {
      check: async () => {},
      apply: async () => {}
    });
    seedVersion(fixture.database);
    const { conversation, prepared } = await createActiveConversation(fixture, 'kept');
    await writeFile(join(prepared.paths.conversationDirectory, '.creating'), '');
    fixture.database.raw
      .prepare('DELETE FROM hosted_conversations WHERE id=?')
      .run(conversation.id);
    const pending = await fixture.store.prepareConversationEnvironment(42, 'pending', 1_000_000);
    await writeFile(join(pending.paths.homeDirectory, 'partial'), 'unfinished');
    await fixture.store.initialize();
    await expect(fixture.store.rebuildConversationIndex()).resolves.toMatchObject([
      { id: conversation.id }
    ]);
    await expect(readdir(pending.paths.conversationDirectory)).rejects.toMatchObject({
      code: 'ENOENT'
    });
    await rm(prepared.paths.manifestPath);
    await expect(fixture.store.rebuildConversationIndex()).rejects.toThrow(
      'CONVERSATION_STORAGE_INVALID'
    );
    expect(await readdir(prepared.paths.conversationDirectory)).toContain('home');
    fixture.database.close();
  });

  it('provisions a missing sandbox home on recovery without resetting its contents', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared } = await createActiveConversation(fixture, 'upgrade-home');
    const { sandboxHomeDirectory, homeDirectory } = prepared.paths;
    await rm(sandboxHomeDirectory, { recursive: true });
    await fixture.store.rebuildConversationIndex();
    await writeFile(join(sandboxHomeDirectory, 'config'), 'saved');
    await fixture.store.rebuildConversationIndex();
    expect(await readFile(join(sandboxHomeDirectory, 'config'), 'utf8')).toBe('saved');
    expect(await readdir(homeDirectory)).not.toContain('config');
    fixture.database.close();
  });

  it('merges legacy files once, preserving preferences and both sides of a name collision', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(fixture, 'upgrade-files');
    const { dataDirectory, filesDirectory } = prepared.paths;
    const inbox = join(dataDirectory, 'inbox'),
      output = join(dataDirectory, 'output');
    await rename(filesDirectory, inbox);
    await mkdir(output);
    await writeFile(join(inbox, 'AGENTS.md'), 'Use clear examples');
    await writeFile(join(inbox, 'doc.txt'), 'input');
    await writeFile(join(output, 'doc.txt'), 'delivery');
    await writeFile(join(output, 'other.txt'), 'other');
    await writeFile(join(output, 'AGENTS.md'), 'not preferences');
    await fixture.store.rebuildConversationIndex();
    await fixture.store.rebuildConversationIndex();
    expect(await readFile(join(filesDirectory, 'AGENTS.md'), 'utf8')).toBe('Use clear examples');
    expect(await readFile(join(filesDirectory, 'doc.txt'), 'utf8')).toBe('input');
    expect(await readFile(join(filesDirectory, 'previous-output', 'AGENTS.md'), 'utf8')).toBe(
      'not preferences'
    );
    expect(await readFile(join(filesDirectory, 'previous-output', 'doc.txt'), 'utf8')).toBe(
      'delivery'
    );
    expect(
      [
        ...(
          await fixture.store.filePage(42, {
            conversationId: conversation.id,
            path: '',
            refresh: true
          })
        ).files,
        ...(
          await fixture.store.filePage(42, {
            conversationId: conversation.id,
            path: 'previous-output'
          })
        ).files
      ]
        .map((f) => f.relativePath)
        .sort()
    ).toEqual(['doc.txt', 'other.txt', 'previous-output/AGENTS.md', 'previous-output/doc.txt']);
    fixture.database.close();
  });

  it('restores a staged conversation after interruption before delete commit and removes committed garbage', async () => {
    const fixture = await storeFixture('node-1', undefined, {
      check: async () => {},
      apply: async () => {}
    });
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(fixture, 'recover-delete');
    const dir = prepared.paths.conversationDirectory;
    const staged = join(
      fixture.store.garbageDirectory,
      `${conversation.conversationStorageKey}-b43d3d8c-7ec1-43a4-afa7-ccb4422060c7`
    );
    await writeFile(join(prepared.paths.filesDirectory, 'kept.txt'), 'kept');
    await rename(dir, staged);
    await fixture.store.initialize();
    expect(await readFile(join(prepared.paths.filesDirectory, 'kept.txt'), 'utf8')).toBe('kept');
    await expect(fixture.store.rebuildConversationIndex()).resolves.toHaveLength(1);
    const bookmarks = new BrowserBookmarks(fixture.database.raw, {
      userId: 1,
      workspaceId: conversationBrowserKey(conversation.id, conversation.templateId)
    });
    bookmarks.add('https://example.test/', 'Example');
    await fixture.store.permanentDeleteConversation(conversation.id);
    expect(bookmarks.list()).toEqual([]);
    await mkdir(staged);
    await fixture.store.initialize();
    expect(await readdir(fixture.store.garbageDirectory)).toEqual([]);
    fixture.database.close();
  });

  it('keeps bookmarks through a template switch and removes only the bookmarks of the deleted conversation', async () => {
    const fixture = await storeFixture('node-1', undefined, {
      check: async () => {},
      apply: async () => {}
    });
    try {
      seedVersion(fixture.database);
      seedVersion(fixture.database, 'version-2', 'template_version_0002', 2, 'template-2');
      const { conversation } = await createActiveConversation(fixture, 'chat');
      const { conversation: other } = await createActiveConversation(fixture, 'chat-2');
      const bookmarks = (chat: typeof conversation) =>
        new BrowserBookmarks(fixture.database.raw, {
          userId: 42,
          workspaceId: conversationBrowserKey(chat.id, chat.templateId)
        });
      const url = 'https://example.test/';
      bookmarks(conversation).add(url, 'First');
      bookmarks(other).add(url, 'Other');
      const switched = await fixture.store.updateConversation(conversation.id, (current) => ({
        ...current,
        templateId: 'template-2',
        activeVersionId: 'version-2',
        updatedAt: 2000
      }));
      expect(bookmarks(switched).list()).toMatchObject([{ title: 'First' }]);
      bookmarks(switched).add(url + 'second', 'Second');
      await fixture.store.permanentDeleteConversation(switched.id);
      expect(bookmarks(conversation).list()).toEqual([]);
      expect(bookmarks(switched).list()).toEqual([]);
      expect(bookmarks(other).list()).toMatchObject([{ title: 'Other' }]);
    } finally {
      fixture.database.close();
    }
  });

  it('cleans only abandoned legacy staging names once and preserves committed uploads', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { conversation, prepared } = await createActiveConversation(fixture, 'legacy-upload');
    const inbox = prepared.paths.filesDirectory;
    await writeFile(join(inbox, '.done.upload'), 'done');
    await writeFile(join(inbox, '.pending.upload'), 'partial');
    fixture.database.raw
      .prepare('INSERT INTO conversation_inbox_recovery VALUES (?,?)')
      .run(conversation.id, JSON.stringify(['.done.upload']));
    await fixture.store.rebuildConversationIndex();
    expect(await readdir(inbox)).toEqual(['.done.upload']);
    await writeFile(join(inbox, '.new.upload'), 'new');
    await fixture.store.rebuildConversationIndex();
    expect(
      (await fixture.store.filePage(42, { conversationId: conversation.id, path: '' })).files
        .map((f) => f.relativePath)
        .sort()
    ).toEqual(['.done.upload', '.new.upload']);
    fixture.database.close();
  });

  it('orders related files by last update then relative path instead of opaque file ID', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(
      fixture,
      'conversation-file-order'
    );
    const reportsDirectory = join(prepared.paths.filesDirectory, 'reports');
    const newestPath = join(prepared.paths.filesDirectory, 'newest.txt');
    const alphaPath = join(reportsDirectory, 'alpha.txt');
    const betaPath = join(reportsDirectory, 'beta.txt');
    const zetaPath = join(prepared.paths.filesDirectory, 'zeta.txt');
    await mkdir(reportsDirectory, { recursive: true });
    await Promise.all(
      [newestPath, alphaPath, betaPath, zetaPath].map((path) => writeFile(path, path))
    );
    const tiedAt = new Date('2030-01-01T00:00:00.000Z');
    const newestAt = new Date('2030-01-02T00:00:00.000Z');
    await Promise.all([
      utimes(newestPath, newestAt, newestAt),
      utimes(alphaPath, tiedAt, tiedAt),
      utimes(betaPath, tiedAt, tiedAt),
      utimes(zetaPath, tiedAt, tiedAt)
    ]);
    await fixture.store.filePage(42, { conversationId: conversation.id, path: '', refresh: true });
    await fixture.store.filePage(42, { conversationId: conversation.id, path: 'reports' });
    expect(
      fixture.database.raw
        .prepare("SELECT name FROM sqlite_master WHERE name='conversation_files'")
        .get()
    ).toBeUndefined();
    expect(
      fixture.store.publishedFiles(42, conversation.id).map((file) => file.relativePath)
    ).toEqual(['newest.txt', 'reports/alpha.txt', 'reports/beta.txt', 'zeta.txt']);
    fixture.database.close();
  });

  it('permanently removes the legacy recovery directory before rebuilding active manifests', async () => {
    const directory = await temporaryDirectory('legacy-recovery');
    const dataDirectory = join(directory, 'data');
    const rootDirectory = join(dataDirectory, 'hosted');
    const legacyDirectory = join(
      rootDirectory,
      'recoverable-deleted',
      'user_legacy',
      'conversation_legacy'
    );
    await mkdir(legacyDirectory, { recursive: true });
    await writeFile(join(legacyDirectory, 'history.jsonl'), 'legacy');
    const database = new NodeDatabase(join(directory, 'node-runtime.sqlite'), 'node-1');
    const store = new ConversationStore({
      dataDirectory,
      rootDirectory,
      nodeId: 'node-1',
      database
    });

    await store.initialize();

    await expect(readdir(join(rootDirectory, 'recoverable-deleted'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    database.close();
  });

  it('normalizes legacy directory fields in stored manifests without importing directory state', async () => {
    const fixture = await storeFixture();
    const keyForAlice = fixture.store.userStorageKey(42);
    expect(keyForAlice).toMatch(/^[A-Za-z0-9_-]{8,160}$/u);
    expect(fixture.store.userStorageKey(43)).not.toBe(keyForAlice);
    expect(fixture.store.userStorageKey(42)).toBe(keyForAlice);

    seedVersion(fixture.database);
    const environment = await fixture.store.prepareConversationEnvironment(42, 'conversation-1');
    const { userStorageKey, conversationStorageKey } = environment;
    const conversationDirectory = environment.paths.conversationDirectory;
    await writeFile(
      join(conversationDirectory, 'manifest', 'conversation.json'),
      JSON.stringify({
        id: 'conversation-1',
        nodeId: 'node-1',
        sessionId: 'session-1',
        templateId: 'template-1',
        templateName: 'Research',
        activeVersionId: 'version-1',
        title: 'Research chat',
        titleSource: 'CUSTOM',
        pinnedAt: 1_500,
        status: 'ACTIVE',
        modelId: 'model-1',
        createdAt: 1_000,
        updatedAt: 2_000,
        lastActivityAt: 2_000,
        userStorageKey,
        conversationStorageKey,
        templateDeleted: false,
        quota: { usedBytes: 10, maxBytes: 1_000_000 }
      })
    );

    await fixture.store.rebuildConversationIndex();
    expect(
      fixture.database.raw
        .prepare(
          'SELECT id,user_storage_key,conversation_storage_key,session_id,status,used_bytes FROM hosted_conversations'
        )
        .get()
    ).toEqual({
      id: 'conversation-1',
      user_storage_key: userStorageKey,
      conversation_storage_key: conversationStorageKey,
      session_id: 'session-1',
      status: 'ACTIVE',
      used_bytes: 0
    });
    const correctedManifest = await readFile(environment.paths.manifestPath, 'utf8');
    const normalizedManifest = JSON.parse(correctedManifest) as Record<string, unknown>;
    expect(normalizedManifest).not.toHaveProperty('title');
    expect(normalizedManifest).not.toHaveProperty('titleSource');
    expect(normalizedManifest).not.toHaveProperty('pinnedAt');
    expect(normalizedManifest).toMatchObject({
      quota: { usedBytes: 0, maxBytes: 1_000_000 }
    });
    expect(
      fixture.database.raw
        .prepare('SELECT COUNT(*) AS count FROM conversation_directory_state')
        .get()
    ).toEqual({ count: 0 });
    expect(fixture.store.pendingDirectoryChanges()).toEqual([]);

    fixture.store.createMessage({
      conversationId: 'conversation-1',
      clientMessageId: 'message-1',
      runId: 'run-1',
      userTextPresent: true,
      status: 'SUCCEEDED',
      createdAt: 2_000,
      updatedAt: 2_000
    });
    fixture.database.raw.exec('PRAGMA foreign_keys = OFF');
    fixture.database.raw.prepare('DELETE FROM hosted_conversations').run();
    fixture.database.raw.exec('PRAGMA foreign_keys = ON');

    await fixture.store.rebuildConversationIndex();

    expect(
      fixture.database.raw
        .prepare(
          'SELECT conversation_id,client_message_id FROM hosted_conversation_messages WHERE conversation_id=?'
        )
        .get('conversation-1')
    ).toEqual({
      conversation_id: 'conversation-1',
      client_message_id: 'message-1'
    });
    expect(fixture.database.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(await readFile(environment.paths.manifestPath, 'utf8')).toBe(correctedManifest);
    expect(fixture.store.pendingDirectoryChanges()).toEqual([]);
    fixture.database.close();
  });

  it('rejects messages whose parent conversation does not exist', async () => {
    const fixture = await storeFixture();
    expect(() =>
      fixture.store.createMessage({
        conversationId: 'missing-conversation',
        clientMessageId: 'message-missing-parent',
        runId: 'run-1',
        userTextPresent: true,
        status: 'RUNNING',
        createdAt: 1_000,
        updatedAt: 1_000
      })
    ).toThrow('CONVERSATION_NOT_FOUND');
    expect(
      fixture.database.raw.prepare('SELECT * FROM hosted_conversation_messages').all()
    ).toEqual([]);
    fixture.database.close();
  });

  it('requires an existing template version with the conversation template id when creating', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    seedVersion(fixture.database, 'version-other-template', 'template_version_0002', 2);
    fixture.database.raw
      .prepare('UPDATE conversation_template_versions SET template_id=? WHERE id=?')
      .run('template-2', 'version-other-template');

    const missingVersion = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-missing-version'
    );
    const base = {
      nodeId: fixture.nodeId,
      sessionId: 'session-missing-version',
      templateId: 'template-1',
      templateName: 'Research',
      status: 'ACTIVE' as const,
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
      userStorageKey: missingVersion.userStorageKey,
      conversationStorageKey: missingVersion.conversationStorageKey,
      templateDeleted: false,
      quota: { usedBytes: 0, maxBytes: 1_000_000 }
    };
    await expect(
      fixture.store.createConversation({
        ...base,
        id: 'conversation-missing-version',
        activeVersionId: 'missing-version'
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');

    const mismatchedVersion = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-mismatched-version'
    );
    await expect(
      fixture.store.createConversation({
        ...base,
        id: 'conversation-mismatched-version',
        sessionId: 'session-mismatched-version',
        userStorageKey: mismatchedVersion.userStorageKey,
        conversationStorageKey: mismatchedVersion.conversationStorageKey,
        activeVersionId: 'version-other-template'
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    expect(
      fixture.database.raw.prepare('SELECT id FROM hosted_conversations ORDER BY id').all()
    ).toEqual([]);
    fixture.database.close();
  });

  it('reuses isolated host temporary directories and recreates them after system cleanup', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    await createActiveConversation(fixture, 'conversation-first', 42);
    await createActiveConversation(fixture, 'conversation-second', 43);

    const first = await fixture.store.prepareConversationTemporaryDirectory(
      42,
      'conversation-first'
    );
    await writeFile(join(first, 'progress.txt'), 'progress');
    await expect(
      fixture.store.prepareConversationTemporaryDirectory(42, 'conversation-first')
    ).resolves.toBe(first);
    await expect(readFile(join(first, 'progress.txt'), 'utf8')).resolves.toBe('progress');

    const second = await fixture.store.prepareConversationTemporaryDirectory(
      43,
      'conversation-second'
    );
    expect(second).not.toBe(first);
    expect(first).toContain(fixture.temporaryRootDirectory);
    expect(first).not.toContain('conversation-first');
    expect(second).not.toContain('conversation-second');

    const otherNodeFixture = await storeFixture('node-2', fixture.temporaryRootDirectory);
    seedVersion(otherNodeFixture.database);
    await createActiveConversation(otherNodeFixture, 'conversation-other-node', 42);
    const otherNode = await otherNodeFixture.store.prepareConversationTemporaryDirectory(
      42,
      'conversation-other-node'
    );
    expect(otherNode).not.toBe(first);
    await expect(readdir(otherNode)).resolves.toEqual([]);

    await rm(fixture.temporaryRootDirectory, { recursive: true, force: true });
    await expect(
      fixture.store.prepareConversationTemporaryDirectory(42, 'conversation-first')
    ).resolves.toBe(first);
    await expect(readdir(first)).resolves.toEqual([]);

    const outside = await temporaryDirectory('host-tmp-outside');
    await rm(first, { recursive: true, force: true });
    await symlink(outside, first);
    await expect(
      fixture.store.prepareConversationTemporaryDirectory(42, 'conversation-first')
    ).rejects.toThrow('CONVERSATION_STORAGE_INVALID');

    await rm(fixture.temporaryRootDirectory, { recursive: true, force: true });
    await symlink(outside, fixture.temporaryRootDirectory);
    await expect(
      fixture.store.prepareConversationTemporaryDirectory(42, 'conversation-first')
    ).rejects.toThrow('CONVERSATION_STORAGE_INVALID');
  });

  it('reuses the same host temporary directory and content after the Store restarts', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    await createActiveConversation(fixture, 'conversation-restarted', 42);
    const temporaryDirectory = await fixture.store.prepareConversationTemporaryDirectory(
      42,
      'conversation-restarted'
    );
    await writeFile(join(temporaryDirectory, 'progress.txt'), 'progress');
    fixture.database.close();

    const restartedDatabase = new NodeDatabase(fixture.databasePath, fixture.nodeId);
    const restartedStore = new ConversationStore({
      dataDirectory: fixture.dataDirectory,
      rootDirectory: fixture.rootDirectory,
      temporaryRootDirectory: fixture.temporaryRootDirectory,
      nodeId: fixture.nodeId,
      database: restartedDatabase
    });
    await restartedStore.initialize();

    await expect(
      restartedStore.prepareConversationTemporaryDirectory(42, 'conversation-restarted')
    ).resolves.toBe(temporaryDirectory);
    await expect(readFile(join(temporaryDirectory, 'progress.txt'), 'utf8')).resolves.toBe(
      'progress'
    );
    restartedDatabase.close();
  });

  it.each([
    { name: 'pendingVersionId', changes: { pendingVersionId: null } },
    { name: 'recoverableUntil', changes: { recoverableUntil: null } },
    { name: 'UPGRADE_PENDING', changes: { status: 'UPGRADE_PENDING' } },
    { name: 'UPGRADE_FAILED', changes: { status: 'UPGRADE_FAILED' } },
    { name: 'RECOVERABLE_DELETED', changes: { status: 'RECOVERABLE_DELETED' } },
    { name: 'DELETING', changes: { status: 'DELETING' } }
  ])('rejects $name without converting the manifest or changing SQLite', async ({ changes }) => {
    const fixture = await storeFixture();
    try {
      seedVersion(fixture.database);
      const { prepared, conversation } = await createActiveConversation(fixture, 'conversation-1');
      const indexed = fixture.database.raw.prepare('SELECT * FROM hosted_conversations').all();
      const stored = JSON.stringify({ ...conversation, ...changes });
      await writeFile(prepared.paths.manifestPath, stored);

      await expect(fixture.store.rebuildConversationIndex()).rejects.toThrow(
        'CONVERSATION_STORAGE_INVALID'
      );

      expect(await readFile(prepared.paths.manifestPath, 'utf8')).toBe(stored);
      expect(fixture.database.raw.prepare('SELECT * FROM hosted_conversations').all()).toEqual(
        indexed
      );
    } finally {
      fixture.database.close();
    }
  });

  it('rejects a symlinked conversation directory instead of indexing content outside the store', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const outside = await temporaryDirectory('outside');
    const userStorageKey = fixture.store.userStorageKey(8);
    const sessions = join(fixture.store.usersDirectory, userStorageKey, 'sessions');
    await mkdir(sessions, { recursive: true });
    await symlink(outside, join(sessions, 'conversation_escape'));

    await expect(fixture.store.rebuildConversationIndex()).rejects.toThrow(
      'CONVERSATION_STORAGE_INVALID'
    );
    expect(
      fixture.database.raw.prepare('SELECT COUNT(*) AS count FROM hosted_conversations').get()
    ).toEqual({ count: 0 });
  });

  it('rejects symlinked fixed-directory parents before creating content outside the store', async () => {
    const directory = await temporaryDirectory('fixed-parent');
    const dataDirectory = join(directory, 'data');
    const rootDirectory = join(dataDirectory, 'hosted');
    const outside = await temporaryDirectory('fixed-parent-outside');
    await mkdir(rootDirectory, { recursive: true });
    await symlink(outside, join(rootDirectory, 'templates'));
    const database = new NodeDatabase(join(directory, 'node-runtime.sqlite'), 'node-1');
    const store = new ConversationStore({
      dataDirectory,
      rootDirectory,
      nodeId: 'node-1',
      database
    });

    await expect(store.initialize()).rejects.toThrow('CONVERSATION_STORAGE_INVALID');
    expect(await readdir(outside)).toEqual([]);
  });

  it('seeds only an absent cursor and never rewinds it from a stale request', async () => {
    const f = await storeFixture();
    try {
      seedVersion(f.database);
      const { conversation } = await createActiveConversation(f, 'older');
      f.store.restoreDirectoryBinding(42, conversation, {
        templateId: conversation.templateId,
        sourceVersion: 8
      });
      f.store.restoreDirectoryBinding(42, conversation, { templateId: 'stale', sourceVersion: 1 });
      expect(f.store.pendingDirectoryChanges()).toEqual([]);
      await f.store.saveConversation({ ...conversation, lastActivityAt: 2000 });
      expect(f.store.pendingDirectoryChanges()).toMatchObject([{ kind: 'activity', version: 9 }]);
    } finally {
      f.database.close();
    }
  });

  it('waits for the latest pending template binding independently of earlier directory changes', async () => {
    const { database, store } = await storeFixture();
    const conversationId = 'chat';
    const enqueue = database.raw.prepare(
      'INSERT INTO conversation_directory_changes(conversation_id,version,channel,change_json) VALUES (?,?,?,?)'
    );
    const timeout = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    try {
      for (const version of [2, 3]) {
        enqueue.run(
          conversationId,
          version,
          'directory',
          JSON.stringify({
            kind: 'template',
            conversationId,
            version,
            userId: 42,
            previousTemplateId: `template-${version - 1}`,
            templateId: `template-${version}`,
            templateName: 'Research'
          })
        );
      }
      const { signal } = new AbortController();
      const expired = store.waitForDirectoryBinding(conversationId, signal);
      timeout.abort();
      await expect(expired).rejects.toMatchObject({
        code: 'CONVERSATION_DIRECTORY_SYNC_TIMEOUT',
        message: expect.stringContaining('timed out')
      });
      const ready = vi.fn();
      const pending = store.waitForDirectoryBinding(conversationId, signal).then(ready);
      expect(store.acknowledgeDirectoryChange(conversationId, 2)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ready).not.toHaveBeenCalled();
      expect(store.acknowledgeDirectoryChange(conversationId, 3)).toBe(true);
      await pending;
      expect(ready).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      database.close();
    }
  });

  it('writes directory changes in version order, normalizes old manifests, and retires tombstones on ack', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const prepared = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-directory'
    );
    const conversation = await fixture.store.createConversation(
      {
        id: 'conversation-directory',
        nodeId: fixture.nodeId,
        sessionId: 'session-directory',
        clientRequestId: 'client-request-directory',
        templateId: 'template-1',
        templateName: 'Research',
        activeVersionId: 'version-1',
        status: 'ACTIVE',
        modelId: 'model-1',
        createdAt: 1_000,
        updatedAt: 1_000,
        lastActivityAt: 1_000,
        userStorageKey: prepared.userStorageKey,
        conversationStorageKey: prepared.conversationStorageKey,
        templateDeleted: false,
        quota: { usedBytes: 0, maxBytes: 1_000_000 }
      },
      42
    );
    expect(fixture.store.pendingDirectoryChanges()).toEqual([
      expect.objectContaining({
        kind: 'created',
        conversationId: conversation.id,
        clientRequestId: 'client-request-directory',
        userId: 42,
        version: 1
      })
    ]);

    fixture.database.raw
      .prepare('DELETE FROM hosted_conversations WHERE id=?')
      .run(conversation.id);
    await fixture.store.rebuildConversationIndex();
    fixture.store.reportMemory(conversation, {
      clientMessageId: 'client',
      progressId: '38ac8b64-8a72-474e-95f3-de1e65d94629',
      recallId: 'e14557be-5891-4303-87ae-f23874631cfa'
    });
    expect(fixture.store.acknowledgeDirectoryChange(conversation.id, 1, 'memory')).toBe(true);
    expect(fixture.store.pendingDirectoryChanges()).toEqual([
      expect.objectContaining({ kind: 'created', conversationId: conversation.id, version: 1 })
    ]);
    expect(
      fixture.database.raw
        .prepare('SELECT version,deleted FROM conversation_directory_state WHERE conversation_id=?')
        .get(conversation.id)
    ).toEqual({ version: 1, deleted: 0 });

    await fixture.store.advanceLastActivity(conversation.id, 2_000);
    await fixture.store.recordTitleCandidate(conversation.id, 'Provisional title', false);
    await fixture.store.recordTitleCandidate(conversation.id, 'Final title', true);
    const queued = fixture.database.raw
      .prepare('SELECT change_json FROM conversation_directory_changes ORDER BY id')
      .all() as { change_json: string }[];
    expect(queued.map(({ change_json }) => JSON.parse(change_json))).toEqual([
      expect.objectContaining({ kind: 'created', version: 1 }),
      expect.objectContaining({ kind: 'activity', lastActivityAt: 2_000, version: 2 }),
      expect.objectContaining({
        kind: 'title',
        title: 'Provisional title',
        final: false,
        version: 3
      }),
      expect.objectContaining({ kind: 'title', title: 'Final title', final: true, version: 4 })
    ]);
    expect(fixture.store.pendingDirectoryChanges()).toHaveLength(1);

    for (const version of [1, 2, 3, 4]) {
      expect(fixture.store.acknowledgeDirectoryChange(conversation.id, version)).toBe(true);
      expect(fixture.store.pendingDirectoryChanges()[0]?.version).toBe(
        version === 4 ? undefined : version + 1
      );
    }

    await fixture.store.permanentDeleteConversation(conversation.id);
    expect(fixture.store.pendingDirectoryChanges()).toEqual([
      expect.objectContaining({ kind: 'deleted', conversationId: conversation.id, version: 5 })
    ]);
    expect(fixture.store.acknowledgeDirectoryChange(conversation.id, 5)).toBe(true);
    expect(
      fixture.database.raw
        .prepare('SELECT * FROM conversation_directory_state WHERE conversation_id=?')
        .get(conversation.id)
    ).toBeUndefined();
  });

  it('keeps legacy rows outside directory sync during activity, title, deletion, and index rebuild', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { conversation } = await createActiveConversation(fixture, 'conversation-legacy');
    await fixture.store.advanceLastActivity(conversation.id, 2_000);
    await expect(
      fixture.store.recordTitleCandidate(conversation.id, 'Not imported', true)
    ).resolves.toBe(false);
    await fixture.store.permanentDeleteConversation(conversation.id);

    expect(fixture.store.pendingDirectoryChanges()).toEqual([]);
    expect(
      fixture.database.raw
        .prepare('SELECT * FROM conversation_directory_state WHERE conversation_id=?')
        .get(conversation.id)
    ).toBeUndefined();
  });

  it('counts only the active template version reference', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const prepared = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-same-version'
    );

    await fixture.store.createConversation({
      id: 'conversation-same-version',
      nodeId: 'node-1',
      sessionId: 'session-same-version',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
      userStorageKey: prepared.userStorageKey,
      conversationStorageKey: prepared.conversationStorageKey,
      templateDeleted: false,
      quota: { usedBytes: 0, maxBytes: 1_000_000 }
    });

    expect(
      fixture.database.raw
        .prepare('SELECT reference_count FROM conversation_template_versions WHERE id=?')
        .get('version-1')
    ).toEqual({ reference_count: 1 });
  });

  it('serializes directory reads with runtime updates so stale manifests cannot replace model state', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const prepared = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-file-race'
    );
    const conversation = await fixture.store.createConversation({
      id: 'conversation-file-race',
      nodeId: 'node-1',
      sessionId: 'session-file-race',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
      userStorageKey: prepared.userStorageKey,
      conversationStorageKey: prepared.conversationStorageKey,
      templateDeleted: false,
      quota: { usedBytes: 0, maxBytes: 1_000_000 }
    });
    await writeFile(join(prepared.paths.filesDirectory, 'result.txt'), 'result');
    const page = ConversationFileView.prototype.page;
    let releaseScan!: () => void;
    let reportScanStarted!: () => void;
    const scanReleased = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const scanStarted = new Promise<void>((resolve) => {
      reportScanStarted = resolve;
    });
    vi.spyOn(ConversationFileView.prototype, 'page').mockImplementationOnce(async function (
      this: ConversationFileView,
      input
    ) {
      reportScanStarted();
      await scanReleased;
      return page.call(this, input);
    });

    const reconciliation = fixture.store.filePage(42, {
      conversationId: conversation.id,
      path: '',
      refresh: true
    });
    await scanStarted;
    const metadataWrite = fixture.store.saveConversation({
      ...conversation,
      modelId: 'model-2',
      updatedAt: 2_000
    });
    releaseScan();
    await Promise.all([reconciliation, metadataWrite]);

    expect(
      fixture.database.raw
        .prepare('SELECT model_id FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ model_id: 'model-2' });
    expect(JSON.parse(await readFile(prepared.paths.manifestPath, 'utf8'))).toMatchObject({
      modelId: 'model-2'
    });
  });

  it('learns all surviving inputs after rollback removed the pending batch start', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { conversation } = await createActiveConversation(
      fixture,
      'conversation-rollback-memory'
    );
    const conversationId = conversation.id;
    const entries = ['old', 'removed', 'first', 'second'].map((text, sequence) => {
      const clientMessageId = `c${sequence + 1}`;
      fixture.store.createMessage({
        conversationId,
        clientMessageId,
        runId: `run-${sequence}`,
        userTextPresent: true,
        status: 'SUCCEEDED',
        createdAt: 1000,
        updatedAt: 1000
      });
      return {
        kind: 'user' as const,
        sessionId: 's',
        turnId: 'turn',
        executionId: 'e',
        sequence,
        historyRecordId: `rec:${sequence}`,
        clientMessageId,
        timestamp: new Date(0).toISOString(),
        text
      };
    });
    const follows = (id: string, start: string) =>
      fixture.store.messageFollows(conversationId, id, start);
    const request = { kind: 'learn' as const, conversationId };
    const partial = await readMemoryPage(
      async () => ({ entries: [entries[0]!, { ...entries[1]!, text: 'x'.repeat(25000) }] }),
      { ...request, position: '#start:c2', upper: 'c2' },
      follows
    );
    expect(partial.messages[0]?.text.length).toBe(24000);
    for (const position of ['#start:c2', partial.position]) {
      const page = await readMemoryPage(
        async (cursor) =>
          cursor
            ? { entries: [entries[0]!, entries[2]!] }
            : { entries: [entries[3]!], nextCursor: 'older' },
        { ...request, position, upper: 'c4' },
        follows
      );
      expect(page.messages.map((m) => m.text)).toEqual(['first', 'second']);
      expect(page.position).toBe('c4');
    }
  });

  it('serializes file deletion with runtime updates so stale manifests cannot replace model state', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(
      fixture,
      'conversation-file-delete-race'
    );
    await writeFile(join(prepared.paths.filesDirectory, 'result.txt'), 'result');
    await fixture.store.filePage(42, { conversationId: conversation.id, path: '', refresh: true });
    const file = fixture.store.publishedFiles(42, conversation.id)[0]!;
    const internals = fixture.store as unknown as {
      commitFileChange(...args: unknown[]): Promise<void>;
    };
    const commit = internals.commitFileChange.bind(fixture.store);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(internals, 'commitFileChange').mockImplementation(async (...args) => {
      started.resolve();
      await gate.promise;
      return commit(...args);
    });
    const deletion = fixture.store.deleteFile(
      42,
      conversation.id,
      file.id,
      file.deleteRevision!,
      3_000
    );
    await started.promise;
    const metadataWrite = fixture.store.updateConversation(conversation.id, (latest) => ({
      ...latest,
      modelId: 'model-2',
      updatedAt: 2_000
    }));
    gate.resolve();
    await Promise.all([deletion, metadataWrite]);

    expect(
      fixture.database.raw
        .prepare('SELECT model_id FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ model_id: 'model-2' });
    expect(JSON.parse(await readFile(prepared.paths.manifestPath, 'utf8'))).toMatchObject({
      modelId: 'model-2'
    });
  });

  it('serializes file registration manifest rewrites with metadata writes', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(
      fixture,
      'conversation-file-register-race'
    );
    const path = join(prepared.paths.filesDirectory, '.pending.upload');
    await writeFile(path, 'input');
    const file = {
      id: fixture.store.fileProjectionId(conversation.id, 'UPLOAD', 'input.txt'),
      conversationId: conversation.id,
      category: 'FILE',
      relativePath: 'input.txt',
      displayName: 'input.txt',
      mimeType: 'text/plain',
      size: 5,
      source: 'USER',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    const internals = fixture.store as unknown as {
      writeManifest(path: string, manifest: unknown): Promise<void>;
    };
    const writeManifest = internals.writeManifest.bind(fixture.store);
    let releaseRegistrationWrite!: () => void;
    let reportRegistrationWriteStarted!: () => void;
    const registrationWriteReleased = new Promise<void>((resolve) => {
      releaseRegistrationWrite = resolve;
    });
    const registrationWriteStarted = new Promise<void>((resolve) => {
      reportRegistrationWriteStarted = resolve;
    });
    vi.spyOn(internals, 'writeManifest').mockImplementation(async (manifestPath, manifest) => {
      if (manifestPath === prepared.paths.manifestPath) {
        reportRegistrationWriteStarted();
        await registrationWriteReleased;
      }
      await writeManifest(manifestPath, manifest);
    });

    const registration = fixture.store.registerFile(42, file, path);
    await registrationWriteStarted;
    const metadataWrite = fixture.store.updateConversation(conversation.id, (latest) => ({
      ...latest,
      modelId: 'model-2',
      updatedAt: 2_000
    }));
    releaseRegistrationWrite();
    await Promise.all([registration, metadataWrite]);

    expect(
      fixture.database.raw
        .prepare('SELECT model_id,used_bytes FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ model_id: 'model-2', used_bytes: 0 });
    expect(fixture.store.publishedFiles(42, conversation.id)).toMatchObject([
      { relativePath: file.relativePath, size: file.size }
    ]);
    expect(JSON.parse(await readFile(prepared.paths.manifestPath, 'utf8'))).toMatchObject({
      modelId: 'model-2',
      quota: { usedBytes: 0 }
    });
  });

  it('releases the active template reference when permanently deleting a conversation', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    seedVersion(fixture.database, 'version-2', 'template_version_0002', 2);
    const prepared = await fixture.store.prepareConversationEnvironment(
      42,
      'conversation-active-delete'
    );
    await fixture.store.createConversation({
      id: 'conversation-active-delete',
      nodeId: 'node-1',
      sessionId: 'session-pending-delete',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
      userStorageKey: prepared.userStorageKey,
      conversationStorageKey: prepared.conversationStorageKey,
      templateDeleted: false,
      quota: { usedBytes: 0, maxBytes: 1_000_000 }
    });

    await writeFile(join(prepared.paths.filesDirectory, 'result.txt'), 'body');
    fixture.store.createMessage({
      conversationId: 'conversation-active-delete',
      clientMessageId: 'message-active-delete',
      runId: 'run-active-delete',
      userTextPresent: true,
      status: 'SUCCEEDED',
      createdAt: 1_000,
      updatedAt: 1_000
    });

    await fixture.store.permanentDeleteConversation('conversation-active-delete');

    expect(
      fixture.database.raw
        .prepare(
          'SELECT id,reference_count FROM conversation_template_versions ORDER BY version_number'
        )
        .all()
    ).toEqual([
      { id: 'version-1', reference_count: 0 },
      { id: 'version-2', reference_count: 0 }
    ]);
    expect(
      fixture.database.raw
        .prepare('SELECT id FROM hosted_conversations WHERE id=?')
        .get('conversation-active-delete')
    ).toBeUndefined();
    await expect(readFile(join(prepared.paths.filesDirectory, 'result.txt'))).rejects.toMatchObject(
      { code: 'ENOENT' }
    );
    expect(
      fixture.database.raw
        .prepare('SELECT * FROM hosted_conversation_messages WHERE conversation_id=?')
        .all('conversation-active-delete')
    ).toEqual([]);
    await expect(readdir(prepared.paths.conversationDirectory)).rejects.toMatchObject({
      code: 'ENOENT'
    });
  });

  it('rolls back child cleanup and restores the directory when template reference release fails', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared, conversation } = await createActiveConversation(
      fixture,
      'conversation-delete-rollback'
    );
    await writeFile(join(prepared.paths.filesDirectory, 'result.txt'), 'body');
    fixture.store.createMessage({
      conversationId: conversation.id,
      clientMessageId: 'message-delete-rollback',
      runId: 'run-delete-rollback',
      userTextPresent: true,
      status: 'SUCCEEDED',
      createdAt: 1_000,
      updatedAt: 1_000
    });
    fixture.database.raw
      .prepare('UPDATE conversation_template_versions SET reference_count=0 WHERE id=?')
      .run(conversation.activeVersionId);

    await expect(fixture.store.permanentDeleteConversation(conversation.id)).rejects.toThrow(
      'CONVERSATION_TEMPLATE_VERSION_CORRUPTED'
    );
    expect(
      fixture.database.raw
        .prepare('SELECT id FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ id: conversation.id });
    expect(await readFile(join(prepared.paths.filesDirectory, 'result.txt'), 'utf8')).toBe('body');
    expect(
      fixture.database.raw
        .prepare(
          'SELECT client_message_id FROM hosted_conversation_messages WHERE conversation_id=?'
        )
        .all(conversation.id)
    ).toEqual([{ client_message_id: 'message-delete-rollback' }]);
    await expect(readdir(prepared.paths.conversationDirectory)).resolves.toBeDefined();
  });

  it('keeps a permanent deletion committed when temporary directory cleanup fails validation', async () => {
    const fixture = await storeFixture();
    seedVersion(fixture.database);
    const { prepared } = await createActiveConversation(
      fixture,
      'conversation-temporary-cleanup-failure'
    );
    await fixture.store.prepareConversationTemporaryDirectory(
      42,
      'conversation-temporary-cleanup-failure'
    );
    const outside = await temporaryDirectory('temporary-cleanup-failure-outside');
    await rm(fixture.temporaryRootDirectory, { recursive: true, force: true });
    await symlink(outside, fixture.temporaryRootDirectory);

    await expect(
      fixture.store.permanentDeleteConversation('conversation-temporary-cleanup-failure')
    ).resolves.toMatchObject({
      conversation: { id: 'conversation-temporary-cleanup-failure' }
    });

    expect(
      fixture.database.raw
        .prepare('SELECT id FROM hosted_conversations WHERE id=?')
        .get('conversation-temporary-cleanup-failure')
    ).toBeUndefined();
    await expect(readdir(prepared.paths.conversationDirectory)).rejects.toMatchObject({
      code: 'ENOENT'
    });
    await expect(readdir(outside)).resolves.toEqual([]);
  });
});

async function storeFixture(
  nodeId = 'node-1',
  temporaryRootDirectoryOverride?: string,
  projectQuota?: import('../../src/hosting/conversation-quota.js').ConversationQuota
) {
  const directory = await temporaryDirectory('store');
  const dataDirectory = join(directory, 'data');
  const rootDirectory = join(dataDirectory, 'hosted');
  const temporaryRootDirectory = temporaryRootDirectoryOverride ?? join(directory, 'host-tmp');
  const databasePath = join(directory, 'node-runtime.sqlite');
  const database = new NodeDatabase(databasePath, nodeId);
  const store = new ConversationStore({
    dataDirectory,
    rootDirectory,
    temporaryRootDirectory,
    ...(projectQuota ? { projectQuota } : {}),
    nodeId,
    database
  });
  await store.initialize();
  return {
    database,
    databasePath,
    dataDirectory,
    rootDirectory,
    store,
    nodeId,
    temporaryRootDirectory
  };
}

async function createActiveConversation(
  fixture: Awaited<ReturnType<typeof storeFixture>>,
  conversationId: string,
  userId = 42
) {
  const prepared = await fixture.store.prepareConversationEnvironment(
    userId,
    conversationId,
    1_000_000
  );
  const conversation = await fixture.store.createConversation({
    id: conversationId,
    nodeId: fixture.nodeId,
    sessionId: `session-${conversationId}`,
    templateId: 'template-1',
    templateName: 'Research',
    activeVersionId: 'version-1',
    status: 'ACTIVE',
    modelId: 'model-1',
    createdAt: 1_000,
    updatedAt: 1_000,
    lastActivityAt: 1_000,
    userStorageKey: prepared.userStorageKey,
    conversationStorageKey: prepared.conversationStorageKey,
    templateDeleted: false,
    quota: { usedBytes: 0, maxBytes: 1_000_000 }
  });
  return { prepared, conversation };
}

function seedVersion(
  database: NodeDatabase,
  id = 'version-1',
  storageKey = 'template_version_0001',
  versionNumber = 1,
  templateId = 'template-1'
): void {
  const manifest = {
    schemaVersion: 1,
    templateId,
    versionId: id,
    versionNumber,
    draftRevision: 1,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_000,
    draft: {
      templateId,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      revision: 1,
      name: 'Research',
      description: 'Research template',
      allowedModels: [{ modelId: 'model-1', name: 'Model One' }],
      defaultModelId: 'model-1',
      connectorIds: [],
      networkMode: 'NONE',
      quotas: {
        maxStorageBytes: 1_000_000,
        maxUploadBytes: 100_000
      },
      updatedAt: 1_000
    },
    mcpServers: [],
    mcpConfigHash: EMPTY_MCP_CONFIG_HASH,
    files: [],
    contentHash: 'a'.repeat(64)
  };
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      id,
      templateId,
      versionNumber,
      1,
      'AVAILABLE',
      storageKey,
      JSON.stringify(manifest),
      'a'.repeat(64),
      EMPTY_MCP_CONFIG_HASH,
      'b'.repeat(64),
      0,
      0,
      1,
      1,
      1_000,
      0
    );
}

const EMPTY_MCP_CONFIG_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

async function temporaryDirectory(label: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), `mar-node-hosted-store-${label}-`));
  directories.push(path);
  return path;
}
