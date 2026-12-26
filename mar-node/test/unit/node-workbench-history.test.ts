import { rewindFixtures } from './support/node-workbench-history-fixture.js';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agentSdk from '@myagentroam/agent';
import {
  serializeComposerTag,
  marctlHistorySearchPageSchema,
  marctlHistoryWindowSchema,
  sessionHistorySearchPageSchema,
  sessionHistoryWindowSchema
} from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { JsonlSessionStore } from '../../../mar-agent/dist/session/store/index.js';
import { NodeConnector } from '../../src/connector.js';
import { ConversationHistoryService } from '../../src/service/conversation-history-service.js';
import type { NodeConversationTurn } from '../../src/runtime-model.js';
import { rewindTitle } from '../../src/session/session-catalog-service.js';
import type { NativeSessionProjectionService } from '../../src/session/native-session-projection-service.js';
import type { ExternalSessionResumeService } from '../../src/service/external-session-resume-service.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';
import type { OpenCodeServerClient } from '../../src/runner/opencode/opencode-server.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import * as ripgrepBinary from '../../src/ripgrep-binary.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { executeNodeOperation as operation } from './support/node-connector.js';

describe('Node Workbench history projection and pagination', () => {
  it('opens the search anchor from a real main transcript without searching child or foreign sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-workspace-history-'));
    const database = new NodeDatabase(':memory:', 'workspace-history');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const other = database.saveWorkspace({
      path: join(root, 'other'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    rewindFixtures.push({ root, connector });
    const { runtime, nativeSessionProjectionService } = connector as unknown as {
      runtime: NodeRuntimeState;
      nativeSessionProjectionService: NativeSessionProjectionService;
    };
    const discover = vi
      .spyOn(nativeSessionProjectionService, 'discoverWorkspace')
      .mockResolvedValue([]);
    const lookup = vi.spyOn(nativeSessionProjectionService, 'list');
    const parent = runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: root
    });
    const child = runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: root,
      parentSessionId: parent.id
    });
    const foreign = runtime.createAgentSession({
      workspaceId: other.id,
      runner: 'codex',
      cwd: other.path
    });
    const lateContext = 'The historical NEEDLE marks the relevant conclusion.';
    const childText = `x${'🙂'.repeat(3000)} ${lateContext} ${'🙂'.repeat(2100)}`;
    for (const session of [parent, child, foreign]) {
      const { run } = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'message',
        content: session === child ? childText : 'Historical needle'
      });
      runtime.finishRun(run.id, 'SUCCEEDED');
    }
    const scoped = {
      workspaceId: workspace.id,
      sessionId: parent.id,
      query: 'needle',
      scan: { id: randomBytes(16).toString('hex') }
    };
    const scopedPage = sessionHistorySearchPageSchema.parse(
      await operation(connector, 'session.history.search', scoped)
    );
    expect(scopedPage.matches.map((match) => match.sessionId)).toEqual([parent.id]);
    expect(scopedPage.scan).toMatchObject({ offset: 1, done: true });
    await expect(
      operation(connector, 'session.history.search', {
        ...scoped,
        sessionId: child.id,
        scan: { ...scoped.scan, offset: 1 }
      })
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
    await expect(
      operation(connector, 'session.history.search', {
        ...scoped,
        scan: { ...scoped.scan, cancel: true }
      })
    ).resolves.toMatchObject({ matches: [], scan: { done: true } });
    await expect(
      operation(connector, 'session.history.search', {
        ...scoped,
        scan: { ...scoped.scan, offset: 1 }
      })
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
    for (const sessionId of [child.id, foreign.id, 'unknown-session']) {
      await expect(
        operation(connector, 'session.history.search', {
          ...scoped,
          sessionId,
          scan: { id: randomBytes(16).toString('hex') }
        })
      ).rejects.toThrow('SESSION_NOT_FOUND');
    }
    expect(discover).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    const page = sessionHistorySearchPageSchema.parse(
      await operation(connector, 'workspace.sessions.history.search', {
        workspaceId: workspace.id,
        query: 'needle'
      })
    );
    expect(page.partial).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(page.matches.map(({ sessionId }) => sessionId)).toEqual([parent.id]);
    const { sessionId, segmentId, itemId } = page.matches[0]!;
    await expect(
      operation(connector, 'session.get', { workspaceId: workspace.id, sessionId: child.id })
    ).resolves.toMatchObject({ session: { id: child.id, sessionGroup: 'CHILD' } });
    const window = sessionHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId,
        segmentId,
        itemId
      })
    );
    expect(window.segments[0]).toMatchObject({ id: segmentId, items: [{ id: itemId }] });

    const cli = { view: 'marctl', __marctlCaller: { type: 'terminal' }, workspaceId: workspace.id };
    const search = async (sessionId?: string) => {
      const id = randomBytes(16).toString('hex');
      const matches = [];
      let offset: number | undefined;
      for (;;) {
        const page = marctlHistorySearchPageSchema.parse(
          await operation(connector, 'workspace.sessions.history.search', {
            ...cli,
            query: 'needle',
            sessionId,
            scan: { id, offset }
          })
        );
        matches.push(...page.matches);
        if (page.scan.done) return matches;
        offset = page.scan.offset;
      }
    };
    expect(new Set((await search()).map((match) => match.sessionId))).toEqual(
      new Set([parent.id, child.id])
    );
    const [childHit] = await search(child.id);
    expect(childHit?.sessionId).toBe(child.id);
    await expect(search(foreign.id)).rejects.toThrow('SESSION_NOT_FOUND');
    const openChild = async (query?: string) =>
      marctlHistoryWindowSchema.parse(
        await operation(connector, 'session.history.window', {
          ...cli,
          sessionId: child.id,
          segmentId: childHit?.segmentId,
          itemId: childHit?.itemId,
          ...(query === undefined ? {} : { query })
        })
      );
    const childWindow = await openChild();
    expect(childWindow.messages).toEqual([
      {
        ...childWindow.anchor,
        kind: 'user_message',
        text: childText.slice(0, 4000),
        truncated: true
      }
    ]);
    expect(childHit?.snippet.match).toBe('NEEDLE');
    expect(childWindow).not.toHaveProperty('queryMatched');
    const prefixMatch = await openChild('🙂');
    expect(prefixMatch).toEqual({
      ...childWindow,
      queryMatched: true,
      messages: [{ ...childWindow.messages[0]!, text: childText.slice(0, 3999) }]
    });
    const focused = await openChild('needle');
    expect(focused).toMatchObject({ anchor: childWindow.anchor, queryMatched: true });
    expect(focused.messages).toEqual([
      {
        ...childWindow.anchor,
        kind: 'user_message',
        text: expect.stringContaining(lateContext),
        truncated: true
      }
    ]);
    expect(focused.messages[0]!.text.length).toBeLessThanOrEqual(4000);
    expect(focused.messages[0]!.text.isWellFormed()).toBe(true);
    expect(await openChild('missing literal')).toEqual({ ...childWindow, queryMatched: false });
    await expect(openChild('needle\nother')).rejects.toThrow('SESSION_HISTORY_INPUT_INVALID');
    await expect(
      operation(connector, 'session.history.window', {
        ...cli,
        sessionId: child.id,
        segmentId: childHit?.segmentId,
        itemId: 'wrong-item'
      })
    ).rejects.toThrow('SESSION_HISTORY_ANCHOR_NOT_FOUND');
    await expect(
      operation(connector, 'session.history.window', {
        workspaceId: other.id,
        sessionId,
        segmentId,
        itemId
      })
    ).rejects.toThrow('SESSION_NOT_FOUND');
  });
  it('finds and opens streamed MAR text hits without paging on scanner failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-history-search-jsonl-'));
    const database = new NodeDatabase(':memory:', 'history-jsonl');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({ reconnect: false, database });
    rewindFixtures.push({ root, connector });
    const { runtime, marAgentClient, nativeSessionProjectionService } = connector as unknown as {
      runtime: NodeRuntimeState;
      marAgentClient: MarAgentRunner;
      nativeSessionProjectionService: NativeSessionProjectionService;
    };
    const runner = new MarAgentRunner(root);
    const readTurns = vi
      .spyOn(marAgentClient, 'readOfficialConversation')
      .mockImplementation(runner.readOfficialConversation.bind(runner));
    const readMatches = vi
      .spyOn(marAgentClient, 'scanPersistedHistory')
      .mockImplementation(runner.scanPersistedHistory.bind(runner));
    vi.spyOn(marAgentClient, 'historyCursorAfter').mockImplementation(
      runner.historyCursorAfter.bind(runner)
    );
    vi.spyOn(nativeSessionProjectionService, 'discoverWorkspace').mockResolvedValue([]);
    const store = await JsonlSessionStore.open(root);
    let nativeId: string;
    const query = String.raw`needle .*\literal`;
    const tailQuery = 'other .* needle';
    const tailContext = `The result near the end: ${tailQuery}.`;
    const origin = serializeComposerTag('mar_session_origin', {
      sessionId: 'sender',
      name: 'Metadata only',
      relation: 'other'
    });
    try {
      const native = await store.createSession({ workspace: root, title: 'MAR transcript' });
      nativeId = native.id;
      for (let index = 0; index < 34; index++) {
        await store.append(nativeId, {
          type: 'turn.user',
          turnId: `turn-${index}`,
          executionId: `execution-${index}`,
          payload: {
            prompt:
              index === 1 || index === 33
                ? `First line\nMatch: ${query}`
                : index === 2
                  ? `joined${origin}-text`
                  : index === 32
                    ? `${'x'.repeat(6000)} ${tailContext}`
                    : 'x'.repeat(160_000),
            clientMessageId: `message-${index}`,
            ...(index === 1
              ? { images: [{ name: 'Attachment only.png', mimeType: 'image/png', byteSize: 16 }] }
              : {})
          }
        });
        if (index === 2)
          await store.append(nativeId, {
            type: 'turn.user',
            turnId: 'turn-2',
            executionId: 'execution-2',
            payload: { prompt: `${origin}Grouped collaboration match` }
          });
      }
    } finally {
      await store.close();
    }
    const session = runtime.createAgentSession({
      workspaceId: workspace.id,
      cwd: root,
      runner: 'mar-agent',
      nativeControl: 'MAR_MANAGED',
      externalSessionId: nativeId
    });
    const searchText = async (query: string, partial = false) => {
      const id = randomBytes(16).toString('hex');
      const matches = [];
      let trace: { offset: number; done: boolean } | undefined;
      do {
        const page = sessionHistorySearchPageSchema.parse(
          await operation(connector, 'workspace.sessions.history.search', {
            workspaceId: workspace.id,
            query,
            scan: { id, ...(trace ? { offset: trace.offset } : {}) }
          })
        );
        trace = page.scan!;
        matches.push(...page.matches);
        expect(page.partial).toBe(trace.done && partial);
      } while (!trace.done);
      return { matches };
    };
    const hits = await searchText(query);
    expect(hits.matches).toHaveLength(2);
    expect(new Set(hits.matches.map((hit) => hit.messageRef)).size).toBe(2);
    expect(hits.matches[0]).toMatchObject({
      sessionId: session.id,
      messageRef: expect.any(String),
      snippet: { before: 'First line\nMatch: ', match: query, after: '' }
    });
    expect((await searchText('joined-text')).matches).toEqual([
      expect.objectContaining({ snippet: { before: '', match: 'joined-text', after: '' } })
    ]);
    expect((await searchText('Metadata only')).matches).toEqual([]);
    expect((await searchText('Attachment only')).matches).toEqual([]);
    const [lateHit] = (await searchText(tailQuery)).matches;
    expect(lateHit?.snippet.match).toBe(tailQuery);
    const grouped = await searchText('Grouped collaboration match');
    expect(grouped.matches).toHaveLength(1);
    expect(readTurns).not.toHaveBeenCalled();
    const { messageRef } = hits.matches.at(-1)!;
    const cliWindow = marctlHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: session.id,
        messageRef,
        view: 'marctl',
        __marctlCaller: { type: 'terminal' }
      })
    );
    expect(cliWindow.messages).toContainEqual({
      ...cliWindow.anchor,
      kind: 'user_message',
      text: `First line\nMatch: ${query}`,
      truncated: false
    });
    expect(readTurns.mock.calls.map(([session, { cursor }]) => [session.id, cursor])).toEqual([
      [session.id, expect.any(String)]
    ]);
    readTurns.mockClear();
    const window = sessionHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: session.id,
        messageRef
      })
    );
    expect(window.anchor).toEqual({
      segmentId: 'message:message-1:segment:0',
      itemId: 'turn-1:user'
    });
    expect(window.segments.find(({ id }) => id === window.anchor!.segmentId)?.items[0]?.id).toBe(
      window.anchor!.itemId
    );
    expect(readTurns.mock.calls.map(([session, { cursor }]) => [session.id, cursor])).toEqual([
      [session.id, expect.any(String)]
    ]);
    readTurns.mockClear();
    const newer = sessionHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: session.id,
        cursor: window.afterCursor!
      })
    );
    expect(newer.segments.map(({ turnId }) => turnId)).toEqual(['turn-8', 'turn-9', 'turn-10']);
    expect(readTurns.mock.calls.map(([session, { cursor }]) => [session.id, cursor])).toEqual([
      [session.id, expect.any(String)]
    ]);
    const groupedWindow = sessionHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: session.id,
        messageRef: grouped.matches[0]!.messageRef
      })
    );
    expect(groupedWindow.segments.flatMap(({ items }) => items)).toContainEqual(
      expect.objectContaining({
        id: groupedWindow.anchor!.itemId,
        processGroup: expect.any(Object)
      })
    );
    const focused = marctlHistoryWindowSchema.parse(
      await operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: session.id,
        messageRef: lateHit?.messageRef,
        query: tailQuery,
        view: 'marctl',
        __marctlCaller: { type: 'terminal' }
      })
    );
    expect(focused.queryMatched).toBe(true);
    const focusedMessage = focused.messages.find(({ itemId }) => itemId === focused.anchor.itemId);
    expect(focusedMessage).toMatchObject({ kind: 'user_message', truncated: true });
    expect(focusedMessage?.text).toHaveLength(4000);
    expect(focusedMessage?.text.endsWith(tailContext)).toBe(true);
    expect(focused.messages.at(-1)).toMatchObject({
      text: `First line\nMatch: ${query}`,
      truncated: false
    });
    readTurns.mockClear();
    const unavailable = vi
      .spyOn(ripgrepBinary, 'bundledRipgrepPath')
      .mockReturnValueOnce(join(root, 'missing-rg'));
    try {
      expect((await searchText('Grouped collaboration match', true)).matches).toEqual([]);
    } finally {
      unavailable.mockRestore();
    }
    const openCatalog = agentSdk.openAgentSessionCatalog;
    for (const { confirmed, interruptedScan } of [
      { confirmed: false, interruptedScan: true },
      { confirmed: true, interruptedScan: true },
      { confirmed: false, interruptedScan: false },
      { confirmed: true, interruptedScan: false }
    ]) {
      const interrupted = vi
        .spyOn(agentSdk, 'openAgentSessionCatalog')
        .mockImplementationOnce(async (options) => {
          const catalog = await openCatalog(options);
          return {
            ...catalog,
            async scanHistory([id], _input, accept) {
              await accept(id!, {
                kind: 'user',
                recordId: 'candidate',
                sequence: 1,
                turnId: 'turn-2',
                timestamp: '2026-01-01T00:00:00.000Z',
                text: confirmed ? `${origin}Grouped collaboration match` : origin
              });
              if (interruptedScan) throw new Error('Scanner interrupted');
            }
          };
        });
      try {
        expect((await searchText('Grouped collaboration match', interruptedScan)).matches).toEqual(
          confirmed ? [expect.objectContaining({ messageRef: expect.any(String) })] : []
        );
      } finally {
        interrupted.mockRestore();
      }
    }
    readMatches.mockResolvedValueOnce(false);
    expect((await searchText('Grouped collaboration match')).matches).toEqual([]);

    const { run } = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'live-message',
      content: 'A live history match'
    });
    try {
      expect((await searchText('A live history match')).matches).toEqual([]);
      expect((await searchText('Grouped collaboration match')).matches).toEqual(grouped.matches);
      expect(readTurns).not.toHaveBeenCalled();
    } finally {
      runtime.finishRun(run.id, 'SUCCEEDED');
    }
  });
  it('reports partial CLI coverage for an unreadable registered MAR history without losing other hits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-history-unreadable-'));
    const database = new NodeDatabase(':memory:', 'history-unreadable');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({ reconnect: false, database });
    rewindFixtures.push({ root, connector });
    const { runtime, marAgentClient } = connector as unknown as {
      runtime: NodeRuntimeState;
      marAgentClient: MarAgentRunner;
    };
    const runner = new MarAgentRunner(root);
    vi.spyOn(marAgentClient, 'scanPersistedHistory').mockImplementation(
      runner.scanPersistedHistory.bind(runner)
    );
    const store = await JsonlSessionStore.open(root);
    const [healthy, broken] = await (async () => {
      try {
        const create = async () => {
          const native = await store.createSession({ workspace: root });
          await store.append(native.id, {
            type: 'turn.user',
            turnId: 'turn',
            executionId: 'execution',
            payload: { prompt: 'Find the needle here' }
          });
          return runtime.createAgentSession({
            workspaceId: workspace.id,
            cwd: root,
            runner: 'mar-agent',
            nativeControl: 'MAR_MANAGED',
            externalSessionId: native.id
          });
        };
        return [await create(), await create()] as const;
      } finally {
        await store.close();
      }
    })();
    const generations = join(root, '.mar', 'agent', 'sessions', broken.externalSessionId!, 'v2');
    const [generation] = await readdir(generations);
    await rm(join(generations, generation!, 'events-000001.jsonl'));
    const search = async (sessionId?: string) => {
      const id = randomBytes(16).toString('hex');
      let offset: number | undefined;
      const sessions = [];
      for (;;) {
        const page = marctlHistorySearchPageSchema.parse(
          await operation(connector, 'workspace.sessions.history.search', {
            workspaceId: workspace.id,
            view: 'marctl',
            __marctlCaller: { type: 'terminal' },
            query: 'needle',
            sessionId,
            scan: { id, offset }
          })
        );
        sessions.push(...page.matches.map((match) => match.sessionId));
        if (page.scan.done) return { sessions, partial: page.partial };
        offset = page.scan.offset;
      }
    };
    expect(await search()).toEqual({ sessions: [healthy.id], partial: true });
    expect(await search(broken.id)).toEqual({ sessions: [], partial: true });
    expect(await search(healthy.id)).toEqual({ sessions: [healthy.id], partial: false });
  });
  it('drains history reads that outlast the search deadline before closing the Node database', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-history-drain-'));
    const database = new NodeDatabase(':memory:', 'history-drain');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({ reconnect: false, database });
    rewindFixtures.push({ root, connector });
    const { runtime, conversationHistoryService, nativeSessionProjectionService } =
      connector as unknown as {
        runtime: NodeRuntimeState;
        conversationHistoryService: ConversationHistoryService;
        nativeSessionProjectionService: NativeSessionProjectionService;
      };
    vi.spyOn(nativeSessionProjectionService, 'discoverWorkspace').mockResolvedValue([]);
    runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: root
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(conversationHistoryService, 'readSearchHistory').mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return {
        turns: [],
        nextCursor: null,
        snapshotSequence: 0,
        readAt: 0,
        latestVisibleAt: 0,
        source: 'native'
      };
    });
    const databaseClose = vi.spyOn(database, 'close');
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const search = operation(connector, 'workspace.sessions.history.search', {
        workspaceId: workspace.id,
        query: 'needle',
        scan: { id: randomBytes(16).toString('hex') }
      });
      await started.promise;
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(search).resolves.toMatchObject({
        matches: [],
        partial: true,
        scan: { done: true }
      });
      const stopped = connector.stop();
      await vi.advanceTimersByTimeAsync(100);
      expect(databaseClose).not.toHaveBeenCalled();
      release.resolve();
      await stopped;
      expect(databaseClose).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });
  it.each(['codex', 'claude-code'] as const)(
    'opens a protocol-valid search hit from persisted %s history without runtime items',
    async (runner) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-history-persisted-'));
      const previousHome = process.env.HOME;
      process.env.HOME = root;
      const database = new NodeDatabase(':memory:', 'history-persisted');
      const workspace = database.saveWorkspace({
        path: '/workspace/persisted',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: runner === 'codex' },
          claudeCode: { available: runner === 'claude-code' }
        }
      });
      rewindFixtures.push({ root, connector });
      const { nativeSessionProjectionService, codexClient } = connector as unknown as {
        nativeSessionProjectionService: NativeSessionProjectionService;
        codexClient: { client: { start(): Promise<void>; listThreadTurns(): Promise<unknown> } };
      };
      const externalSessionId = 'persisted-history';
      const reply = 'Persisted reply needle';
      try {
        if (runner === 'codex') {
          vi.spyOn(codexClient.client, 'start').mockResolvedValue(undefined);
          vi.spyOn(codexClient.client, 'listThreadTurns').mockResolvedValue({
            nextCursor: null,
            data: [
              {
                id: 'native-turn',
                status: 'completed',
                itemsView: 'full',
                items: [
                  { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Prompt' }] },
                  { id: 'reply', type: 'agentMessage', text: reply }
                ]
              }
            ]
          });
        } else {
          const directory = join(root, '.claude', 'projects', 'workspace-persisted');
          await mkdir(directory, { recursive: true });
          await writeFile(
            join(directory, `${externalSessionId}.jsonl`),
            [
              { type: 'user', message: { role: 'user', content: 'Prompt' } },
              {
                type: 'assistant',
                message: { role: 'assistant', content: [{ type: 'text', text: reply }] }
              }
            ]
              .map((entry) =>
                JSON.stringify({ ...entry, cwd: workspace.path, sessionId: externalSessionId })
              )
              .join('\n')
          );
        }
        const session = nativeSessionProjectionService.project({
          workspace,
          runner,
          externalSessionId,
          cwd: workspace.path,
          title: 'Persisted session'
        });
        nativeSessionProjectionService.remember([session]);
        vi.spyOn(nativeSessionProjectionService, 'discoverWorkspace').mockResolvedValue([session]);
        const page = sessionHistorySearchPageSchema.parse(
          await operation(connector, 'workspace.sessions.history.search', {
            workspaceId: workspace.id,
            query: 'needle'
          })
        );
        expect(page).toMatchObject({ partial: false, matches: [{ sessionId: session.id }] });
        const { sessionId, segmentId, itemId } = page.matches[0]!;
        const window = sessionHistoryWindowSchema.parse(
          await operation(connector, 'session.history.window', {
            workspaceId: workspace.id,
            sessionId,
            segmentId,
            itemId
          })
        );
        expect(window.segments.flatMap(({ items }) => items)).toEqual([
          expect.objectContaining({ kind: 'user_message', sourceSequence: expect.any(Number) }),
          expect.objectContaining({
            id: itemId,
            payload: { text: reply, format: 'markdown', model: null }
          })
        ]);
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    }
  );
  it('searches and opens persisted OpenCode inputs, distinguishing a truncated official window from exhaustion', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-history-opencode-'));
    const database = new NodeDatabase(':memory:', 'history-opencode');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        openCode: { available: true }
      }
    });
    rewindFixtures.push({ root, connector });
    const {
      openCodeClient: { client }
    } = connector as unknown as {
      openCodeClient: { client: OpenCodeServerClient };
    };
    vi.spyOn(client, 'sessions').mockResolvedValue([
      { id: 'open-session', directory: root, title: 'Persisted OpenCode session' }
    ]);
    const rows = (id: string, text: string) => [
      {
        info: { id, role: 'user', time: { created: 1 } },
        parts: [
          { id: `${id}-text`, type: 'text', text },
          { id: `${id}-synthetic`, type: 'text', text: 'Internal marker', synthetic: true }
        ]
      },
      {
        info: { id: `${id}-reply`, parentID: id, role: 'assistant', time: { completed: 2 } },
        parts: [{ id: `${id}-answer`, type: 'text', text: 'Persisted reply' }]
      }
    ];
    const recent = rows('recent', 'Recent needle');
    const older = rows('older', 'Older needle');
    const listMessages = vi.spyOn(client, 'messagePage').mockResolvedValue({
      messages: [...older, ...recent],
      nextCursor: null
    });
    const search = async (query: string) =>
      sessionHistorySearchPageSchema.parse(
        await operation(connector, 'workspace.sessions.history.search', {
          workspaceId: workspace.id,
          query
        })
      );
    const readWindow = ({
      sessionId,
      segmentId,
      itemId
    }: {
      sessionId: string;
      segmentId?: string | undefined;
      itemId?: string | undefined;
    }) => {
      if (segmentId === undefined || itemId === undefined)
        throw new Error('Expected Segment anchor');
      return operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId,
        segmentId,
        itemId
      });
    };

    const persisted = await search('Older needle');
    expect(persisted).toMatchObject({
      partial: false,
      matches: [{ snippet: { match: 'Older needle' } }]
    });
    const anchor = persisted.matches[0]!;
    const window = sessionHistoryWindowSchema.parse(await readWindow(anchor));
    expect(window.segments.find(({ id }) => id === anchor.segmentId)?.items[0]).toMatchObject({
      id: anchor.itemId,
      kind: 'user_message',
      payload: { text: 'Older needle', clientMessageId: null, delivery: 'ACCEPTED' }
    });
    expect(await search('Internal marker')).toMatchObject({ matches: [], partial: false });

    listMessages.mockResolvedValue({
      messages: [...rows('edge', 'Earliest visible input'), ...recent],
      nextCursor: 'earlier-native-page'
    });
    expect(await search('Older needle')).toEqual({ matches: [], nextCursor: null, partial: true });
    const latest = await search('Recent needle');
    expect(latest).toMatchObject({
      partial: true,
      matches: [{ snippet: { match: 'Recent needle' } }]
    });
    const latestHit = latest.matches[0]!;
    const bounded = sessionHistoryWindowSchema.parse(await readWindow(latestHit));
    expect(bounded.segments.map(({ id }) => id)).toContain(latestHit.segmentId);
    expect(bounded.beforeCursor).not.toBeNull();
    await expect(
      operation(connector, 'session.history.window', {
        workspaceId: workspace.id,
        sessionId: latestHit.sessionId,
        cursor: bounded.beforeCursor!
      })
    ).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    await expect(readWindow(anchor)).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    listMessages.mockResolvedValue({ messages: [], nextCursor: 'earlier-native-page' });
    expect(await search('Older needle')).toEqual({ matches: [], nextCursor: null, partial: true });
    await expect(readWindow(anchor)).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    listMessages.mockResolvedValue({ messages: [], nextCursor: null });
    expect(await search('Older needle')).toEqual({ matches: [], nextCursor: null, partial: false });
    await expect(readWindow(anchor)).rejects.toThrow('SESSION_HISTORY_ANCHOR_NOT_FOUND');
  });
  it.each([true, false])(
    'keeps other Runner hits when OpenCode discovery fails=%s',
    async (fails) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-discovery-opencode-'));
      const database = new NodeDatabase(':memory:', 'discovery-opencode');
      const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true },
          claudeCode: { available: false },
          openCode: { available: true }
        }
      });
      rewindFixtures.push({ root, connector });
      const {
        runtime,
        runners,
        openCodeClient: { client }
      } = connector as unknown as {
        runtime: NodeRuntimeState;
        runners: RunnerRegistry;
        openCodeClient: { client: OpenCodeServerClient };
      };
      const session = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: root
      });
      const { run } = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'message',
        content: 'Other Runner needle'
      });
      runtime.finishRun(run.id, 'SUCCEEDED');
      vi.spyOn(runners.require('codex'), 'discoverSessions').mockResolvedValue([session]);
      const listSessions = vi.spyOn(client, 'sessions').mockImplementation(async () => {
        if (fails) throw new Error('Official catalog unavailable');
        return [];
      });
      const search = async () =>
        sessionHistorySearchPageSchema.parse(
          await operation(connector, 'workspace.sessions.history.search', {
            workspaceId: workspace.id,
            query: 'needle'
          })
        );
      expect(await search()).toMatchObject({
        partial: fails,
        matches: [{ sessionId: session.id }]
      });
      if (fails) {
        const persisted = 'registered-codex-session';
        database.saveNativeSessionMetadata({
          workspaceId: workspace.id,
          runner: 'codex',
          externalSessionId: persisted
        });
        await expect(
          operation(connector, 'session.list', { workspaceId: workspace.id })
        ).resolves.toMatchObject({
          sessions: expect.arrayContaining(
            [{ id: session.id }, { id: persisted }].map((fields) => expect.objectContaining(fields))
          )
        });
        expect(listSessions).toHaveBeenCalledOnce();
        database.deleteSessionRecord(persisted);
        listSessions.mockResolvedValue([]);
        expect(await search()).toMatchObject({
          partial: false,
          matches: [{ sessionId: session.id }]
        });
        expect(listSessions).toHaveBeenCalledTimes(2);
        expect(await search()).toMatchObject({
          partial: false,
          matches: [{ sessionId: session.id }]
        });
        expect(listSessions).toHaveBeenCalledTimes(2);
      }
    }
  );
  it('routes history activity and synchronous projection cleanup through the lazily bound resume owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-history-resume-owner-'));
    const database = new NodeDatabase(':memory:', 'history-resume-owner');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    rewindFixtures.push({ root, connector });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      runners: RunnerRegistry;
      nativeSessionProjectionService: NativeSessionProjectionService;
      conversationHistoryService: ConversationHistoryService;
      externalSessionResumeService: ExternalSessionResumeService;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: root,
      externalSessionId: 'history-activity-native',
      nativeControl: 'EXTERNAL'
    });
    internals.nativeSessionProjectionService.remember([session]);
    const activity = vi.spyOn(internals.runners.require('codex'), 'readExternalActivity');
    const setActivity = vi.spyOn(internals.externalSessionResumeService, 'setActivity');
    activity.mockResolvedValue(undefined);
    await internals.conversationHistoryService.refreshExternalActivity(session);
    expect(setActivity).not.toHaveBeenCalled();
    expect(internals.externalSessionResumeService.activity(session.id) !== undefined).toBe(false);

    activity.mockResolvedValue('BUSY');
    await internals.conversationHistoryService.refreshExternalActivity(session);
    expect(setActivity).toHaveBeenLastCalledWith(session.id, 'BUSY');
    expect(internals.externalSessionResumeService.activity(session.id)).toBe('BUSY');
    activity.mockResolvedValue(undefined);
    await internals.conversationHistoryService.refreshExternalActivity(session);
    expect(setActivity).toHaveBeenCalledTimes(1);
    expect(internals.externalSessionResumeService.activity(session.id)).toBe('BUSY');
    activity.mockResolvedValue('IDLE');
    await internals.conversationHistoryService.refreshExternalActivity(session);
    expect(setActivity).toHaveBeenLastCalledWith(session.id, 'IDLE');
    expect(internals.externalSessionResumeService.activity(session.id)).toBe('IDLE');
    expect(setActivity).toHaveBeenCalledTimes(2);

    const release = vi.spyOn(internals.externalSessionResumeService, 'forgetSessions');
    expect(
      internals.nativeSessionProjectionService.forget(session, new Set([session.id]))
    ).toBeUndefined();
    expect(release).toHaveBeenCalledExactlyOnceWith(new Set([session.id]), new Set([session.id]));
    expect(internals.externalSessionResumeService.activity(session.id) !== undefined).toBe(false);
    expect(
      internals.nativeSessionProjectionService.cachedNative().some((item) => item.id === session.id)
    ).toBe(false);
    expect(internals.runtime.getAgentSession(session.id)).toBeUndefined();
  });
  it('increments Copy suffixes for rewind branches and preserves the complete suffix at the length limit', () => {
    const title = rewindTitle('A'.repeat(160), [
      `${'A'.repeat(151)} (Copy 1)`,
      `${'A'.repeat(151)} (Copy 2)`
    ]);
    expect(title).toHaveLength(160);
    expect(title).toMatch(/ \(Copy 3\)$/);
    expect(rewindTitle('Original session (Copy 1)', ['Original session (Copy 1)'])).toBe(
      'Original session (Copy 2)'
    );
  });
  it('forks a long MAR Agent conversation at its native boundary without reading history pages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-checked-rewind-'));
    const database = new NodeDatabase(':memory:', 'checked-rewind');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = new NodeConnector({ reconnect: false, database });
    rewindFixtures.push({ root, connector });
    const { runtime, marAgentClient, conversationHistoryService } = connector as unknown as {
      runtime: NodeRuntimeState;
      marAgentClient: MarAgentRunner;
      conversationHistoryService: ConversationHistoryService;
    };
    const runner = new MarAgentRunner(root);
    const fork = vi
      .spyOn(marAgentClient, 'forkNative')
      .mockImplementation(runner.forkNative.bind(runner));
    const history = vi
      .spyOn(conversationHistoryService, 'read')
      .mockRejectedValue(new Error('UNEXPECTED_HISTORY_READ'));
    const store = await JsonlSessionStore.open(root);
    try {
      const native = await store.createSession({ workspace: root, title: 'Original' });
      for (let i = 0; i < 105; i++) {
        await store.append(native.id, {
          type: 'turn.user',
          payload: { prompt: `Message ${i}`, clientMessageId: `message-${i}` },
          executionId: `execution-${i}`,
          turnId: `native-${i}`
        });
      }
      const source = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: root,
        externalSessionId: native.id,
        nativeControl: 'MAR_MANAGED',
        title: 'Original'
      });
      const rewind = (boundary: string | null) =>
        operation(connector, 'session.rewind', {
          sessionId: source.id,
          boundary
        }) as Promise<{ session: NodeAgentSession }>;
      await expect(rewind('unknown')).rejects.toThrow('MAR_AGENT_REWIND_TARGET_INVALID');
      expect(runtime.listAgentSessions()).toHaveLength(1);
      const before = await rewind('native-0');
      const after = await rewind('native-1');
      const empty = await rewind(null);
      for (const [branch, retained] of [
        [before, ['native-0']],
        [after, ['native-0', 'native-1']],
        [empty, []]
      ] as const) {
        const records = await store.read(branch.session.externalSessionId!);
        expect(records.map(({ type }) => type)).toEqual([
          'session.created',
          ...retained.map(() => 'turn.user'),
          'model.context'
        ]);
        expect(records.map(({ turnId }) => turnId)).toEqual([
          undefined,
          ...retained,
          retained.at(-1)
        ]);
        expect(records.at(-1)?.payload).toMatchObject({ role: 'user', forkBoundary: true });
      }
      expect(await store.read(native.id)).toHaveLength(106);
      const release = await store.acquireSessionLease(native.id);
      try {
        await expect(rewind('native-1')).rejects.toThrow('MAR_AGENT_SESSION_LOCKED');
      } finally {
        await release();
      }
      expect(history).not.toHaveBeenCalled();
    } finally {
      fork.mockRestore();
      history.mockRestore();
      await store.close();
    }
  });
  it.each(['codex', 'claude-code', 'opencode'] as const)(
    'forwards the %s Rewind boundary to the native fork without rereading history',
    async (runner) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-session-rewind-'));
      const database = new NodeDatabase(':memory:', 'node-session-rewind');
      const workspace = database.saveWorkspace({
        path: root,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: true, version: '2.1' }
        }
      });
      rewindFixtures.push({ root, connector });
      const internals = connector as unknown as {
        conversationHistoryService: ConversationHistoryService;
        codexClient: {
          forkNative(
            session: unknown,
            boundary: string | null,
            title: string
          ): Promise<string | null>;
        };
        claudeClient: {
          forkNative(
            session: unknown,
            boundary: string | null,
            title: string
          ): Promise<string | null>;
        };
        openCodeClient: {
          forkNative(
            session: unknown,
            boundary: string | null,
            title: string
          ): Promise<string | null>;
        };
        sessionCatalogService: {
          options: {
            present: (session: NodeAgentSession) => NodeAgentSession;
          };
        };
        runtime: {
          createAgentSession(input: Record<string, unknown>): { readonly id: string };
          createMessageRun(input: Record<string, unknown>): {
            readonly run: { readonly id: string };
          };
        };
      };
      const source = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner,
        cwd: workspace.path,
        externalSessionId: 'source-native',
        nativeControl: 'MAR_MANAGED',
        title: 'Original session (Copy 1)'
      });
      internals.sessionCatalogService.options.present = (session) =>
        ({
          ...session,
          runtime: { level: 'MANAGED', capabilities: [], reasonCode: null }
        }) as NodeAgentSession;
      const history = vi.spyOn(internals.conversationHistoryService, 'read');
      const fork = vi
        .spyOn(
          internals[
            (
              {
                codex: 'codexClient',
                'claude-code': 'claudeClient',
                opencode: 'openCodeClient'
              } as const
            )[runner]
          ],
          'forkNative'
        )
        .mockResolvedValueOnce('forked-native')
        .mockResolvedValueOnce('forked-native-2')
        .mockResolvedValueOnce(null);
      await expect(
        operation(connector, 'session.rewind', {
          sessionId: '',
          turnId: 'turn-1',
          position: 'AFTER',
          boundary: 'message-1'
        })
      ).rejects.toThrow('SESSION_REWIND_INVALID');
      await expect(
        operation(connector, 'session.rewind', {
          sessionId: source.id,
          turnId: 'turn-1',
          position: 'AFTER',
          boundary: ''
        })
      ).rejects.toThrow('SESSION_REWIND_INVALID');
      const result = (await operation(connector, 'session.rewind', {
        sessionId: source.id,
        turnId: 'turn-1',
        position: 'AFTER',
        boundary: 'message-1'
      })) as { readonly session: { readonly id: string; readonly runnerTitle: string } };
      expect(fork).toHaveBeenCalledWith(
        expect.objectContaining({ id: source.id }),
        'message-1',
        'Original session (Copy 2)'
      );
      expect(result.session).toMatchObject({
        id: 'forked-native',
        runnerTitle: 'Original session (Copy 2)'
      });
      await operation(connector, 'session.rewind', {
        sessionId: source.id,
        turnId: 'turn-1',
        position: 'AFTER',
        boundary: 'message-1'
      });
      expect(fork).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: source.id }),
        'message-1',
        'Original session (Copy 3)'
      );
      const empty = (await operation(connector, 'session.rewind', {
        sessionId: source.id,
        turnId: 'turn-1',
        position: 'BEFORE',
        boundary: null
      })) as { session: NodeAgentSession };
      expect(empty.session.externalSessionId).toBeNull();
      expect(empty.session.runner).toBe(runner);
      expect(fork).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: source.id }),
        null,
        'Original session (Copy 4)'
      );
      internals.runtime.createMessageRun({
        sessionId: source.id,
        clientMessageId: 'active-rewind-message',
        content: 'message from the active run'
      });
      fork.mockRejectedValueOnce(new Error('CLAUDE_FORK_BUSY'));
      await expect(
        operation(connector, 'session.rewind', {
          sessionId: source.id,
          turnId: 'turn-1',
          position: 'AFTER',
          boundary: 'message-1'
        })
      ).rejects.toThrow('CLAUDE_FORK_BUSY');
      expect(fork).toHaveBeenCalledTimes(4);
      expect(history).not.toHaveBeenCalled();
    }
  );
  it('keeps completed Codex Rewind boundaries visible during a later managed Run', async () => {
    const database = new NodeDatabase(':memory:', 'node-codex-active-rewind');
    const workspace = database.saveWorkspace({
      path: '/workspace/codex-active-rewind',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): NodeAgentSession;
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
        finishRun(runId: string, status: 'SUCCEEDED'): void;
        listConversationTurns(input: { sessionId: string }): { turns: NodeConversationTurn[] };
      };
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: 'codex-active-rewind',
        nativeControl: 'MAR_MANAGED'
      });
      const completed = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'completed-message',
        content: 'First request'
      }).run;
      internals.runtime.finishRun(completed.id, 'SUCCEEDED');
      internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'active-message',
        content: 'Second request'
      });
      const nativeRead = vi.spyOn(internals.conversationHistoryService, 'readNative');
      vi.spyOn(internals.conversationHistoryService, 'readOfficial').mockResolvedValue({
        turns: [
          {
            ...internals.runtime.listConversationTurns({ sessionId: session.id }).turns[0]!,
            rewind: { before: null, after: 'native-turn-1' }
          }
        ],
        nextCursor: null
      });

      const page = await internals.conversationHistoryService.read(session, {});
      expect(page.source).toBe('runtime');
      expect(page.turns.find((turn) => turn.status === 'SUCCEEDED')?.rewind).toEqual({
        before: null,
        after: 'native-turn-1'
      });
      expect(nativeRead).not.toHaveBeenCalled();
    } finally {
      connector.stop();
    }
  });
  it.each(['mar-agent', 'codex'] as const)(
    'performs supported %s Rollback at a terminal user-message boundary and blocks concurrent messages',
    async (runner) => {
      const database = new NodeDatabase(':memory:', 'node-session-rollback');
      const workspace = database.saveWorkspace({
        path: '/workspace/rollback',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: true, version: '2.1' },
          marAgent: { available: true, version: '0.9.49' }
        }
      });
      const internals = connector as unknown as {
        conversationHistoryService: ConversationHistoryService;
        marAgentClient: MarAgentRunner;
        codexClient: {
          supportsRollback(session: NodeAgentSession): boolean;
          rollbackNative(
            session: NodeAgentSession,
            boundary: string | null,
            target?: string
          ): Promise<number>;
        };
        nativeSessionWatchService: { invalidate(sessionId: string): void };
        workspaceSessionService: { invalidateCache(workspaceId: string): void };
        workspaceWorkbenchService: {
          invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
        };
        promptCompletion: { invalidateSession(workspaceId: string, sessionId: string): void };
        runtime: {
          createAgentSession(input: Record<string, unknown>): NodeAgentSession;
          createMessageRun(input: Record<string, unknown>): {
            readonly run: { readonly id: string };
          };
          createQueueItem(input: Record<string, unknown>): unknown;
          pauseSessionQueue(sessionId: string): void;
          sessionQueue(sessionId: string): {
            readonly version: number;
            readonly paused: boolean;
            readonly itemIds: readonly string[];
          };
          finishRun(runId: string, status: 'SUCCEEDED'): unknown;
          listConversationTurns(input: { sessionId: string }): {
            readonly turns: readonly unknown[];
          };
        };
      };
      const createSession = (runner: 'mar-agent' | 'claude-code' | 'codex') =>
        internals.runtime.createAgentSession({
          workspaceId: workspace.id,
          runner,
          cwd: workspace.path,
          externalSessionId: `${runner}-${crypto.randomUUID()}`,
          nativeControl: 'MAR_MANAGED'
        });
      if (runner === 'codex')
        vi.spyOn(internals.codexClient, 'supportsRollback').mockReturnValue(true);
      const source = createSession(runner);
      const initialText =
        runner === 'mar-agent'
          ? `${serializeComposerTag('mar_session_origin', {
              sessionId: 'parent-session',
              name: 'Parent session',
              relation: 'parent'
            })}\nInitial task`
          : 'message to restore';
      const before = runner === 'mar-agent' ? null : `before-${source.id}`;
      const activeSource = createSession(runner);
      const queuedSource = createSession(runner);
      const otherRunner = createSession('claude-code');
      const terminalRun = internals.runtime.createMessageRun({
        sessionId: source.id,
        clientMessageId: 'terminal-message',
        content: initialText
      }).run;
      internals.runtime.finishRun(terminalRun.id, 'SUCCEEDED');
      internals.runtime.createMessageRun({
        sessionId: activeSource.id,
        clientMessageId: 'active-message',
        content: 'active'
      });
      internals.runtime.createQueueItem({
        sessionId: queuedSource.id,
        clientMessageId: 'queued-message',
        content: 'queued'
      });
      internals.runtime.pauseSessionQueue(queuedSource.id);
      const pausedQueue = internals.runtime.sessionQueue(queuedSource.id);
      const history = vi
        .spyOn(internals.conversationHistoryService, 'read')
        .mockImplementation(async (session) => ({
          turns: [
            {
              id: `turn-${session.id}`,
              sessionId: session.id,
              runId: null,
              userItemId: `user-${session.id}`,
              status: 'SUCCEEDED',
              model: null,
              effort: null,
              access: null,
              rewind: {
                before: session.id === source.id ? before : `before-${session.id}`,
                after: `after-${session.id}`
              },
              items: [
                {
                  id: `user-${session.id}`,
                  sessionId: session.id,
                  turnId: `turn-${session.id}`,
                  runId: null,
                  parentItemId: null,
                  sourceSequence: null,
                  revision: 0,
                  kind: 'user_message',
                  status: 'COMPLETED',
                  payload: { text: session.id === source.id ? initialText : 'message to restore' },
                  startedAt: 1,
                  completedAt: 1
                }
              ],
              startedAt: 1,
              completedAt: 1
            }
          ],
          nextCursor: null,
          snapshotSequence: 1,
          source: 'official',
          readAt: 1,
          latestVisibleAt: 1
        }));
      let completeRollback!: (value: number) => void;
      const rollback =
        runner === 'codex'
          ? vi.spyOn(internals.codexClient, 'rollbackNative')
          : vi.spyOn(internals.marAgentClient, 'rollbackUserMessage');
      rollback.mockImplementation(
        () =>
          new Promise<number>((resolve) => {
            completeRollback = resolve;
          })
      );
      const invalidateHistory = vi.spyOn(internals.nativeSessionWatchService, 'invalidate');
      const invalidateWorkspace = vi.spyOn(internals.workspaceSessionService, 'invalidateCache');
      const refreshDirectory = vi.spyOn(internals.workspaceWorkbenchService, 'invalidateTopic');
      const invalidatePrediction = vi.spyOn(internals.promptCompletion, 'invalidateSession');

      try {
        await expect(
          operation(connector, 'session.rollback', {
            sessionId: otherRunner.id,
            turnId: `turn-${otherRunner.id}`,
            boundary: `before-${otherRunner.id}`
          })
        ).rejects.toThrow('SESSION_ROLLBACK_UNAVAILABLE');
        if (runner === 'codex') {
          await expect(
            operation(connector, 'session.rollback', {
              sessionId: source.id,
              turnId: `turn-${source.id}`,
              boundary: 'forged'
            })
          ).rejects.toThrow('SESSION_ROLLBACK_TARGET_INVALID');
          const read = history.getMockImplementation()!;
          history.mockImplementation(async (...args) => ({
            ...(await read(...args)),
            nextCursor: 'older-page'
          }));
          try {
            await expect(
              operation(connector, 'session.rollback', {
                sessionId: source.id,
                turnId: 'missing-turn',
                boundary: before
              })
            ).rejects.toThrow('SESSION_ROLLBACK_TARGET_INVALID');
            expect(rollback).not.toHaveBeenCalled();
          } finally {
            history.mockImplementation(read);
          }
        }
        await expect(
          operation(connector, 'session.rollback', {
            sessionId: activeSource.id,
            turnId: `turn-${activeSource.id}`,
            boundary: `before-${activeSource.id}`
          })
        ).rejects.toThrow('SESSION_ACTIVE');
        const pending = operation(connector, 'session.rollback', {
          sessionId: source.id,
          turnId: `turn-${source.id}`,
          itemId: `user-${source.id}`,
          boundary: before
        });
        await vi.waitFor(() => expect(rollback).toHaveBeenCalledOnce());
        expect(() =>
          internals.runtime.createMessageRun({
            sessionId: source.id,
            clientMessageId: 'racing-message',
            content: 'must be rejected'
          })
        ).toThrow('SESSION_ACTIVE');
        completeRollback(1_789_000_000_000);

        await expect(pending).resolves.toMatchObject({
          session: { id: source.id, lastActivityAt: 1_789_000_000_000 }
        });
        if (runner === 'codex') {
          expect(rollback).toHaveBeenCalledWith(
            expect.objectContaining({ id: source.id, runner }),
            before,
            `after-${source.id}`,
            undefined
          );
        } else {
          expect(rollback).toHaveBeenCalledWith(
            expect.objectContaining({ id: source.id, runner }),
            { turnId: `turn-${source.id}`, itemId: `user-${source.id}`, boundary: before },
            undefined
          );
          expect(history).not.toHaveBeenCalled();
        }
        expect(internals.runtime.listConversationTurns({ sessionId: source.id }).turns).toEqual([]);
        expect(invalidateHistory).toHaveBeenCalledWith(source.id);
        expect(invalidateWorkspace).not.toHaveBeenCalled();
        expect(refreshDirectory).not.toHaveBeenCalledWith(workspace.id, 'sessions');
        expect(invalidatePrediction).toHaveBeenCalledExactlyOnceWith(workspace.id, source.id);
        expect(() =>
          internals.runtime.createMessageRun({
            sessionId: source.id,
            clientMessageId: 'after-rollback',
            content: 'allowed again'
          })
        ).not.toThrow();
        rollback.mockResolvedValueOnce(1_789_000_000_001);
        await expect(
          operation(connector, 'session.rollback', {
            sessionId: queuedSource.id,
            turnId: `turn-${queuedSource.id}`,
            boundary: `before-${queuedSource.id}`
          })
        ).resolves.toMatchObject({ session: { id: queuedSource.id } });
        expect(internals.runtime.sessionQueue(queuedSource.id)).toEqual(pausedQueue);
        expect(rollback).toHaveBeenCalledTimes(2);
      } finally {
        await connector.stop();
      }
    }
  );
});
