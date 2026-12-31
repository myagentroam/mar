import { readMemoryPage } from '../../mar-node/src/runner/mar-agent/memory-tools.js';
import { expect, test } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import mysql from 'mysql2/promise';
import { prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import {
  MemoryService,
  MemoryRuntime
} from '../../packages/server-core/src/memory/memory-service.js';
import {
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA_V64
} from '../../packages/server-core/src/mysql-schema.js';
import { MemoryDreaming } from '../../packages/server-core/src/memory/memory-dreaming.js';
import {
  MemoryStore,
  removeMemorySource
} from '../../packages/server-core/src/memory/memory-store.js';
import { ModelUsageQueryService } from '../../packages/server-core/src/model-usage-query.js';
import { ConversationProjectStore } from '../../packages/server-core/src/conversation-project-store.js';
import { ConversationDirectoryService } from '../../packages/server-core/src/conversation-directory-service.js';
import { ConversationEntryStore } from '../../packages/server-core/src/conversation-entry-store.js';
import { ModelUsageStore } from '../../packages/server-core/src/model-usage-store.js';
import { ModelUsageGrants } from '../../packages/server-core/src/model-usage-grant.js';
import {
  modelUsageRecordSchema,
  marAgentStoredModelConfigurationSchema
} from '../../packages/protocol/src/index.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

test('Server SDK: learn, recall across nodes, revise, and remove source without leaking memory', async () => {
  test.setTimeout(480000);
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-memory-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  const calls: string[] = [];
  let searchObserved = false;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const name =
      [
        'edit_cues',
        'edit_items',
        'edit_items',
        'finish_memory',
        'search_memory',
        'edit_items',
        'finish_memory'
      ][calls.length] ?? 'unexpected';
    calls.push(name);
    const change =
      calls.length === 1
        ? {
            cues: [
              {
                content: 'Private cue',
                messages: [1],
                keywords: ['BM25', 'ranking']
              }
            ],
            retire: []
          }
        : calls.length === 2
          ? { section: 'unknown', replace: [], items: ['wrong target'] }
          : name === 'edit_items'
            ? calls.length === 3
              ? { section: 'workflow', replace: [], items: ['Private summary'] }
              : { edits: [{ section: 'workflow', replace: [1], items: ['Updated summary'] }] }
            : name === 'search_memory'
              ? { keywords: ['bm25'] }
              : {};
    if (calls.length === 6)
      searchObserved = body.includes('Private cue') && !body.includes('Unrelated preface');
    const events = [
      { type: 'message_start', message: { id: randomUUID(), usage: { input_tokens: 30 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'tool',
          name,
          input: {}
        }
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(change) }
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
      { type: 'message_stop' }
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  });
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string') throw Error('No address');
    await prepareMysqlDatabase(pool);
    await prepareMysqlDatabase(pool);
    await new MysqlServerDatabase(pool).initialize();
    await pool.query(
      `INSERT INTO conversation_directory (user_id,node_id,conversation_id,template_id,template_name,title,title_source,created_at,last_activity_at,updated_at,source_version,directory_version) VALUES (1,'a','origin','first','A','test','AUTO',1,1,1,1,1),(1,'b','new','second','B','other','AUTO',2,2,2,1,1)`
    );
    const entries = new ConversationEntryStore(pool, removeMemorySource);
    const projects = new ConversationProjectStore(pool);
    await projects.createProject(1, { id: 'project', name: 'Personal', createdAt: 1 });
    await entries.updateConversation(1, 'a', 'origin', { projectId: 'project' }, 3, 'first');
    const key = randomBytes(32);
    const memory = new MemoryService(pool, key, {
      canUseModel: async (user) => user === 1,
      readModel: async () =>
        marAgentStoredModelConfigurationSchema.parse({
          id: 'model',
          modelId: 'demo',
          protocol: 'ANTHROPIC_MESSAGES',
          name: 'Memory test',
          baseUrl: `http://127.0.0.1:${address.port}`,
          credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
          reasoningEfforts: ['low'],
          defaultReasoningEffort: 'low',
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          maxOutputTokens: 8192,
          contextWindowTokens: 65536,
          enabled: true,
          titleGeneration: false,
          codeMode: false,
          hostedWebSearch: false
        }),
      resolveCredential: async () => {
        throw Error('Unexpected dynamic credential');
      },
      usage: new ModelUsageStore(pool, new ModelUsageGrants(key))
    });
    let reads = 0;
    const runtime = new MemoryRuntime(memory, {
      read: async (_, input) => {
        reads++;
        return readMemoryPage(
          async () => ({
            entries: [
              {
                kind: 'user',
                sessionId: 's',
                turnId: 'turn',
                executionId: 'e',
                sequence: 1,
                historyRecordId: 'r',
                clientMessageId: 'end',
                timestamp: new Date(1).toISOString(),
                text: 'Unrelated preface'.padEnd(27000, 'x') + 'Choose BM25'
              }
            ]
          }),
          input
        );
      }
    });
    await memory.configure({ enabled: true, modelId: 'model', reasoningEffort: 'low' });
    const origin = { nodeId: 'a', conversationId: 'origin', userId: 1 };
    const updates: object[] = [];
    const directory = new ConversationDirectoryService(
      pool,
      async (id) => id === 1,
      (userId, message) => updates.push({ userId, ...message })
    );
    const actor = { userId: 1 };
    const targetAddress = { nodeId: 'a', conversationId: 'origin' };
    const cleanupTargets = [
      { userId: 1, conversationId: 'origin' },
      { userId: 1, conversationId: 'unknown' }
    ];
    expect(
      await directory.allowedConversationCleanup('a', [{ userId: 2, conversationId: 'origin' }])
    ).toEqual([]);
    const previous = await runtime.prepare(1, origin);
    const bind = () => directory.setPersonalAgent(actor, { revision: 0, target: targetAddress });
    const writes = await Promise.allSettled([bind(), bind()]);
    expect(writes.filter((write) => write.status === 'fulfilled')).toHaveLength(1);
    expect(writes.find((write) => write.status === 'rejected')?.reason).toMatchObject({
      message: 'PERSONAL_AGENT_REVISION_CONFLICT'
    });
    const bound = await directory.personalAgent(actor);
    // Another client may read the binding only after it has already been removed.
    expect(updates).toHaveLength(2);
    expect(updates).toEqual(
      expect.arrayContaining([
        { userId: 1, type: 'conversation.personal-agent' },
        expect.objectContaining({
          ...origin,
          type: 'conversation.directory',
          directoryVersion: 3,
          item: bound.item
        })
      ])
    );
    const revoked = new ConversationDirectoryService(
      pool,
      async () => false,
      () => {}
    );
    expect(await revoked.personalAgent(actor)).toEqual({
      bound: true,
      revision: 1,
      autoHandle: false,
      autoRevision: 0,
      item: null
    });
    await expect(
      directory.setPersonalAgent({ userId: 2 }, { revision: 0, target: targetAddress })
    ).rejects.toThrow('CONVERSATION_NOT_FOUND');
    expect(bound).toMatchObject({
      bound: true,
      revision: 1,
      item: {
        id: 'origin',
        title: 'MAR Assistant',
        titleSource: 'CUSTOM',
        directoryVersion: 3,
        lastActivityAt: 1
      }
    });
    await expect(directory.setPersonalAgent(actor, { revision: 0, target: null })).rejects.toThrow(
      'PERSONAL_AGENT_REVISION_CONFLICT'
    );
    expect((await directory.personalAgent({ userId: 2 })).bound).toBe(false);
    expect(await directory.allowedConversationCleanup('a', cleanupTargets)).toEqual([]);
    const assistant = await runtime.prepare(1, origin);
    expect(assistant?.progressId).not.toBe(previous?.progressId);
    const reportAssistant = (version: number) =>
      runtime.report('a', {
        kind: 'memory',
        conversationId: 'origin',
        userId: 1,
        templateId: 'first',
        version,
        memory: {
          progressId: assistant!.progressId,
          recallId: assistant!.recallId,
          clientMessageId: 'not-a-source'
        }
      });
    await reportAssistant(1);
    expect(await memory.store.pendingSources(Date.now() + 1)).toEqual([]);
    expect((await runtime.prepare(1, origin))?.consumedMemoryVersion).toBe(1);
    await directory.updateConversation(actor, 'a', 'origin', { title: 'My helper' });
    await directory.setPersonalAgent(actor, { revision: 1, target: null });
    expect((await directory.getLocation(actor, 'a', 'origin')).conversation.title).toBe(
      'My helper'
    );
    expect(await directory.allowedConversationCleanup('a', cleanupTargets)).toEqual(['origin']);
    await entries.updateConversation(1, 'a', 'origin', { pinned: true }, 4, 'first');
    expect(await directory.allowedConversationCleanup('a', cleanupTargets)).toEqual([]);
    await entries.updateConversation(1, 'a', 'origin', { pinned: false }, 5, 'first');
    // Personal-only evidence retains exact historical excerpts after a move.
    await entries.updateConversation(1, 'a', 'origin', { projectId: null }, 6, 'first');
    const prep = await runtime.prepare(1, origin);
    await reportAssistant(2);
    expect(await memory.store.pendingSources(Date.now() + 1)).toEqual([]);
    expect(prep).toBeDefined();
    const { progressId, recallId } = prep!;
    const change = {
      kind: 'memory' as const,
      conversationId: 'origin',
      userId: 1,
      templateId: 'first',
      version: 2,
      memory: { progressId, recallId, clientMessageId: 'end' }
    };
    await runtime.report('a', change);
    const source = { ...origin, progressId, position: '#start:end', upper: 'end' };
    const cutoff = Date.now() - 300000;
    expect(await memory.store.pendingSources(cutoff)).toEqual([]);
    // An old backlog should yield to sources already eligible without waiting
    // another quiet period. Simulate elapsed time without sleeping.
    await pool.execute('UPDATE conversation_memory_sources SET updated_at=? WHERE progress_id=?', [
      cutoff - 60000,
      progressId
    ]);
    expect(await memory.store.pendingSources(cutoff)).toEqual([
      { ...source, updatedAt: cutoff - 60000 }
    ]);
    expect(await memory.store.claimSource(source)).toBe(true);
    await memory.store.commit(1, await memory.store.read(1), null, memory.signal, (db) =>
      memory.store.saveBatch(db, source, '#part:24000:r', [], {
        create: [],
        update: [],
        retire: []
      })
    );
    source.position = '#part:24000:r';
    expect(await memory.store.pendingSources(cutoff - 1)).toEqual([]);
    expect(await memory.store.pendingSources(Date.now() - 300000)).toEqual([
      { ...source, updatedAt: expect.any(Number) }
    ]);
    await runtime.learn(source, 'model', memory.signal, 'low');
    await runtime.report('a', change);
    await runtime.learn(source, 'model', memory.signal, 'low');
    expect(calls).toEqual(['edit_cues', 'edit_items', 'edit_items', 'finish_memory']);
    await entries.updateConversation(1, 'a', 'origin', { projectId: 'project' }, 7, 'first');
    await entries.updateConversation(1, 'a', 'origin', { projectId: null }, 8, 'first');
    await projects.deleteProject(1, 'project', 5);
    const second = await runtime.prepare(1, { nodeId: 'b', conversationId: 'new' });
    expect(second?.summary).toBe('# Working style\n- Private summary');
    const query = { recallId: second!.recallId, keywords: ['BM25'] };
    await expect(runtime.recall('a', query)).rejects.toThrow();
    const result = await runtime.recall('b', query);
    expect(JSON.stringify(result)).toContain('Choose BM25');
    expect(JSON.stringify(result)).not.toContain('Unrelated preface');
    expect(JSON.stringify(result)).not.toContain('Private cue');
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      'SELECT summary,body FROM conversation_memory JOIN conversation_memory_cues USING(user_id)'
    );
    expect(rows[0]!.summary.includes('Private')).toBe(false);
    expect(rows[0]!.body.includes('Private')).toBe(false);
    await expect(memory.revise(1, 0, 'stale')).rejects.toThrow('MEMORY_CONFLICT');
    await expect(memory.revise(1, 1, 'update')).resolves.toMatchObject({
      summary: '# Working style\n- Updated summary',
      revision: 2
    });
    await expect(memory.revise(2, 0, 'not allowed')).rejects.toThrow('MEMORY_MODEL_FORBIDDEN');
    expect(searchObserved).toBe(true);
    expect(calls).toHaveLength(7);
    const [usage] = await pool.query<mysql.RowDataPacket[]>(
      'SELECT user_id,source_node_id,record FROM model_usage_records'
    );
    expect(usage).toHaveLength(7);
    for (const u of usage) {
      expect(u.source_node_id).toBeNull();
      expect(Number(u.user_id)).toBe(1);
      expect(modelUsageRecordSchema.parse(u.record)).toMatchObject({
        purpose: 'memory',
        state: 'succeeded'
      });
    }
    const queryService = new ModelUsageQueryService(pool);
    const filter = {
      purpose: 'memory' as const,
      from: Date.now() - 3600000,
      to: Date.now() + 1000,
      timeZone: 'UTC'
    };
    expect((await queryService.records(1, filter)).records).toHaveLength(7);
    expect((await queryService.records(2, filter)).records).toHaveLength(0);
    // Two sources reviewed the same cue. A cue-only rewrite does not bump the
    // summary revision, but must invalidate the other source's stale batch.
    const snapshot = await memory.store.read(1);
    const ranked = await memory.store.index(1);
    const candidates = await memory.store.bodies(1, ranked);
    const moved = (await runtime.prepare(1, origin))!;
    expect(moved.progressId).not.toBe(source.progressId);
    change.memory.progressId = moved.progressId;
    change.memory.recallId = moved.recallId;
    const next = {
      ...source,
      progressId: moved.progressId,
      position: '#start:next',
      upper: 'last'
    };
    await runtime.report('a', {
      ...change,
      version: 3,
      memory: { ...change.memory, clientMessageId: 'next' }
    });
    await runtime.report('a', {
      ...change,
      version: 4,
      memory: { ...change.memory, clientMessageId: 'last' }
    });
    expect(await memory.store.pendingSources(Date.now())).toContainEqual({
      ...next,
      updatedAt: expect.any(Number)
    });
    const run = (await runtime.prepare(1, { nodeId: 'b', conversationId: 'new' }))!;
    const other = {
      userId: 1,
      nodeId: 'b',
      conversationId: 'new',
      progressId: run.progressId,
      position: '#start:other',
      upper: 'other'
    };
    await runtime.report('b', {
      ...change,
      conversationId: 'new',
      templateId: 'second',
      memory: { progressId: run.progressId, recallId: run.recallId, clientMessageId: 'other' }
    });
    const rewrite = (s: typeof next, content: string) =>
      memory.store.commit(1, snapshot, null, memory.signal, (db) =>
        memory.store.saveBatch(db, s, s.upper, candidates, {
          create: [],
          retire: [],
          update: [{ ...candidates[0]!, content, keywords: ['bm25', 'retrieval'] }]
        })
      );
    // A newer settlement during inference must keep its own quiet period.
    expect(await memory.store.claimSource(other)).toBe(true);
    await runtime.report('b', {
      ...change,
      version: 3,
      conversationId: 'new',
      templateId: 'second',
      memory: { progressId: run.progressId, recallId: run.recallId, clientMessageId: 'later' }
    });
    // A late failure for the earlier batch must not restart the newer batch's quiet period.
    const settledAt = Date.now() - 60_000;
    await pool.execute('UPDATE conversation_memory_sources SET updated_at=? WHERE progress_id=?', [
      settledAt,
      run.progressId
    ]);
    await memory.store.deferSource(other);
    expect(await memory.store.pendingSources(settledAt)).toContainEqual({
      ...other,
      updatedAt: settledAt,
      upper: 'later'
    });
    await memory.store.deferSource({ ...other, upper: 'later' });
    expect(await memory.store.pendingSources(settledAt)).toEqual([]);
    await rewrite(other, 'Revised cue');
    expect(await memory.store.pendingSources(Date.now() - 300000)).toEqual([]);
    expect(await memory.store.pendingSources(Date.now())).toContainEqual({
      ...other,
      updatedAt: expect.any(Number),
      position: 'other',
      upper: 'later'
    });
    await expect(rewrite(next, 'Stale cue')).rejects.toThrow('MEMORY_CONFLICT');
    expect(await memory.store.bodies(1, ranked)).toEqual([]);
    expect(await memory.store.read(1)).toEqual(snapshot);
    await expect(runtime.recall('b', query)).resolves.toMatchObject({
      results: [{ nodeId: 'a', conversationId: 'origin' }]
    });
    const beforeRebind = await directory.getLocation(actor, 'a', 'origin');
    updates.length = 0;
    const restored = await directory.setPersonalAgent(actor, {
      revision: 2,
      target: targetAddress
    });
    expect(restored.item).toMatchObject({
      title: 'My helper',
      directoryVersion: beforeRebind.conversation.directoryVersion
    });
    expect(updates).toEqual([{ userId: 1, type: 'conversation.personal-agent' }]);
    await entries.removeConversation(1, 'a', 'origin');
    expect(await directory.personalAgent(actor)).toEqual({
      bound: false,
      revision: 4,
      autoHandle: false,
      autoRevision: 0,
      item: null
    });
    const before = reads;
    await expect(runtime.recall('b', query)).resolves.toEqual({
      results: [{ cue: 'Revised cue', occurredAt: 1 }]
    });
    expect(reads).toBe(before);
    expect(await memory.store.index(2)).toEqual([]);
    expect(await memory.store.pendingSources(Date.now() + 1)).toEqual([
      { ...other, position: 'other', upper: 'later', updatedAt: expect.any(Number) }
    ]);
    const otherSignal = memory.userSignal(2);
    const oldSignal = memory.userSignal(1);
    await memory.setPersonal(1, false);
    expect(oldSignal.aborted).toBe(true);
    expect(otherSignal.aborted).toBe(false);
    expect(await memory.snapshot(1)).toMatchObject({
      personalEnabled: false,
      systemEnabled: true,
      summary: ''
    });
    expect(await runtime.prepare(1, { nodeId: 'b', conversationId: 'new' })).toBeUndefined();
    await expect(runtime.recall('b', query)).rejects.toThrow('MEMORY_DISABLED');
    await expect(memory.revise(1, 2, 'blocked')).rejects.toThrow('MEMORY_DISABLED');
    expect(await memory.store.pendingSources(Date.now() + 1)).toEqual([]);
    await memory.setPersonal(1, true);
    const resumed = await runtime.prepare(1, { nodeId: 'b', conversationId: 'new' });
    expect(resumed?.summary).toBe('# Working style\n- Updated summary');
    expect(resumed?.progressId).not.toBe(run.progressId);
    await expect(runtime.recall('b', query)).rejects.toThrow('MEMORY_DISABLED');
    expect(searchObserved).toBe(true);
    expect(calls).toHaveLength(7);
    await memory.configure({ enabled: false, modelId: null, reasoningEffort: null });
    expect(await memory.snapshot(1)).toMatchObject({
      personalEnabled: true,
      systemEnabled: false,
      summary: ''
    });
    await expect(runtime.recall('b', { ...query, recallId: resumed!.recallId })).rejects.toThrow();
    await expect(memory.revise(1, 2, 'unavailable')).rejects.toThrow('MEMORY_DISABLED');
    expect(await memory.store.index(1)).toHaveLength(1);
    expect((await memory.store.read(1)).summary).toBe('# Working style\n- Updated summary');

    await pool.execute(
      `INSERT INTO conversation_directory
       (user_id,node_id,conversation_id,template_id,template_name,title,title_source,
        created_at,last_activity_at,updated_at,source_version,directory_version)
       VALUES (1,'c','future','third','C','future','DEFAULT',3,3,3,1,1)`
    );
    const firstTarget = { nodeId: 'c', conversationId: 'future' };
    const firstBinding = await directory.setPersonalAgent(actor, {
      revision: 4,
      target: firstTarget
    });
    expect(firstBinding).toMatchObject({
      revision: 5,
      bound: true,
      autoHandle: false,
      autoRevision: 0
    });
    expect(firstBinding.item).toMatchObject({ title: 'MAR Assistant', directoryVersion: 2 });
    const enabled = await directory.setPersonalAgent(actor, {
      revision: 5,
      target: firstTarget,
      autoHandle: true,
      autoRevision: 0
    });
    expect(enabled).toMatchObject({ revision: 5, autoHandle: true, autoRevision: 1 });
    await expect(directory.autoTarget(1)).resolves.toEqual({
      ...firstTarget,
      revision: 5,
      autoRevision: 1
    });
    const legacyWrite = await directory.setPersonalAgent(actor, {
      revision: 5,
      target: firstTarget
    });
    expect(legacyWrite).toMatchObject({ revision: 5, autoHandle: true, autoRevision: 1 });
    await expect(
      directory.setPersonalAgent(actor, {
        revision: 5,
        target: firstTarget,
        autoHandle: false,
        autoRevision: 0
      })
    ).rejects.toThrow('PERSONAL_AGENT_AUTO_REVISION_CONFLICT');

    await directory.updateConversation(actor, 'b', 'new', { title: 'Keep this title' });
    const rebound = await directory.setPersonalAgent(actor, {
      revision: 5,
      target: { nodeId: 'b', conversationId: 'new' }
    });
    expect(rebound.item?.title).toBe('Keep this title');
    expect(rebound).toMatchObject({ revision: 6, bound: true, autoHandle: false, autoRevision: 2 });
    await expect(directory.autoTarget(1)).resolves.toBeUndefined();
    await runtime.close();
  } finally {
    upstream.closeAllConnections();
    upstream.close();
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('Server SDK: ignore incompatible snapshots but never regroup unchanged Markdown across runtimes', async () => {
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-grouping-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await prepareMysqlDatabase(pool);
    await new MysqlServerDatabase(pool).initialize();
    const key = randomBytes(32);
    const store = new MemoryStore(pool, key);
    const signal = new AbortController().signal;
    const flat = '# Working style\n- A\n- B';
    const old = await store.commit(1, await store.read(1), 'Working style:\n- A\n- B', signal);
    await expect(new MemoryStore(pool, randomBytes(32)).read(1)).rejects.toThrow();
    expect(await store.read(1)).toEqual(old);
    const prose = await store.commit(1, old, 'Free text', signal);
    const fresh = await store.read(1);
    expect(fresh).toEqual({ ...prose, summary: '' });
    await store.commit(1, fresh, null, signal);
    expect(await store.read(1)).toEqual(fresh);
    const before = await store.commit(1, fresh, flat, signal);
    await expect(store.commit(1, fresh, '', signal)).rejects.toThrow('MEMORY_CONFLICT');
    const source = {
      userId: 1,
      nodeId: 'a',
      conversationId: 'origin',
      progressId: randomUUID(),
      position: 'first',
      upper: 'end'
    };
    await pool.execute(
      "INSERT INTO conversation_memory_sources (user_id,node_id,conversation_id,progress_id,position,upper_bound,pending,updated_at) VALUES (1,'a','origin',?,'first','end',1,1)",
      [source.progressId]
    );
    await expect(
      store.commit(1, before, null, signal, async (db) => {
        await store.saveBatch(db, source, 'end', [], {
          create: [],
          retire: [],
          update: []
        });
        throw Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(await store.read(1)).toEqual(before);
    const calls: string[] = [];
    async function learn(position: string, upper: string) {
      const runtime = new MemoryRuntime(
        {
          signal,
          userSignal: () => signal,
          stop: () => {},
          configuration: async () => ({ enabled: true, modelId: 'm', reasoningEffort: 'low' }),
          store: new MemoryStore(pool, key),
          dream: new MemoryDreaming({
            generate: async () => {
              const name = 'finish_memory';
              calls.push(name);
              return {
                text: '',
                toolCalls: [{ name, arguments: {} }]
              };
            }
          })
        },
        {
          read: async () => ({
            position: upper,
            messages: [{ id: upper, role: 'user', time: 1, text: 'hello' }]
          })
        }
      );
      try {
        expect(await runtime.learn({ ...source, position, upper }, 'm', signal, 'low')).toBe(true);
      } finally {
        await runtime.close();
      }
    }
    await learn('first', 'end');
    async function advance(position: string, upper: string) {
      await pool.execute(
        'UPDATE conversation_memory_sources SET pending=1,upper_bound=? WHERE progress_id=?',
        [upper, source.progressId]
      );
      await learn(position, upper);
    }
    await advance('end', 'two');
    await advance('two', 'three');
    expect(calls).toEqual(['finish_memory', 'finish_memory', 'finish_memory']);
    expect(await store.read(1)).toEqual(before);
    // A restart after DDL but before the migration ledger write must preserve Markdown.
    const connection = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS.find((step) => step.version === 77)!.up(connection);
    } finally {
      connection.release();
    }
    expect(await store.read(1)).toEqual(before);
    const updated = await store.commit(1, before, flat + '\n- C', signal);
    await advance('three', 'four');
    expect(calls.slice(3)).toEqual(['finish_memory']);
    expect(await store.read(1)).toEqual(updated);
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('Core v77 rejects drift before changing a memory table and preserves existing rows on upgrade', async () => {
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-grouping-upgrade-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    const connection = await pool.getConnection();
    try {
      const migration = CORE_MYSQL_MIGRATIONS.find((step) => step.version === 77)!;
      await connection.query(CORE_MYSQL_SCHEMA_V64.conversation_memory!);
      await connection.execute(
        'INSERT INTO conversation_memory (user_id,revision,summary) VALUES (1,9,?)',
        [Buffer.from('fixture')]
      );
      await connection.query('ALTER TABLE conversation_memory ADD COLUMN unexpected INT');
      await expect(migration.up(connection)).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
      const [columns] = await connection.query(
        "SHOW COLUMNS FROM conversation_memory LIKE 'grouping_reviewed_revision'"
      );
      expect(columns).toHaveLength(0);
      await connection.query('ALTER TABLE conversation_memory DROP COLUMN unexpected');
      await migration.up(connection);
      const [rows] = await connection.query<mysql.RowDataPacket[]>(
        'SELECT revision,summary,grouping_reviewed_revision FROM conversation_memory'
      );
      expect(rows).toEqual([
        { revision: 9, summary: Buffer.from('fixture'), grouping_reviewed_revision: null }
      ]);
    } finally {
      connection.release();
    }
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('work signals: durable early event, producer identity, cancellation, and one receiver across restarts', async () => {
  test.setTimeout(480000);
  const { WorkSubscriptions } =
    await import('../../packages/server-core/src/work-subscriptions.js');
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-wake-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  const seen: string[] = [];
  const receiver = async (row: { id: string }) => {
    seen.push(row.id);
  };
  const service = new WorkSubscriptions(pool, { completion: receiver });
  const restart = new WorkSubscriptions(pool, { completion: receiver });
  try {
    await prepareMysqlDatabase(pool);
    await prepareMysqlDatabase(pool);
    await new MysqlServerDatabase(pool).initialize();
    const input = {
      userId: 1,
      producer: 'node',
      receiver: 'completion',
      identity: ['input'],
      context: { sessionId: 's' }
    };
    const registrations = await Promise.all([service.register(input), service.register(input)]);
    expect(registrations.filter((r) => r.created)).toHaveLength(1);
    const id = registrations[0]!.notifyId;
    await service.signal('other', id);
    expect((await service.list(1, 'completion'))[0]?.signaled).toBe(0);
    await service.signal('node', id);
    await service.signal('node', id);
    expect((await service.list(1, 'completion'))[0]?.bound).toBe(0);
    await service.bind(id, input.context, ['session', 'input']);
    const cancelled = await service.register({ ...input, identity: ['cancel'] });
    expect(await service.cancel(1, cancelled.notifyId)).toBe(true);
    service.start();
    restart.start();
    await expect.poll(() => seen.length).toBe(1);
    await Promise.all([service.close(), restart.close()]);
    expect(await service.list(1, 'completion')).toHaveLength(0);
    expect(seen).toEqual([id]);
    expect(await service.bind(id, input.context, ['session', 'input'])).toEqual({ settled: true });
    // A signal arriving inside a receiver cannot wait for the periodic recovery pass.
    const nested: string[] = [];
    const pair = new WorkSubscriptions(pool, {
      completion: async (row) => {
        nested.push(row.id);
        if (row.id === first) await pair.signal('node', second);
      }
    });
    const first = (await pair.register({ ...input, identity: ['first'] })).notifyId;
    const second = (await pair.register({ ...input, identity: ['second'] })).notifyId;
    await pair.bind(first, input.context, ['first']);
    await pair.bind(second, input.context, ['second']);
    await pair.signal('node', first);
    pair.start();
    try {
      await expect.poll(() => nested, { timeout: 2500 }).toEqual([first, second]);
    } finally {
      await pair.close();
    }
    // Revocation wins even if a previously ambiguous delivery later reports busy.
    const stale = new WorkSubscriptions(pool, {
      completion: async () => {
        await service.revalidate(['completion'], 1, 'node', async () => false);
        return 'deferred' as const;
      }
    });
    const revoked = (await stale.register({ ...input, identity: ['revoked'] })).notifyId;
    await stale.bind(revoked, input.context, ['revoked']);
    await stale.signal('node', revoked);
    await pool.execute('UPDATE work_subscriptions SET lease_until=1 WHERE id=?', [revoked]);
    stale.start();
    try {
      await expect.poll(() => stale.list(1, 'completion')).toHaveLength(0);
    } finally {
      await stale.close();
    }
    expect(await stale.receipt(1, revoked)).toBeUndefined();
    const busy = new WorkSubscriptions(pool, {
      completion: async (row) => {
        if (row.id === pendingId) throw new Error('UNKNOWN_RECEIPT');
        return 'deferred' as const;
      }
    });
    const pendingId = (await busy.register({ ...input, identity: ['unknown'] })).notifyId;
    const deferredId = (await busy.register({ ...input, identity: ['busy'] })).notifyId;
    for (const [key, id] of [
      ['unknown', pendingId],
      ['busy', deferredId]
    ] as const) {
      await busy.bind(id, input.context, [key]);
      await busy.signal('node', id);
    }
    busy.start();
    try {
      await expect
        .poll(
          async () => (await busy.list(1, 'completion')).filter((row) => row.lease_until > 0).length
        )
        .toBe(2);
    } finally {
      await busy.close();
    }
    await busy.signal('node', deferredId);
    expect(await busy.cancel(1, pendingId)).toBe(false);
    expect(await busy.cancel(1, deferredId)).toBe(true);
    const { PersonalAgentWake } =
      await import('../../packages/server-core/src/personal-agent-wake.js');
    const wake = new PersonalAgentWake(pool, {} as never, undefined, async () => undefined);
    const origin = {
      userId: 1,
      sourceNode: 'host',
      conversationId: 'chat',
      revision: 3,
      messageId: 'request'
    };
    await pool.execute(
      `INSERT INTO conversation_directory
      (user_id,node_id,conversation_id,template_id,template_name,title,title_source,created_at,last_activity_at,updated_at,source_version,directory_version,collaboration_revision)
      VALUES (1,'host','chat','tpl','A','Assistant','AUTO',1,1,1,1,1,NULL),
      (1,'host','first','tpl','A','First','AUTO',1,1,1,1,2,?),
      (1,'host','second','tpl','A','Second','AUTO',1,1,1,1,2,?)`,
      [2 ** 52 + 2, 2 ** 52 + 2]
    );
    await pool.execute(
      `INSERT INTO personal_agents(user_id,node_id,conversation_id,revision) VALUES (1,'host','chat',3)`
    );
    const start = { origin, workspaceId: 'w', clientMessageId: 'm', started: true };
    const binding = await wake.register('node', start);
    const session = { ...start, sessionId: 's' };
    await expect(wake.register('node', session)).rejects.toThrow('MESSAGE_INPUT_NOT_CONFIRMED');
    const confirmed = await wake.bind(binding, 'node', session);
    expect(confirmed).toEqual({
      subscriptionId: binding.notifyId,
      expiresAt: binding.expiresAt,
      bound: true
    });
    expect(await wake.bind(binding, 'node', session)).toEqual(confirmed);
    expect((await wake.list(origin, async () => [{ id: 'w' }])).subscriptions).toEqual([
      expect.objectContaining(confirmed)
    ]);
    for (const same of [start, session])
      expect(await wake.register('node', same)).toMatchObject({
        created: false,
        bound: true,
        notifyId: binding.notifyId
      });
    expect(
      await wake.register('node', { ...session, sessionId: 'other', started: false })
    ).toMatchObject({ created: true });
    const detach = async (node: string, sessionId: string) => {
      expect([node, sessionId]).toEqual(['node', 's']);
    };
    for (const row of (await wake.list(origin, async () => [])).subscriptions)
      expect(row).not.toHaveProperty('sessionId');
    expect(await wake.cancel(origin, binding.notifyId, detach)).toMatchObject({ cancelled: true });
    await service.signal('node', binding.notifyId);
    expect(await service.list(1, 'pa.completion')).toHaveLength(1);
    // Two conversations can have the same directory generation and follow the same input.
    const returned: string[] = [];
    const workspaceOrigin = { ...origin, sourceWorkspace: 'source' };
    const worker = new PersonalAgentWake(
      pool,
      {} as never,
      undefined,
      async () => {
        throw Error('Unexpected Chat read');
      },
      undefined,
      {
        read: async (caller, command) => {
          expect(caller).toEqual(workspaceOrigin);
          expect(command).toMatchObject({
            action: 'history',
            clientMessageId: 'm',
            sessionId: 's'
          });
          return { status: 'SUCCEEDED' };
        },
        deliver: async (caller, id, prompt) => {
          expect(caller).toEqual(workspaceOrigin);
          expect(prompt).toContain('SUCCEEDED');
          returned.push(id);
        }
      }
    );
    const work = { ...session, origin: workspaceOrigin };
    const workBinding = await worker.register('node', work);
    await worker.bind(workBinding, 'node', work);
    await expect(worker.cancel(origin, workBinding.notifyId, detach)).rejects.toThrow(
      'SUBSCRIPTION_NOT_CANCELLABLE'
    );
    await worker.subscriptions.signal('node', workBinding.notifyId);
    worker.subscriptions.start();
    try {
      await expect.poll(() => returned).toEqual([workBinding.notifyId]);
      await worker.subscriptions.signal('node', workBinding.notifyId);
      await expect
        .poll(() => worker.list(workspaceOrigin, async () => [{ id: 'w' }]))
        .toEqual({ subscriptions: [] });
    } finally {
      await worker.subscriptions.close();
    }
    expect(returned).toEqual([workBinding.notifyId]);
    const firstChat = { ...origin, conversationId: 'first', revision: 2 ** 52 + 2 };
    const secondChat = { ...firstChat, conversationId: 'second' };
    const own = await wake.register('node', { ...session, origin: firstChat });
    const other = await wake.register('node', { ...session, origin: secondChat });
    expect(other.notifyId).not.toBe(own.notifyId);
    expect((await wake.list(firstChat, async () => [{ id: 'w' }])).subscriptions).toEqual([
      expect.objectContaining({ subscriptionId: own.notifyId })
    ]);
    await expect(wake.cancel(secondChat, own.notifyId, detach)).rejects.toThrow(
      'SUBSCRIPTION_NOT_CANCELLABLE'
    );
    await wake.cancel(firstChat, own.notifyId, detach);
    await wake.cancel(secondChat, other.notifyId, detach);
    const registration = {
      origin,
      workspaceId: 'w',
      sessionId: 's',
      runId: 'run',
      approvalId: 'a',
      clientMessageId: 'm',
      expiresAt: Date.now() + 30000
    };
    const receiverWake = new PersonalAgentWake(
      pool,
      {} as never,
      async () => origin.revision,
      async () => undefined
    );
    const pending = await Promise.all([
      receiverWake.approval('node', registration),
      receiverWake.approval('node', registration)
    ]);
    expect(pending[0]?.notifyId).toBeTruthy();
    expect(pending[0]).toEqual(pending[1]);
    expect(await service.list(1, 'pa.approval')).toHaveLength(1);
    expect(
      await receiverWake.approval('node', { ...registration, expiresAt: Date.now() - 1 })
    ).toEqual({});
  } finally {
    await service.close();
    await restart.close();
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('Project memory: mixed learning, scoped recall, move and deletion', async () => {
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-scope-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await prepareMysqlDatabase(pool);
    await new MysqlServerDatabase(pool).initialize();
    await pool.query(
      `INSERT INTO conversation_directory (user_id,node_id,conversation_id,template_id,template_name,title,title_source,created_at,last_activity_at,updated_at,source_version,directory_version) VALUES (1,'a','origin','first','A','test','AUTO',1,1,1,1,1),(1,'a','other','first','A','other','AUTO',1,1,1,1,1)`
    );
    const projects = new ConversationProjectStore(pool),
      entries = new ConversationEntryStore(pool, removeMemorySource);
    for (const id of ['pine', 'oak'])
      await projects.createProject(1, { id, name: id, createdAt: 1 });
    const move = (id: string, projectId: string) =>
      entries.updateConversation(1, 'a', id, { projectId }, 3, 'first');
    await move('origin', 'pine');
    await move('other', 'oak');
    const service = new MemoryService(pool, randomBytes(32), {} as never);
    const s = { nodeId: 'a', conversationId: 'origin' };
    const runtime = new MemoryRuntime(service, {
      read: async (_owner, input) => ({
        messages: [{ id: 'msg', role: 'user', time: 2, text: 'Brief answers. Pine uses quartz.' }],
        position: input.kind === 'learn' ? input.upper : 'end'
      })
    });
    expect(await runtime.prepareContext(1, s)).toEqual({ projectContext: { name: 'pine' } });
    await service.configure({ enabled: true, modelId: 'model', reasoningEffort: 'low' });
    const before = await runtime.prepare(1, s);
    await runtime.report('a', {
      kind: 'memory',
      conversationId: 'origin',
      userId: 1,
      templateId: 'first',
      version: 1,
      memory: { progressId: before!.progressId, recallId: before!.recallId, clientMessageId: 'end' }
    });
    const group = (content: string) => ({
      cues: [{ content, keywords: ['sample'], messages: [1] }],
      retire: []
    });
    const calls = [
      ['edit_cues', { personal: group('Brief answers'), project: group('Use quartz') }],
      [
        'edit_items',
        {
          personal: [{ section: 'communication', items: ['Brief answers'], replace: [] }],
          project: [{ section: 'decisions', items: ['Use quartz'], replace: [] }]
        }
      ],
      ['finish_memory', {}]
    ] as const;
    let step = 0;
    const fake = new MemoryDreaming({
      generate: async () => {
        const [name, args] = calls[step++]!;
        return { toolCalls: [{ name, arguments: args }] } as never;
      }
    });
    service.dream.learn = async (...args) => {
      expect(args[6]?.history).toEqual([]);
      throw new Error('first learning failed');
    };
    const [source] = await service.store.pendingSources(Date.now() + 10);
    await expect(runtime.learn(source!, 'model', service.signal, 'low')).rejects.toThrow(
      'first learning failed'
    );
    expect((await service.snapshot(1, 'pine')).revision).toBe(0);
    expect(await service.store.pendingSources(Date.now() + 600000)).toHaveLength(0);
    const resumed = await runtime.prepare(1, s);
    await runtime.report('a', {
      kind: 'memory',
      conversationId: 'origin',
      userId: 1,
      templateId: 'first',
      version: 2,
      memory: {
        progressId: resumed!.progressId,
        recallId: resumed!.recallId,
        clientMessageId: 'later'
      }
    });
    const [retry] = await service.store.pendingSources(Date.now() + 10);
    expect(retry).toMatchObject({ position: source!.position, upper: 'later' });
    expect(await service.store.claimSource(source!)).toBe(false);
    service.dream.learn = async (...args) => {
      expect(args[6]?.history).toEqual([]);
      return fake.learn(...args);
    };
    expect(await runtime.learn(retry!, 'model', service.signal, 'low')).toBe(true);
    expect(step).toBe(3);
    const first = await runtime.prepareContext(1, s);
    expect(first.projectContext).toEqual({
      name: 'pine',
      summary: '# Key decisions\n- Use quartz'
    });
    expect(first.memory?.summary).toContain('Brief answers');
    const other = await runtime.prepareContext(1, { ...s, conversationId: 'other' });
    const recall = (recallId: string) => runtime.recall('a', { recallId, keywords: ['sample'] });
    expect(JSON.stringify(await recall(other.memory!.recallId))).not.toContain('quartz');
    expect(JSON.stringify(await recall(first.memory!.recallId))).toContain('quartz');
    expect(other.projectContext).toEqual({ name: 'oak', summary: '' });
    await runtime.report('a', {
      kind: 'memory',
      conversationId: 'other',
      userId: 1,
      templateId: 'first',
      version: 1,
      memory: {
        progressId: other.memory!.progressId,
        recallId: other.memory!.recallId,
        clientMessageId: 'end'
      }
    });
    const noChanges = new MemoryDreaming({
      generate: async () =>
        ({
          toolCalls: [{ name: 'finish_memory', arguments: {} }]
        }) as never
    });
    service.dream.learn = async (...args) => {
      expect(args[6]?.history).toEqual([]);
      return noChanges.learn(...args);
    };
    const [next] = await service.store.pendingSources(Date.now() + 10);
    expect(next?.projectId).toBe('oak');
    expect(await runtime.learn(next!, 'model', service.signal, 'low')).toBe(true);
    expect(await service.snapshot(1, 'oak')).toMatchObject({ revision: 1, summary: '' });
    expect(await service.store.pendingSources(Date.now() + 600000)).toEqual([]);
    expect(await runtime.learn(next!, 'model', service.signal, 'low')).toBe(false);
    await expect(service.snapshot(2, 'pine')).rejects.toThrow('CONVERSATION_PROJECT_NOT_FOUND');
    const personal = await service.store.read(1);
    const saved = await service.store.readProject(1, 'pine');
    await expect(
      service.store.commit(1, personal, '# About me\n- Replacement', service.signal, async (db) => {
        await service.store.writeProject(db, 1, saved, '# Key decisions\n- Replacement');
        throw new Error('abort batch');
      })
    ).rejects.toThrow('abort batch');
    expect(await service.store.readProject(1, 'pine')).toEqual(saved);
    expect(await service.store.read(1)).toEqual(personal);
    // Interleave a move and a change to the old project immediately after binding the source.
    const prepareSource = service.store.prepareSource.bind(service.store);
    service.store.prepareSource = async (...args) => {
      const bound = await prepareSource(...args);
      await move('origin', 'oak');
      await service.store.commitProject(1, saved, '# Key decisions\n- After move', service.signal);
      return bound;
    };
    const inFlight = await runtime.prepareContext(1, s);
    service.store.prepareSource = prepareSource;
    expect(inFlight.projectContext).toEqual(first.projectContext);
    expect((await runtime.prepareContext(1, s)).projectContext).toEqual(other.projectContext);
    await expect(recall(first.memory!.recallId)).rejects.toThrow('MEMORY_DISABLED');
    await move('origin', 'pine');
    expect((await service.snapshot(1, 'pine')).revision).toBe(2);
    await expect(service.revise(1, 0, 'stale', 'pine')).rejects.toThrow('MEMORY_CONFLICT');
    expect(await service.store.index(1, 'pine')).toHaveLength(1);
    await projects.deleteProject(1, 'pine', 9);
    expect(await service.store.index(1, 'pine')).toHaveLength(0);
    expect(await service.store.index(1)).toHaveLength(1);
    const ungrouped = await runtime.prepareContext(1, s);
    expect(ungrouped.projectContext).toBeUndefined();
    await move('origin', 'oak');
    await expect(recall(ungrouped.memory!.recallId)).rejects.toThrow('MEMORY_DISABLED');
    await expect(service.snapshot(1, 'pine')).rejects.toThrow('CONVERSATION_PROJECT_NOT_FOUND');
    await projects.createProject(1, { id: 'cedar', name: 'cedar', createdAt: 10 });
    await move('origin', 'cedar');
    await move('other', 'cedar');
    // Moving a different chat must invalidate its historical contribution, even
    // though the active source and both summary revisions are unchanged.
    const trigger = await runtime.prepare(1, { ...s, conversationId: 'other' });
    await runtime.report('a', {
      kind: 'memory',
      conversationId: 'other',
      userId: 1,
      templateId: 'first',
      version: 2,
      memory: {
        progressId: trigger!.progressId,
        recallId: trigger!.recallId,
        clientMessageId: 'race'
      }
    });
    const [race] = await service.store.pendingSources(Date.now() + 10);
    service.dream.learn = async (...args) => {
      expect(args[6]?.history).toEqual([{ personalCandidate: 1 }]);
      await move('origin', 'oak');
      return noChanges.learn(...args);
    };
    await expect(runtime.learn(race!, 'model', service.signal, 'low')).rejects.toThrow(
      'MEMORY_CONFLICT'
    );
    expect((await service.snapshot(1, 'cedar')).revision).toBe(0);
    await move('origin', 'cedar');
    for (const version of [3, 4]) {
      const context = await runtime.prepare(1, s);
      await runtime.report('a', {
        kind: 'memory',
        conversationId: 'origin',
        userId: 1,
        templateId: 'first',
        version,
        memory: {
          progressId: context!.progressId,
          recallId: context!.recallId,
          clientMessageId: 'cedar' + version
        }
      });
      const [pending] = await service.store.pendingSources(Date.now() + 10);
      service.dream.learn = async (...args) => {
        expect(args[6]?.history).toEqual(version === 3 ? [{ personalCandidate: 1 }] : undefined);
        expect(args[4].candidates[0]?.content).toBe('Brief answers');
        return noChanges.learn(...args);
      };
      expect(await runtime.learn(pending!, 'model', service.signal, 'low')).toBe(true);
      expect((await service.snapshot(1, 'cedar')).revision).toBe(1);
    }
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('Core v84 preflights both memory tables and resumes after the first ALTER', async () => {
  const target = resolvePlaywrightTestDatabase(
    `${process.env['MAR_TEST_RUN_ID']}-project-upgrade-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    const connection = await pool.getConnection();
    try {
      const migration = CORE_MYSQL_MIGRATIONS.find((step) => step.version === 84)!;
      await connection.query(CORE_MYSQL_SCHEMA_V64.conversation_projects!);
      await connection.query(CORE_MYSQL_SCHEMA_V64.conversation_memory_cues!);
      await connection.query(
        "INSERT INTO conversation_projects(id,owner_user_id,name,created_at) VALUES ('p',1,'Pine',1)"
      );
      await connection.query('ALTER TABLE conversation_memory_cues ADD COLUMN unexpected INT');
      await expect(migration.up(connection)).rejects.toThrow('SERVER_DATABASE_SCHEMA_MISMATCH');
      expect(
        (
          await connection.query("SHOW COLUMNS FROM conversation_projects LIKE 'memory_revision'")
        )[0]
      ).toHaveLength(0);
      await connection.query('ALTER TABLE conversation_memory_cues DROP COLUMN unexpected');
      await connection.query(
        'ALTER TABLE conversation_projects ADD COLUMN memory_revision bigint unsigned NOT NULL DEFAULT 0, ADD COLUMN memory_summary blob'
      );
      await migration.up(connection);
      await migration.up(connection);
      expect(
        (
          await connection.query(
            'SELECT name,memory_revision,memory_summary FROM conversation_projects'
          )
        )[0]
      ).toEqual([{ name: 'Pine', memory_revision: 0, memory_summary: null }]);
    } finally {
      connection.release();
    }
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});
