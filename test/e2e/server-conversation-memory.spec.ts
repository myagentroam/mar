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
import { removeMemorySource } from '../../packages/server-core/src/memory/memory-store.js';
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
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const change =
      ++calls === 1
        ? {
            cues: [
              {
                content: 'Private cue',
                updateSummary: true,
                messages: [1],
                keywords: ['BM25', 'ranking']
              }
            ],
            retire: []
          }
        : {
            patch:
              calls === 2
                ? '*** Begin Patch\n*** Add File: memory.md\n+Private summary\n*** End Patch'
                : '*** Begin Patch\n*** Update File: memory.md\n@@\n-Private summary\n+Updated summary\n*** End Patch'
          };
    const events = [
      { type: 'message_start', message: { id: randomUUID(), usage: { input_tokens: 30 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'tool',
          name: JSON.parse(body).tools[0].name,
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
      authorizeCredential: async () => {},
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
    const directory = new ConversationDirectoryService(
      pool,
      async (id) => id === 1,
      () => {}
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
    const revoked = new ConversationDirectoryService(
      pool,
      async () => false,
      () => {}
    );
    expect(await revoked.personalAgent(actor)).toEqual({ bound: true, revision: 1, item: null });
    await expect(
      directory.setPersonalAgent({ userId: 2 }, { revision: 0, target: targetAddress })
    ).rejects.toThrow('CONVERSATION_NOT_FOUND');
    expect(bound).toMatchObject({ bound: true, revision: 1, item: { id: 'origin' } });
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
    await directory.setPersonalAgent(actor, { revision: 1, target: null });
    expect(await directory.allowedConversationCleanup('a', cleanupTargets)).toEqual(['origin']);
    await entries.updateConversation(1, 'a', 'origin', { pinned: true }, 4, 'first');
    expect(await directory.allowedConversationCleanup('a', cleanupTargets)).toEqual([]);
    await entries.updateConversation(1, 'a', 'origin', { pinned: false }, 5, 'first');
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
    expect(await memory.store.pendingSources(cutoff)).toEqual([source]);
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
    expect(await memory.store.pendingSources(Date.now() - 300000)).toEqual([source]);
    await runtime.learn(source, 'model', memory.signal, 'low');
    await runtime.report('a', change);
    await runtime.learn(source, 'model', memory.signal, 'low');
    expect(calls).toBe(2);
    await entries.updateConversation(1, 'a', 'origin', { projectId: null }, 4, 'first');
    await projects.deleteProject(1, 'project', 5);
    const second = await runtime.prepare(1, { nodeId: 'b', conversationId: 'new' });
    expect(second?.summary).toBe('Private summary');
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
      summary: 'Updated summary',
      revision: 2
    });
    await expect(memory.revise(2, 0, 'not allowed')).rejects.toThrow('MEMORY_MODEL_FORBIDDEN');
    expect(calls).toBe(3);
    const [usage] = await pool.query<mysql.RowDataPacket[]>(
      'SELECT user_id,source_node_id,record FROM model_usage_records'
    );
    expect(usage).toHaveLength(3);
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
    expect((await queryService.records(1, filter)).records).toHaveLength(3);
    expect((await queryService.records(2, filter)).records).toHaveLength(0);
    // Two sources reviewed the same cue. A cue-only rewrite does not bump the
    // summary revision, but must invalidate the other source's stale batch.
    const snapshot = await memory.store.read(1);
    const ranked = await memory.store.index(1);
    const candidates = await memory.store.bodies(1, ranked);
    const next = { ...source, position: '#start:next', upper: 'last' };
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
    expect(await memory.store.pendingSources(Date.now())).toContainEqual(next);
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
      upper: 'later'
    });
    await memory.store.deferSource({ ...other, upper: 'later' });
    expect(await memory.store.pendingSources(settledAt)).toEqual([]);
    await rewrite(other, 'Revised cue');
    expect(await memory.store.pendingSources(Date.now() - 300000)).toEqual([]);
    expect(await memory.store.pendingSources(Date.now())).toContainEqual({
      ...other,
      position: 'other',
      upper: 'later'
    });
    await expect(rewrite(next, 'Stale cue')).rejects.toThrow('MEMORY_CONFLICT');
    expect(await memory.store.bodies(1, ranked)).toEqual([]);
    expect(await memory.store.read(1)).toEqual(snapshot);
    await expect(runtime.recall('b', query)).resolves.toMatchObject({
      results: [{ nodeId: 'a', conversationId: 'origin' }]
    });
    await directory.setPersonalAgent(actor, { revision: 2, target: targetAddress });
    await entries.removeConversation(1, 'a', 'origin');
    expect(await directory.personalAgent(actor)).toEqual({ bound: false, revision: 4, item: null });
    const before = reads;
    await expect(runtime.recall('b', query)).resolves.toEqual({
      results: [{ cue: 'Revised cue', occurredAt: 1 }]
    });
    expect(reads).toBe(before);
    expect(await memory.store.index(2)).toEqual([]);
    expect(await memory.store.pendingSources(Date.now() + 1)).toEqual([
      { ...other, position: 'other', upper: 'later' }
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
    expect(resumed?.summary).toBe('Updated summary');
    expect(resumed?.progressId).not.toBe(run.progressId);
    await expect(runtime.recall('b', query)).rejects.toThrow('MEMORY_DISABLED');
    expect(calls).toBe(3);
    await memory.configure({ enabled: false, modelId: null, reasoningEffort: null });
    expect(await memory.snapshot(1)).toMatchObject({
      personalEnabled: true,
      systemEnabled: false,
      summary: ''
    });
    await expect(runtime.recall('b', { ...query, recallId: resumed!.recallId })).rejects.toThrow();
    await expect(memory.revise(1, 2, 'unavailable')).rejects.toThrow('MEMORY_DISABLED');
    expect(await memory.store.index(1)).toHaveLength(1);
    expect((await memory.store.read(1)).summary).toBe('Updated summary');
    await runtime.close();
  } finally {
    upstream.closeAllConnections();
    upstream.close();
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});
