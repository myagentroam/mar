import { activeDirectory, homes } from './support/session-store-fixture.js';
import { spawnSync } from 'node:child_process';
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';

describe('JSONL session store', () => {
  it('retains the physical writer lock for background cells while allowing only the owning Agent to take over', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cell-writer-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const releases: (() => Promise<void>)[] = [];
    try {
      const session = await store.createSession({ workspace: home });
      const owner = {};
      const first = await store.acquireSessionLease(session.id, owner);
      releases.push(first);
      const cell = await store.retainSessionLease(session.id, owner);
      releases.push(cell);
      await first();
      const lock = join(home, '.mar', 'agent', 'sessions', session.id, 'lock');
      const external = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        'import { openSync, closeSync } from "node:fs"; try { closeSync(openSync(process.argv[1], "wx")); process.exitCode = 1; } catch (error) { if (error.code !== "EEXIST") throw error; }',
        lock
      ]);
      expect(external.status).toBe(0);
      await expect(store.acquireSessionLease(session.id, {})).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_LOCKED'
      });
      await expect(store.acquireSessionLease(session.id)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_LOCKED'
      });
      const second = await store.acquireSessionLease(session.id, owner);
      releases.push(second);
      await expect(store.acquireSessionLease(session.id, owner)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_LOCKED'
      });
      await cell();
      await access(lock);
      await second();
      await expect(access(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      const other = await store.acquireSessionLease(session.id, {});
      releases.push(other);
      await other();
    } finally {
      for (const release of releases.reverse()) await release();
      await store.close();
    }
  });
  it('serializes concurrent cell commits and background records without losing state or sequence identities', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cell-state-race-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    try {
      const session = await store.createSession({ workspace: home });
      const baseline = await store.readCodeModeState(session.id);
      const commits = await Promise.allSettled(
        [1, 2].map((value) =>
          store.commitCodeModeState(session.id, [{ operation: 'set', key: 'value', value }], {
            executionId: `e${value}`,
            turnId: `t${value}`,
            expectedState: baseline
          })
        )
      );
      expect(commits.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(commits.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { code: 'MAR_AGENT_CODE_STATE_CONFLICT' }
      });
      expect(await store.readCodeModeState(session.id)).toEqual([{ key: 'value', value: 1 }]);
      await Promise.all(
        Array.from({ length: 10 }, (_, value) =>
          store.append(session.id, { type: 'test.background', payload: { value } })
        )
      );
      const records = await store.read(session.id);
      expect(new Set(records.map((record) => record.sequence)).size).toBe(records.length);
      expect(records.map((record) => record.sequence)).toEqual(
        [...records.map((record) => record.sequence)].sort((a, b) => a - b)
      );
    } finally {
      await store.close();
    }
  });
  it('keeps Code Mode state transactional across restart, compact, fork, rollback and clear', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-code-state-home-'));
    homes.push(home);
    let store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home, title: 'Code state' });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'first' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.commitCodeModeState(
      session.id,
      [
        { operation: 'set', key: 'count', value: 1 },
        { operation: 'set', key: 'privateStateKey', value: { payload: 'privateStateValue' } }
      ],
      { executionId: 'execution-1', turnId: 'turn-1' }
    );
    await store.compact(session.id, {
      summary: 'A compact summary that does not contain Code Mode state.',
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    const { contextRecords } = await store.readExecutionState(session.id);
    const { messages } = await restoreMessages(store, session.id, contextRecords, {
      includeImages: false
    });
    expect(JSON.stringify(messages)).toContain('A compact summary');
    expect(JSON.stringify(messages)).not.toMatch(/privateStateKey|privateStateValue/u);
    await expect(store.readCodeModeState(session.id)).resolves.toEqual([
      { key: 'count', value: 1 },
      { key: 'privateStateKey', value: { payload: 'privateStateValue' } }
    ]);
    await store.commitCodeModeState(session.id, [{ operation: 'set', key: 'count', value: 3 }], {
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.close();

    store = await JsonlSessionStore.open(home);
    await expect(store.readCodeModeState(session.id)).resolves.toEqual([
      { key: 'count', value: 3 },
      { key: 'privateStateKey', value: { payload: 'privateStateValue' } }
    ]);
    const forked = await store.forkSession(session.id, {
      boundaryTurnId: 'turn-1',
      title: 'Code state fork'
    });
    await expect(store.readCodeModeState(forked.id)).resolves.toEqual([
      { key: 'count', value: 3 },
      { key: 'privateStateKey', value: { payload: 'privateStateValue' } }
    ]);

    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'second' },
      executionId: 'execution-2',
      turnId: 'turn-2'
    });
    await store.commitCodeModeState(
      session.id,
      [
        { operation: 'set', key: 'count', value: 2 },
        { operation: 'delete', key: 'privateStateKey' }
      ],
      { executionId: 'execution-2', turnId: 'turn-2' }
    );
    await expect(store.readCodeModeState(session.id)).resolves.toEqual([
      { key: 'count', value: 2 }
    ]);

    await store.rollbackSession(session.id, { boundaryTurnId: 'turn-1' });
    await expect(store.readCodeModeState(session.id)).resolves.toEqual([
      { key: 'count', value: 3 },
      { key: 'privateStateKey', value: { payload: 'privateStateValue' } }
    ]);
    await store.clearSession(session.id);
    await expect(store.readCodeModeState(session.id)).resolves.toEqual([]);
    await store.close();
  });
  it('projects the latest execution model and rebuilds it across rollback and clear', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-session-model-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home, title: 'Model state' });
    await store.append(session.id, {
      type: 'execution.header',
      payload: {
        modelId: 'model-one',
        modelName: 'Model One',
        reasoningEffort: 'high'
      },
      executionId: 'execution-one',
      turnId: 'turn-one'
    });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'first' },
      executionId: 'execution-one',
      turnId: 'turn-one'
    });
    await store.append(session.id, {
      type: 'execution.header',
      payload: {
        modelId: 'model-two',
        modelName: 'Model Two',
        upstreamModelId: 'provider-two',
        reasoningEffort: 'xhigh'
      },
      executionId: 'execution-two',
      turnId: 'turn-two'
    });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'second' },
      executionId: 'execution-two',
      turnId: 'turn-two'
    });

    await expect(store.list()).resolves.toMatchObject({
      sessions: [
        expect.objectContaining({
          id: session.id,
          modelId: 'model-two',
          modelName: 'Model Two',
          upstreamModelId: 'provider-two',
          reasoningEffort: 'xhigh'
        })
      ]
    });

    await expect(store.executionConfiguration(session.id)).resolves.toMatchObject({
      upstreamModelId: 'provider-two'
    });
    await store.rollbackSession(session.id, { boundaryTurnId: 'turn-one' });
    expect((await store.listSnapshot())[0]).not.toHaveProperty('upstreamModelId');
    await expect(store.list()).resolves.toMatchObject({
      sessions: [
        expect.objectContaining({
          id: session.id,
          modelId: 'model-one',
          modelName: 'Model One',
          reasoningEffort: 'high'
        })
      ]
    });

    await store.clearSession(session.id);
    expect((await store.list()).sessions[0]).not.toHaveProperty('modelId');
    await store.close();
  });
  it('backfills the latest execution model for an existing session index', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-session-model-backfill-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home, title: 'Legacy model index' });
    await store.append(session.id, {
      type: 'execution.header',
      payload: {
        modelId: 'persisted-model',
        modelName: 'Persisted Model',
        reasoningEffort: 'max'
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.close();

    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8')) as {
      sessions: Array<{
        id: string;
        resume?: Record<string, unknown>;
      }>;
    };
    const persisted = index.sessions.find((candidate) => candidate.id === session.id);
    delete persisted?.resume?.executionModelIndexed;
    delete persisted?.resume?.modelId;
    delete persisted?.resume?.modelName;
    delete persisted?.resume?.reasoningEffort;
    await writeFile(indexPath, JSON.stringify(index));

    const reopened = await JsonlSessionStore.open(home);
    await reopened.updateTitle(session.id, 'Legacy model index renamed');
    await expect(reopened.executionConfiguration(session.id)).resolves.toEqual({
      modelId: 'persisted-model',
      modelName: 'Persisted Model',
      reasoningEffort: 'max'
    });
    await expect(reopened.list()).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: session.id, modelId: 'persisted-model' })]
    });
    await reopened.close();
  });
  it('lists all sessions by default and queries persisted relations explicitly', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-session-source-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const root = await store.createSession({ workspace: home, title: 'Root' });
    const child = await store.createSession({
      workspace: home,
      title: 'Child',
      source: {
        type: 'subagent',
        parentSessionId: root.id,
        rootSessionId: root.id,
        parentExecutionId: 'parent-execution',
        role: 'explore',
        description: 'Inspect persisted state'
      }
    });
    const secondChild = await store.createSession({
      workspace: home,
      title: 'Second child',
      source: {
        type: 'subagent',
        parentSessionId: root.id,
        rootSessionId: root.id,
        parentExecutionId: 'parent-execution',
        role: 'explore',
        description: 'Second child'
      }
    });
    const nested = await store.createSession({
      workspace: home,
      title: 'Nested',
      source: {
        type: 'subagent',
        parentSessionId: child.id,
        rootSessionId: root.id,
        parentExecutionId: 'child-execution',
        role: 'general-purpose',
        description: 'Nested compatibility fixture'
      }
    });

    expect(new Set((await store.list()).sessions.map((session) => session.id))).toEqual(
      new Set([root.id, child.id, secondChild.id, nested.id])
    );
    await expect(store.list({ source: 'user' })).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: root.id, source: { type: 'user' } })]
    });
    expect(
      new Set(
        (await store.list({ parentSessionId: root.id })).sessions.map((session) => session.id)
      )
    ).toEqual(new Set([child.id, secondChild.id]));
    await expect(
      store.list({ source: 'subagent', parentSessionId: root.id })
    ).resolves.toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({
          id: child.id,
          source: expect.objectContaining({
            type: 'subagent',
            parentSessionId: root.id,
            rootSessionId: root.id
          })
        })
      ])
    });
    await expect(store.listSubagentChildren(root.id)).resolves.toMatchObject([
      expect.objectContaining({ id: child.id }),
      expect.objectContaining({ id: secondChild.id })
    ]);
    await expect(store.list({ source: 'subagent', rootSessionId: root.id })).resolves.toMatchObject(
      {
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: child.id }),
          expect.objectContaining({ id: nested.id })
        ])
      }
    );
    await expect(store.getSession(child.id)).resolves.toMatchObject({
      id: child.id,
      source: expect.objectContaining({
        type: 'subagent',
        parentSessionId: root.id,
        rootSessionId: root.id
      })
    });
    await store.close();

    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8')) as {
      sessions: Array<{ id: string; source?: unknown }>;
    };
    const rootIndex = index.sessions.find((session) => session.id === root.id);
    delete rootIndex?.source;
    await writeFile(indexPath, JSON.stringify(index));
    const reopened = await JsonlSessionStore.open(home);
    await expect(reopened.getSession(root.id)).resolves.toMatchObject({ source: { type: 'user' } });
    await reopened.close();
  });
  it('persists ordinary parent relationships and traverses mixed legacy and ordinary children', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-parent-relation-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const root = await store.createSession({ workspace: home });
    const child = await store.createSession({
      workspace: home,
      source: { type: 'user', parentSessionId: root.id }
    });
    const nested = await store.createSession({
      workspace: home,
      source: {
        type: 'subagent',
        parentSessionId: child.id,
        rootSessionId: root.id,
        parentExecutionId: 'execution',
        role: 'explore',
        description: 'Legacy child'
      }
    });
    await expect(
      store.createSession({
        workspace: home,
        source: { type: 'user', parentSessionId: '00000000-0000-4000-8000-000000000000' }
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_NOT_FOUND' });
    await store.close();
    const reopened = await JsonlSessionStore.open(home);
    expect(
      (await reopened.list({ parentSessionId: root.id })).sessions.map((item) => item.id)
    ).toEqual([child.id]);
    expect(new Set(await reopened.sessionTree(root.id))).toEqual(
      new Set([root.id, child.id, nested.id])
    );
    await expect(reopened.getSession(child.id)).resolves.toMatchObject({
      source: { type: 'user', parentSessionId: root.id }
    });
    await reopened.close();
  });
  it('deletes only the explicitly admitted session members', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-session-tree-delete-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const root = await store.createSession({ workspace: home, title: 'Root' });
    const child = await store.createSession({
      workspace: home,
      title: 'Child',
      source: {
        type: 'subagent',
        parentSessionId: root.id,
        rootSessionId: root.id,
        parentExecutionId: 'parent-execution',
        role: 'general-purpose',
        description: 'Child'
      }
    });
    const nested = await store.createSession({
      workspace: home,
      title: 'Nested',
      source: {
        type: 'subagent',
        parentSessionId: child.id,
        rootSessionId: root.id,
        parentExecutionId: 'child-execution',
        role: 'explore',
        description: 'Nested'
      }
    });

    const maintenance = await store.acquireSessionMaintenance(root.id, 'delete', undefined, [
      root.id,
      child.id,
      nested.id
    ]);
    await expect(store.delete(root.id, maintenance)).resolves.toEqual({ deleted: true });
    await maintenance.release();
    await expect(store.list()).resolves.toEqual({ sessions: [] });
    await expect(store.list({ source: 'subagent', rootSessionId: root.id })).resolves.toEqual({
      sessions: []
    });
    await expect(access(join(home, '.mar', 'agent', 'sessions', child.id))).rejects.toThrow();
    await expect(access(join(home, '.mar', 'agent', 'sessions', nested.id))).rejects.toThrow();
    await store.close();
  });
  it('does not infer deletion members from the stored parent snapshot', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-session-delete-member-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const root = await store.createSession({ workspace: home });
    const child = await store.createSession({
      workspace: home,
      source: {
        type: 'subagent',
        parentSessionId: root.id,
        rootSessionId: root.id,
        parentExecutionId: 'execution',
        role: 'explore',
        description: 'Child'
      }
    });
    await expect(store.delete(root.id)).resolves.toEqual({ deleted: true });
    await expect(store.getSession(child.id)).resolves.toMatchObject({ id: child.id });
    await store.close();
  });
  it('deletes a persisted session through the public SDK catalog', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-catalog-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.delete(session.id)).resolves.toEqual({ deleted: true });
    expect((await catalog.list()).sessions).toEqual([]);
    await catalog.close();
  });
  it('deletes only explicitly handed-off catalog members in one operation', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-catalog-members-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const root = await store.createSession({ workspace: home });
    const child = await store.createSession({
      workspace: home,
      source: { type: 'user', parentSessionId: root.id }
    });
    const retained = await store.createSession({ workspace: home });
    await store.close();
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.deleteMembers([])).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_INVALID'
    });
    await expect(catalog.deleteMembers([root.id, root.id])).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_INVALID'
    });
    await expect(catalog.deleteMembers([child.id, root.id])).resolves.toEqual({ deleted: true });
    expect((await catalog.list()).sessions.map(({ id }) => id)).toEqual([retained.id]);
    await catalog.close();
  });
  it('removes a stale index entry when its session directory is already missing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-catalog-stale-session-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.close();
    await rm(join(home, '.mar', 'agent', 'sessions', session.id), {
      recursive: true,
      force: true
    });

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.delete(session.id)).resolves.toEqual({ deleted: false });
    await expect(catalog.list()).resolves.toEqual({ sessions: [] });
    await catalog.close();
  });
  it('pages recoverable conversation entries through the public SDK catalog', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-history-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, {
      type: 'turn.user',
      payload: {
        prompt: 'hello',
        clientMessageId: 'client-message',
        images: [{ name: 'diagram.png', mimeType: 'image/png', byteSize: 3 }]
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.append(session.id, {
      type: 'message.completed',
      payload: {
        type: 'message.completed',
        eventId: 'event',
        sequence: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: session.id,
        executionId: 'execution',
        turnId: 'turn',
        phase: 'final_answer',
        text: 'world'
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.history(session.id)).resolves.toMatchObject({
      entries: [
        {
          kind: 'user',
          turnId: 'turn',
          text: 'hello',
          clientMessageId: 'client-message',
          images: [{ name: 'diagram.png', mimeType: 'image/png', byteSize: 3 }]
        },
        { kind: 'event', event: { type: 'message.completed', text: 'world' } }
      ]
    });
    await expect(catalog.history(session.id, { cursor: 'not-a-cursor' })).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await expect(catalog.history(session.id, { cursor: '1e2' })).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await catalog.close();
  });
  it.each(['RUNNING', 'COMPLETED', 'FAILED'] as const)(
    'projects legacy hosted %s into standard tools at the SDK catalog boundary',
    async (status) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-legacy-hosted-home-'));
      homes.push(home);
      const store = await JsonlSessionStore.open(home);
      const session = await store.createSession({ workspace: home });
      const sources = Array.from({ length: 21 }, (_, index) => ({
        url: `https://example.test/${index}`
      }));
      await store.append(session.id, {
        type: 'hosted_tool.updated',
        executionId: 'execution',
        turnId: 'turn',
        payload: {
          type: 'hosted_tool.updated',
          eventId: 'legacy-hosted',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: session.id,
          executionId: 'execution',
          turnId: 'turn',
          itemId: 'legacy-web',
          kind: 'WEB_SEARCH',
          status,
          summary: { query: 'stored query', sources }
        }
      });
      await store.close();
      const eventsPath = join(await activeDirectory(home, session.id), 'events-000001.jsonl');
      const original = await readFile(eventsPath, 'utf8');
      const catalog = await openAgentSessionCatalog({ homeDirectory: home });
      try {
        const page = await catalog.history(session.id, { limit: 1 });
        const events = page.entries.flatMap((entry) =>
          entry.kind === 'event' ? [entry.event] : []
        );
        expect(events[0]).toMatchObject({
          type: 'tool.started',
          callId: 'legacy-web',
          toolName: 'web_search',
          input: { query: 'stored query' },
          truncated: true
        });
        expect(events).toHaveLength(status === 'RUNNING' ? 1 : 2);
        if (status !== 'RUNNING') {
          const terminal = events[1]!;
          expect(terminal).toMatchObject({
            type: status === 'COMPLETED' ? 'tool.completed' : 'tool.failed',
            callId: 'legacy-web',
            toolName: 'web_search',
            truncated: true
          });
          const summary =
            terminal.type === 'tool.completed'
              ? terminal.summary
              : terminal.type === 'tool.failed'
                ? terminal.message
                : '';
          expect(JSON.parse(summary!).sources).toEqual(sources.slice(0, 20));
        }
        for (const event of events) {
          expect(event).not.toHaveProperty('kind');
          expect(event).not.toHaveProperty('status');
          expect(event).not.toHaveProperty('itemId');
        }
        expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length);
        expect(new Set(page.entries.map((entry) => entry.sequence)).size).toBe(1);
        expect(page.nextCursor).toBeDefined();
        const previous = await catalog.history(session.id, { limit: 1, cursor: page.nextCursor! });
        expect(previous.entries).toEqual([]);
        expect(await readFile(eventsPath, 'utf8')).toBe(original);
      } finally {
        await catalog.close();
      }
    }
  );
  it('branches only at stable boundaries while the owning Agent keeps writing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-live-fork-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ workspace: home });
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const release = await store.acquireSessionLease(source.id, {});
    const append = (turnId: string, type: string) =>
      store.append(source.id, { turnId, executionId: turnId, type, payload: { prompt: turnId } });
    const fork = (boundaryTurnId: string, beforeTurn = false) =>
      catalog.fork(source.id, { boundaryTurnId, beforeTurn, title: 'Branch' });
    try {
      await append('first', 'turn.user');
      const blank = await fork('first', true);
      expect(await store.read(blank.id)).toHaveLength(1);
      await append('first', 'execution.completed');
      await append('active', 'turn.user');
      await append('active', 'tool.started');
      await append('first', 'tool.completed');
      await expect(fork('active')).rejects.toMatchObject({
        code: 'MAR_AGENT_REWIND_TARGET_INVALID'
      });
      await expect(fork('missing', true)).rejects.toMatchObject({
        code: 'MAR_AGENT_REWIND_TARGET_INVALID'
      });
      for (const branch of [await fork('first'), await fork('active', true)]) {
        expect((await store.read(branch.id)).map((r) => r.type)).toEqual([
          'session.created',
          'turn.user',
          'execution.completed'
        ]);
      }
      await expect(store.acquireSessionLease(source.id, {})).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_LOCKED'
      });
      await expect(
        store.rollbackSession(source.id, { boundaryTurnId: null })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_LOCKED' });
      await append('active', 'execution.cancelled');
      const cancelled = await fork('active');
      expect((await store.read(cancelled.id)).at(-1)?.type).toBe('execution.cancelled');
      expect((await store.read(source.id)).at(-1)?.type).toBe('execution.cancelled');
      expect(await catalog.listSnapshot()).toHaveLength(5);
    } finally {
      await release();
      await catalog.close();
      await store.close();
    }
  });
  it('forks a session through a validated Turn boundary without copying later history', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    for (const [index, turnId] of ['turn-1', 'turn-2'].entries()) {
      const executionId = `execution-${index + 1}`;
      await store.append(source.id, {
        type: 'turn.user',
        payload: { prompt: `question-${index + 1}` },
        executionId,
        turnId
      });
      await store.append(source.id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          eventId: `message-${index + 1}`,
          sequence: index + 1,
          timestamp: `2026-01-01T00:00:0${index}.000Z`,
          sessionId: source.id,
          executionId,
          turnId,
          phase: 'final_answer',
          text: `answer-${index + 1}`
        },
        executionId,
        turnId
      });
      if (index === 0) {
        await store.updateTitle(source.id, 'Renamed', {
          executionId,
          turnId
        });
        await store.append(source.id, {
          type: 'test.progress',
          payload: { turnId },
          executionId,
          turnId
        });
        await store.compact(source.id, {
          summary: 'Retained branch context',
          executionId,
          turnId
        });
      }
    }
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const targetHomeDirectory = await mkdtemp(join(tmpdir(), 'mar-agent-branch-'));
    homes.push(targetHomeDirectory);
    const isolated = await catalog.fork(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Isolated',
      isolatedTarget: { homeDirectory: targetHomeDirectory, notice: 'Inherited history.' }
    });
    const destination = await openAgentSessionCatalog({ homeDirectory: targetHomeDirectory });
    try {
      expect((await catalog.listSnapshot()).map((s) => s.id)).toEqual([source.id]);
      expect((await destination.listSnapshot()).map((s) => s.id)).toEqual([isolated.id]);
      expect((await destination.history(isolated.id)).forkAfterTurnIds).toEqual(['turn-1']);
      const nested = await destination.fork(isolated.id, {
        boundaryTurnId: 'turn-1',
        title: 'Nested',
        forkNotice: 'Updated notice.'
      });
      expect((await destination.history(nested.id)).forkAfterTurnIds).toEqual(['turn-1']);
      const isolatedStore = await JsonlSessionStore.open(targetHomeDirectory);
      try {
        expect((await isolatedStore.read(nested.id)).at(-1)?.payload).toMatchObject({
          role: 'user',
          content: '<mar_fork>\nUpdated notice.\n</mar_fork>'
        });
        expect((await isolatedStore.read(isolated.id)).at(-1)).toMatchObject({
          type: 'model.context',
          payload: { role: 'user', content: '<mar_fork>\nInherited history.\n</mar_fork>' }
        });
      } finally {
        await isolatedStore.close();
      }
      expect((await destination.history(isolated.id)).entries.map((e) => e.kind)).toEqual([
        'user',
        'event'
      ]);
    } finally {
      await destination.close();
    }
    const forked = await catalog.fork(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Renamed (Copy 1)'
    });
    expect(forked).toMatchObject({
      title: 'Renamed (Copy 1)',
      workspace: home
    });
    await expect(catalog.history(forked.id)).resolves.toMatchObject({
      entries: [
        { kind: 'user', turnId: 'turn-1', text: 'question-1' },
        {
          kind: 'event',
          event: {
            sessionId: forked.id,
            turnId: 'turn-1',
            type: 'message.completed',
            text: 'answer-1'
          }
        }
      ]
    });
    const forkedStore = await JsonlSessionStore.open(home);
    expect((await forkedStore.read(forked.id)).map((record) => record.sequence)).toEqual([
      1, 2, 3, 4, 5, 6
    ]);
    await expect(forkedStore.readExecutionState(forked.id)).resolves.toMatchObject({
      automaticTitlePending: false,
      contextRecords: [
        expect.objectContaining({
          type: 'compact.completed',
          turnId: 'turn-1',
          payload: expect.objectContaining({ summary: 'Retained branch context' })
        })
      ]
    });
    await forkedStore.close();
    const sourceHistory = await catalog.history(source.id);
    expect(sourceHistory.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'user', turnId: 'turn-2', text: 'question-2' })
      ])
    );
    const blank = await catalog.fork(source.id, {
      boundaryTurnId: null,
      title: 'Renamed (Copy 2)'
    });
    await expect(catalog.history(blank.id)).resolves.toMatchObject({ entries: [] });
    await expect(
      catalog.fork(source.id, {
        boundaryTurnId: 'missing-turn',
        title: 'Invalid branch'
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_REWIND_TARGET_INVALID' });
    const writer = await JsonlSessionStore.open(home);
    const release = await writer.acquireSessionLease(source.id);
    await expect(
      catalog.fork(source.id, {
        boundaryTurnId: 'turn-1',
        title: 'Busy branch'
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_LOCKED' });
    await release();
    await writer.close();
    await catalog.close();
  });
  it.each(['png', 'gif'] as const)(
    'copies only generated %s images referenced by retained fork history',
    async (format) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-images-home-'));
      homes.push(home);
      const store = await JsonlSessionStore.open(home);
      const source = await store.createSession({ title: 'Original', workspace: home });
      const generated = join(home, '.mar', 'agent', 'sessions', source.id, 'generated_images');
      await mkdir(generated);
      await writeFile(join(generated, `image_retained.${format}`), 'retained');
      await writeFile(join(generated, `image_later.${format}`), 'later');
      for (const [index, fileName] of [
        `image_retained.${format}`,
        `image_later.${format}`
      ].entries()) {
        const turnId = `turn-${index + 1}`;
        const executionId = `execution-${index + 1}`;
        await store.append(source.id, {
          type: 'tool.completed',
          payload: {
            type: 'tool.completed',
            eventId: `image-${index + 1}`,
            sequence: index + 1,
            timestamp: `2026-09-03T00:00:0${index}.000Z`,
            sessionId: source.id,
            executionId,
            turnId,
            toolName: 'codex_image_gen',
            callId: `call-${index + 1}`,
            summary: fileName,
            artifacts: [
              {
                kind: 'image',
                name: fileName,
                mimeType: `image/${format}`,
                byteSize: index + 1,
                sha256: String(index + 1).repeat(64),
                fileName
              }
            ]
          },
          executionId,
          turnId
        });
      }

      const forked = await store.forkSession(source.id, {
        boundaryTurnId: 'turn-1',
        title: 'Original (Copy 1)'
      });

      const destination = join(home, 'isolated');
      const branch = await store.forkSession(source.id, {
        boundaryTurnId: 'turn-1',
        title: 'Branch',
        isolatedTarget: { homeDirectory: destination, notice: 'No files' }
      });
      await expect(
        readdir(join(destination, '.mar', 'agent', 'sessions', branch.id, 'generated_images'))
      ).rejects.toMatchObject({ code: 'ENOENT' });
      const copied = join(home, '.mar', 'agent', 'sessions', forked.id, 'generated_images');
      await expect(readdir(copied)).resolves.toEqual([`image_retained.${format}`]);
      await expect(readFile(join(copied, `image_retained.${format}`), 'utf8')).resolves.toBe(
        'retained'
      );
      await store.close();
    }
  );
  it('persists the optional model URL alongside restorable input image bytes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-input-image-url-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Image URL', workspace: home });
    const url = 'https://images.example.test/input.png?signature=stable';
    const urlExpiresAt = Date.now() + 60_000;
    const images = await store.persistInputImages(session.id, [
      { name: 'input.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=', url, urlExpiresAt }
    ]);
    expect(images[0]).toMatchObject({ url, urlExpiresAt });
    expect(images[0]).toMatchObject({
      resourceInputVersion: 1,
      resourceId: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(images[0]).not.toHaveProperty('fileName');
    const restored = await store.readInputImages(session.id, images);
    expect(restored).toMatchObject([
      { mimeType: 'image/png', url, urlExpiresAt, resourceId: images[0]!.resourceId }
    ]);
    expect(restored[0]).not.toHaveProperty('dataBase64');
    const input = await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'inspect', images }
    });
    const image = await store.readInputImage(session.id, {
      sequence: input.sequence,
      imageIndex: 0
    });
    expect(image).toMatchObject({
      resourceInputVersion: 1,
      resourceId: images[0]!.resourceId,
      name: 'input.png',
      mimeType: 'image/png',
      byteSize: 5,
      sha256: images[0]!.sha256,
      dataBase64: 'aW1hZ2U=',
      url,
      urlExpiresAt
    });
    expect(image).not.toHaveProperty('fileName');
    await expect(store.readResource(session.id, images[0]!.resourceId!)).resolves.toEqual({
      mimeType: 'image/png',
      dataBase64: 'aW1hZ2U='
    });
    await expect(
      store.persistInputImages(session.id, [
        { name: 'invalid.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=', urlExpiresAt }
      ])
    ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_INPUT_INVALID' });
    await store.close();
  });
  it('copies only user input images referenced by retained fork history', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-input-images-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    const contents = ['retained', 'later'];
    const resources = [];
    for (const [index, content] of contents.entries()) {
      const images = await store.persistInputImages(source.id, [
        {
          name: `image-${index + 1}.png`,
          mimeType: 'image/png',
          dataBase64: Buffer.from(content).toString('base64')
        }
      ]);
      resources.push(images[0]!);
      await store.append(source.id, {
        type: 'turn.user',
        payload: {
          prompt: `question-${index + 1}`,
          images
        },
        executionId: `execution-${index + 1}`,
        turnId: `turn-${index + 1}`
      });
    }

    const forked = await store.forkSession(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Original (Copy 1)'
    });

    const destination = join(home, 'isolated');
    const isolated = await store.forkSession(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Branch',
      isolatedTarget: { homeDirectory: destination, notice: 'No files' }
    });
    const target = await JsonlSessionStore.open(destination);
    try {
      expect(await target.readResource(isolated.id, resources[0]!.resourceId!)).toBeUndefined();
      expect((await target.read(isolated.id)).find((r) => r.type === 'turn.user')?.payload).toEqual(
        { prompt: 'question-1' }
      );
    } finally {
      await target.close();
    }
    const copied = join(await activeDirectory(home, forked.id), 'resources');
    await expect(readdir(copied)).resolves.toEqual([
      `${resources[0]!.resourceId}.bin`,
      `${resources[0]!.resourceId}.json`
    ]);
    await expect(store.readResource(forked.id, resources[0]!.resourceId!)).resolves.toMatchObject({
      dataBase64: Buffer.from('retained').toString('base64')
    });
    await expect(store.readResource(forked.id, resources[1]!.resourceId!)).resolves.toBeUndefined();
    await store.close();
  });
  it('keeps contextual world state private to its Session lifecycle', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-context-world-state-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    await store.append(source.id, {
      type: 'turn.user',
      payload: { prompt: 'first' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    const state = {
      version: 1,
      generation: null,
      instructionSnapshot: 'snapshot',
      resourceSnapshot: null,
      entries: [{ index: 0, kind: 'instructions', content: 'private instructions' }]
    };
    await store.writeContextualWorldState(source.id, state);
    await expect(store.readContextualWorldState(source.id)).resolves.toEqual(state);
    expect(JSON.stringify(await store.read(source.id))).not.toContain('private instructions');

    const forked = await store.forkSession(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Original (Copy 1)'
    });
    await expect(store.readContextualWorldState(forked.id)).resolves.toBeUndefined();

    await store.append(source.id, {
      type: 'turn.user',
      payload: { prompt: 'second' },
      executionId: 'execution-2',
      turnId: 'turn-2'
    });
    await store.writeContextualWorldState(source.id, {
      ...state,
      entries: [{ index: 0, kind: 'instructions', content: 'later private instructions' }]
    });
    await store.rollbackSession(source.id, { boundaryTurnId: 'turn-1' });
    await expect(store.readContextualWorldState(source.id)).resolves.toBeUndefined();

    await store.writeContextualWorldState(source.id, state);
    await store.clearSession(source.id);
    await expect(store.readContextualWorldState(source.id)).resolves.toBeUndefined();
    await store.close();
  });
  it('ignores malformed, oversized, and non-regular contextual world-state sidecars', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-invalid-context-world-state-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Original', workspace: home });
    const sidecar = join(await activeDirectory(home, session.id), 'context-world-state.json');

    await writeFile(sidecar, '{');
    await expect(store.readContextualWorldState(session.id)).resolves.toBeUndefined();
    await writeFile(sidecar, 'x'.repeat(8 * 1024 * 1024 + 1));
    await expect(store.readContextualWorldState(session.id)).resolves.toBeUndefined();
    await rm(sidecar);
    await mkdir(sidecar);
    await expect(store.readContextualWorldState(session.id)).resolves.toBeUndefined();
    await store.close();
  });
  it.each(['rollback', 'clear'] as const)(
    'restores contextual world state when %s fails before commit',
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), `mar-agent-failed-${operation}-sidecar-home-`));
      homes.push(home);
      const store = await JsonlSessionStore.open(home);
      const session = await store.createSession({ title: 'Original', workspace: home });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'first' },
        executionId: 'execution-1',
        turnId: 'turn-1'
      });
      const state = {
        version: 1,
        generation: null,
        instructionSnapshot: 'snapshot',
        resourceSnapshot: null,
        entries: [{ index: 0, kind: 'instructions', content: 'private instructions' }]
      };
      await store.writeContextualWorldState(session.id, state);
      await writeFile(
        join(home, '.mar', 'agent', 'sessions', session.id, 'generated_images'),
        'not a directory'
      );

      const action =
        operation === 'rollback'
          ? store.rollbackSession(session.id, { boundaryTurnId: 'turn-1' })
          : store.clearSession(session.id);
      await expect(action).rejects.toMatchObject({ code: 'ENOTDIR' });
      await expect(store.readContextualWorldState(session.id)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_CORRUPT'
      });
      await rm(join(home, '.mar', 'agent', 'sessions', session.id, 'generated_images'));
      const recover = await store.acquireSessionLease(session.id);
      await recover();
      await expect(store.readContextualWorldState(session.id)).resolves.toEqual(state);
      await expect(store.read(session.id)).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'turn.user', turnId: 'turn-1' })])
      );
      await store.close();
    }
  );
  it('recovers or removes interrupted contextual world-state transactions on reopen', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-sidecar-recovery-home-'));
    homes.push(home);
    let store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Original', workspace: home });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'first' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    const state = {
      version: 1,
      generation: null,
      instructionSnapshot: 'snapshot',
      resourceSnapshot: null,
      entries: [{ index: 0, kind: 'instructions', content: 'private instructions' }]
    };
    await store.writeContextualWorldState(session.id, state);
    const directory = await activeDirectory(home, session.id);
    const canonical = join(directory, 'context-world-state.json');
    const interrupted = `${canonical}.2.00000000-0000-4000-8000-000000000001.clear-backup`;
    await rename(canonical, interrupted);
    await store.close();

    store = await JsonlSessionStore.open(home);
    const recover = await store.acquireSessionLease(session.id);
    await recover();
    await expect(store.readContextualWorldState(session.id)).resolves.toEqual(state);
    await store.clearSession(session.id);
    const currentDirectory = await activeDirectory(home, session.id);
    await store.close();
    // The committed history boundary must come from the physical tail, even if the index lags.
    const events = join(currentDirectory, 'events-000001.jsonl');
    const first = JSON.parse(await readFile(events, 'utf8'));
    await appendFile(
      events,
      `${JSON.stringify({ ...first, type: 'test.recovery', sequence: 2, recordId: 'external-record' })}\n`
    );
    const committed = `${join(currentDirectory, 'context-world-state.json')}.3.00000000-0000-4000-8000-000000000002.rollback-backup`;
    await writeFile(committed, 'private instructions');

    store = await JsonlSessionStore.open(home);
    const recoverCommitted = await store.acquireSessionLease(session.id);
    await recoverCommitted();
    expect(
      (await readdir(currentDirectory)).filter((name) => name.endsWith('.rollback-backup'))
    ).toEqual([]);
    await expect(store.readContextualWorldState(session.id)).resolves.toBeUndefined();
    await store.close();
  });
  it('does not inherit Responses continuation checkpoints into a fork', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-continuation-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    await store.append(source.id, {
      type: 'turn.user',
      payload: { prompt: 'question' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.append(source.id, {
      type: 'responses.continuation',
      payload: {
        modelId: 'coding',
        checkpoint: {
          version: 2,
          protocol: 'OPENAI_RESPONSES',
          configurationHash: 'a'.repeat(64),
          responseId: 'response-1',
          inputPrefixLength: 2
        }
      },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });

    const forked = await store.forkSession(source.id, {
      boundaryTurnId: 'turn-1',
      title: 'Original (Copy 1)'
    });

    expect(
      (await store.read(forked.id)).some((record) => record.type === 'responses.continuation')
    ).toBe(false);
    await store.close();
  });
  it('drops Responses continuation checkpoints when rolling history back', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-rollback-continuation-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Original', workspace: home });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'first' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.append(session.id, {
      type: 'responses.continuation',
      payload: { modelId: 'coding', checkpoint: { responseId: 'response-1' } },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: { text: 'Retained after continuation' },
      executionId: 'execution-1',
      turnId: 'turn-1'
    });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'second' },
      executionId: 'execution-2',
      turnId: 'turn-2'
    });

    await store.rollbackSession(session.id, { boundaryTurnId: 'turn-1' });

    const retained = await store.read(session.id);
    expect(retained.some((record) => record.type === 'responses.continuation')).toBe(false);
    expect(retained.map((record) => record.sequence)).toEqual([1, 2, 4]);
    expect(
      (await store.append(session.id, { type: 'model.context', payload: { text: 'next' } }))
        .sequence
    ).toBe(5);
    await store.close();
    const reopened = await JsonlSessionStore.open(home);
    try {
      expect(
        (await reopened.append(session.id, { type: 'model.context', payload: { text: 'reopen' } }))
          .sequence
      ).toBe(6);
    } finally {
      await reopened.close();
    }
  });
});
