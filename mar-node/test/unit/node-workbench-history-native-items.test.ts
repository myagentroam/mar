import './support/node-workbench-history-fixture.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JsonlSessionStore } from '../../../mar-agent/dist/session/store/index.js';
import { NodeConnector } from '../../src/connector.js';
import { ConversationHistoryService } from '../../src/service/conversation-history-service.js';
import type { NodeConversationTurn } from '../../src/runtime-model.js';
import type { NativeSessionProjectionService } from '../../src/session/native-session-projection-service.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { withClaudePlanTag } from '../../src/runner-command-engine.js';
import { executeNodeOperation as operation } from './support/node-connector.js';

describe('Node Workbench history projection and pagination', () => {
  it('strips Claude Plan tags from native history and reuses the runtime user message clientMessageId', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-native-client-message');
    const workspace = database.saveWorkspace({
      path: '/workspace/claude-native-client-message',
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
        claudeCode: { available: true, version: 'claude 2.1.0' }
      }
    });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      externalSessionId: 'claude-native-client-message',
      nativeControl: 'MAR_MANAGED'
    });
    internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'browser-message',
      content: 'inspect the current project'
    });
    internals.conversationHistoryService.readNative = async () => ({
      runner: 'claude-code',
      externalSessionId: 'claude-native-client-message',
      cwd: workspace.path,
      digest: 'native-history',
      lastActivityAt: Date.now(),
      items: [
        {
          kind: 'message',
          role: 'USER',
          text: withClaudePlanTag('inspect the current project'),
          createdAt: null
        }
      ]
    });

    const page = (await operation(connector, 'session.turns.list', { sessionId: session.id })) as {
      turns: {
        id: string;
        runId: string | null;
        startedAt: number | null;
        items: {
          turnId: string;
          runId: string | null;
          kind: string;
          payload: { clientMessageId?: string | null; text?: string };
        }[];
      }[];
    };
    expect(page.turns[0]?.runId).toBeTruthy();
    expect(page.turns[0]?.items[0]).toMatchObject({
      turnId: page.turns[0]?.id,
      runId: page.turns[0]?.runId
    });
    expect(page.turns[0]?.items[0]?.payload.clientMessageId).toBe('browser-message');
    expect(page.turns[0]?.items[0]?.payload.text).toBe('inspect the current project');
    expect(page.turns[0]?.startedAt).toEqual(expect.any(Number));
    connector.stop();
  });
  it('prevents later JSONL or legacy official titles from overwriting a renamed Codex session', () => {
    const database = new NodeDatabase(':memory:', 'node-codex-title-cache');
    const workspace = database.saveWorkspace({
      path: '/workspace/codex-title-cache',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveNativeSessionMetadata({
      runner: 'codex',
      externalSessionId: 'thread-renamed',
      workspaceId: workspace.id,
      runnerTitle: 'renamed title',
      runnerTitlePending: true,
      modelId: 'gpt-5.6-terra',
      effort: 'high',
      access: 'workspace-write'
    });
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
    const internals = connector as unknown as {
      nativeSessionProjectionService: NativeSessionProjectionService;
    };
    expect(
      internals.nativeSessionProjectionService.project({
        workspace,
        runner: 'codex',
        externalSessionId: 'thread-renamed',
        cwd: workspace.path,
        title: 'original title',
        titleOrigin: 'NATIVE'
      }).runnerTitle
    ).toBe('renamed title');
    expect(
      internals.nativeSessionProjectionService.project({
        workspace,
        runner: 'codex',
        externalSessionId: 'thread-renamed',
        cwd: workspace.path
      })
    ).toMatchObject({
      modelId: 'gpt-5.6-terra',
      effort: 'high',
      access: 'workspace-write'
    });
    expect(
      internals.nativeSessionProjectionService.project({
        workspace,
        runner: 'codex',
        externalSessionId: 'thread-renamed',
        cwd: workspace.path,
        title: 'original title',
        titleOrigin: 'OFFICIAL'
      }).runnerTitle
    ).toBe('renamed title');
    expect(
      database.getNativeSessionMetadata('codex', 'thread-renamed', workspace.id)
    ).toMatchObject({
      runnerTitle: 'renamed title',
      runnerTitlePending: true
    });
    internals.nativeSessionProjectionService.project({
      workspace,
      runner: 'codex',
      externalSessionId: 'thread-renamed',
      cwd: workspace.path,
      title: 'renamed title',
      titleOrigin: 'OFFICIAL'
    });
    expect(
      database.getNativeSessionMetadata('codex', 'thread-renamed', workspace.id)
    ).toMatchObject({
      runnerTitle: 'renamed title',
      runnerTitlePending: false
    });
    connector.stop();
  });
  it('keeps the discovered Runner title when opening session details instead of falling back to the first-message temporary title', async () => {
    const database = new NodeDatabase(':memory:', 'node-managed-runner-title-sync');
    const workspace = database.saveWorkspace({
      path: '/workspace/managed-runner-title-sync',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: unknown): NodeAgentSession;
      };
      nativeSessionProjectionService: NativeSessionProjectionService;
    };
    const managed = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      externalSessionId: 'thread-managed-runner-title-sync',
      nativeControl: 'MAR_MANAGED',
      cwd: workspace.path,
      title: 'first user message'
    });
    internals.nativeSessionProjectionService.remember([
      {
        ...managed,
        runnerTitle: 'Runner correct title',
        titleSource: 'RUNNER',
        externalDiscovered: true
      }
    ]);

    try {
      const listed = (await operation(connector, 'session.list', {})) as {
        readonly sessions: readonly NodeAgentSession[];
      };
      expect(listed.sessions).toEqual([
        expect.objectContaining({ id: managed.id, runnerTitle: 'Runner correct title' })
      ]);

      await expect(operation(connector, 'session.get', { sessionId: managed.id })).resolves.toEqual(
        expect.objectContaining({
          session: expect.objectContaining({
            id: managed.id,
            runnerTitle: 'Runner correct title',
            titleSource: 'RUNNER'
          })
        })
      );

      internals.nativeSessionProjectionService.remember([
        {
          ...managed,
          runnerTitle: 'latest user message preview',
          titleSource: 'AUTO',
          externalDiscovered: true
        }
      ]);
      const listedAfterPreview = (await operation(connector, 'session.list', {})) as {
        readonly sessions: readonly NodeAgentSession[];
      };
      expect(listedAfterPreview.sessions).toEqual([
        expect.objectContaining({
          id: managed.id,
          runnerTitle: 'Runner correct title',
          titleSource: 'RUNNER'
        })
      ]);
      await expect(operation(connector, 'session.get', { sessionId: managed.id })).resolves.toEqual(
        expect.objectContaining({
          session: expect.objectContaining({
            id: managed.id,
            runnerTitle: 'Runner correct title',
            titleSource: 'RUNNER'
          })
        })
      );
    } finally {
      connector.stop();
    }
  });
  it('preserves pending user-input cards from Node and deduplicates them by requestId when refreshing Codex history', async () => {
    const database = new NodeDatabase(':memory:', 'node-pending-user-input');
    const workspace = database.saveWorkspace({
      path: '/workspace/pending-input',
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
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
      };
      emitConversationItem(runId: string, item: Record<string, unknown>): void;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-pending'
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'pending-input-message',
      content: 'select a scope'
    }).run;
    internals.conversationHistoryService.readOfficial = async () => ({
      turns: [
        {
          id: 'official-pending-turn',
          sessionId: session.id,
          runId: null,
          userItemId: null,
          status: 'RUNNING',
          model: null,
          effort: null,
          access: null,
          startedAt: 1,
          completedAt: null,
          items: [
            {
              id: 'official-pending-input',
              sessionId: session.id,
              turnId: 'official-pending-turn',
              runId: null,
              parentItemId: null,
              sourceSequence: null,
              revision: 0,
              kind: 'user_input_request',
              status: 'PENDING',
              payload: { requestId: 'request-pending', questions: [] },
              startedAt: 1,
              completedAt: null
            }
          ]
        }
      ],
      nextCursor: null
    });
    internals.emitConversationItem(run.id, {
      itemId: 'pending-input',
      kind: 'user_input_request',
      status: 'PENDING',
      payload: {
        requestId: 'request-pending',
        questions: [
          {
            id: 'scope',
            prompt: 'Optimization scope?',
            input: 'SINGLE_SELECT',
            options: [],
            allowOther: false
          }
        ]
      }
    });

    const page = (await operation(connector, 'session.turns.list', { sessionId: session.id })) as {
      snapshotSequence: number;
      turns: {
        runId: string | null;
        items: { kind: string; status: string; payload: { requestId?: string } }[];
      }[];
    };
    expect(page.snapshotSequence).toBeGreaterThanOrEqual(0);
    expect(page.turns).toContainEqual(
      expect.objectContaining({
        runId: run.id,
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'user_input_request',
            status: 'PENDING',
            payload: expect.objectContaining({ requestId: 'request-pending' })
          })
        ])
      })
    );
    expect(
      page.turns.flatMap((turn) =>
        turn.items.filter((item) => item.payload.requestId === 'request-pending')
      )
    ).toHaveLength(1);
    connector.stop();
  });
  it('matches official Turns by submission rather than collapsing two Turns of a continuous Run', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-continuous-history-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const database = new NodeDatabase(':memory:', 'node-continuous-run-turns');
    const workspace = database.saveWorkspace({
      path: '/workspace/continuous-run-turns',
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
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
        createQueueItem(input: Record<string, unknown>): unknown;
        claimNextQueueItem(sessionId: string): unknown;
        finishRun(runId: string, status: 'SUCCEEDED'): void;
        listConversationTurns(input: { sessionId: string }): { turns: NodeConversationTurn[] };
      };
      emitConversationItem(runId: string, item: Record<string, unknown>): void;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: 'thread-continuous-run'
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'first-submission',
      content: 'First request'
    }).run;
    internals.emitConversationItem(run.id, {
      itemId: 'first-answer',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'First answer' }
    });
    internals.runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'second-submission',
      content: 'Second request'
    });
    internals.runtime.claimNextQueueItem(session.id);
    internals.emitConversationItem(run.id, {
      itemId: 'second-answer',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'Second answer' }
    });
    internals.runtime.finishRun(run.id, 'SUCCEEDED');
    const runtimeTurns = internals.runtime.listConversationTurns({ sessionId: session.id }).turns;
    internals.conversationHistoryService.readOfficial = async () => ({
      turns: runtimeTurns.map((turn, index) => ({
        ...turn,
        id: `official-turn-${index}`,
        status: 'INTERRUPTED',
        completedAt: null,
        items: turn.items.map((item, itemIndex) => ({
          ...item,
          id: `official-item-${index}-${itemIndex}`,
          turnId: `official-turn-${index}`
        }))
      })),
      nextCursor: null
    });
    try {
      const page = await internals.conversationHistoryService.readHistoryPage(
        { ...session, runner: 'mar-agent' } as never,
        {}
      );
      expect(page.source).toBe('official');
      expect(page.turns.map((turn) => turn.items.map((item) => item.payload))).toEqual([
        expect.arrayContaining([expect.objectContaining({ text: 'First answer' })]),
        expect.arrayContaining([expect.objectContaining({ text: 'Second answer' })])
      ]);
      expect(page.turns.map((turn) => turn.id)).toEqual(['official-turn-0', 'official-turn-1']);
    } finally {
      connector.stop();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  it('uses the native boundary for a stopped managed SDK Turn and rolls back that message', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-stopped-rollback-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const database = new NodeDatabase(':memory:', 'node-sdk-stopped-rollback');
    const workspace = database.saveWorkspace({
      path: '/workspace/sdk-stopped-rollback',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): NodeAgentSession;
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
        finishRun(runId: string, status: 'INTERRUPTED'): void;
        listConversationTurns(input: { sessionId: string }): { turns: NodeConversationTurn[] };
      };
    };
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({
        title: 'Stopped SDK turn',
        workspace: workspace.path
      });
      try {
        for (const [turnId, clientMessageId] of [
          ['native-previous', 'earlier-submission'],
          ['native-current', 'stopped-submission']
        ] as const) {
          await store.append(native.id, {
            type: 'turn.user',
            turnId,
            executionId: turnId,
            payload: { prompt: turnId, clientMessageId }
          });
        }
      } finally {
        await store.close();
      }
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: native.id,
        nativeControl: 'MAR_MANAGED'
      });
      const run = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'stopped-submission',
        content: 'Stop this request'
      }).run;
      internals.runtime.finishRun(run.id, 'INTERRUPTED');
      const local = internals.runtime.listConversationTurns({ sessionId: session.id }).turns[0]!;
      const nativeCurrent: NodeConversationTurn = {
        ...local,
        id: 'native-current',
        runId: null,
        userItemId: 'native-current:user',
        rewind: { before: 'native-previous', after: 'native-current' },
        items: local.items.map((item) => ({
          ...item,
          id: 'native-current:user',
          turnId: 'native-current',
          runId: null
        }))
      };
      const nativePrevious: NodeConversationTurn = {
        ...nativeCurrent,
        id: 'native-previous',
        status: 'SUCCEEDED',
        userItemId: 'native-previous:user',
        rewind: { before: null, after: 'native-previous' },
        startedAt: 1,
        completedAt: 2,
        items: nativeCurrent.items.map((item) => ({
          ...item,
          id: 'native-previous:user',
          turnId: 'native-previous',
          payload: { text: 'Earlier request', clientMessageId: 'earlier-submission' },
          startedAt: 1,
          completedAt: 2
        }))
      };
      const readOfficial = vi
        .spyOn(internals.conversationHistoryService, 'readOfficial')
        .mockResolvedValue({ turns: [nativePrevious, nativeCurrent], nextCursor: null });
      vi.spyOn(internals.conversationHistoryService, 'readNative').mockResolvedValue(undefined);
      readOfficial.mockResolvedValueOnce({
        turns: [
          nativePrevious,
          {
            ...nativeCurrent,
            id: local.id,
            items: nativeCurrent.items.map((item) => ({
              ...item,
              turnId: local.id,
              payload: { text: 'Different request', clientMessageId: 'different-submission' }
            }))
          }
        ],
        nextCursor: null
      });
      const unmatched = await internals.conversationHistoryService.read(session, {});
      expect(unmatched.turns.find((turn) => turn.id === local.id)?.rewind).toBeUndefined();

      const page = await internals.conversationHistoryService.read(session, {});
      expect(page.source).toBe('official');
      expect(page.turns).toHaveLength(2);
      expect(page.turns.find((turn) => turn.id === local.id)).toMatchObject({
        id: local.id,
        runId: run.id,
        status: 'INTERRUPTED',
        rewind: { before: 'native-previous', after: 'native-current' }
      });
      const watchedPage = await internals.conversationHistoryService.readHistoryPage(session, {});
      expect(watchedPage.turns.find((turn) => turn.id === local.id)?.rewind).toEqual({
        before: 'native-previous',
        after: 'native-current'
      });
      expect(readOfficial).toHaveBeenCalled();
      readOfficial.mockClear();
      await expect(
        operation(connector, 'session.rollback', {
          sessionId: session.id,
          turnId: local.id,
          itemId: local.userItemId!,
          boundary: 'native-previous'
        })
      ).resolves.toMatchObject({ session: { id: session.id } });
      expect(readOfficial).not.toHaveBeenCalled();
      const reopened = await JsonlSessionStore.open(home);
      try {
        expect((await reopened.read(native.id)).map((record) => record.turnId)).toEqual([
          undefined,
          'native-previous'
        ]);
      } finally {
        await reopened.close();
      }
    } finally {
      await connector.stop();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  it('reads a completed managed SDK Turn from its Runtime stream when official history is unavailable', async () => {
    const database = new NodeDatabase(':memory:', 'node-sdk-stream-terminal');
    const workspace = database.saveWorkspace({
      path: '/workspace/sdk-stream-terminal',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
        finishRun(runId: string, status: 'SUCCEEDED'): void;
      };
      emitConversationItem(runId: string, item: Record<string, unknown>): void;
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'sdk-stream-terminal',
        nativeControl: 'MAR_MANAGED'
      });
      const run = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'sdk-submission',
        content: 'Request'
      }).run;
      internals.emitConversationItem(run.id, {
        itemId: 'mar-agent-message:reply',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Final response' }
      });
      internals.runtime.finishRun(run.id, 'SUCCEEDED');
      const readOfficial = vi
        .spyOn(internals.conversationHistoryService, 'readOfficial')
        .mockResolvedValue(undefined);
      const page = await internals.conversationHistoryService.readHistoryPage(
        session as NodeAgentSession,
        {}
      );
      expect(page.source).toBe('runtime');
      expect(page.turns).toHaveLength(1);
      expect(page.turns[0]?.items.map((item) => item.kind)).toEqual([
        'user_message',
        'assistant_message'
      ]);
      expect(page.turns[0]?.rewind).toBeUndefined();
      expect(readOfficial).toHaveBeenCalled();
      readOfficial.mockRejectedValueOnce(new Error('SDK history temporarily unavailable'));
      const retryPage = await internals.conversationHistoryService.readHistoryPage(
        session as NodeAgentSession,
        {}
      );
      expect(retryPage.turns[0]?.rewind).toBeUndefined();
    } finally {
      await connector.stop();
    }
  });
  it('loads older SDK history without replaying a partially persisted current Turn on reconnect', async () => {
    const session = {
      id: 'managed-reconnect',
      runner: 'mar-agent',
      nativeControl: 'MAR_MANAGED',
      externalSessionId: 'managed-reconnect'
    } as NodeAgentSession;
    const turn = (id: string, at: number, clientMessageId: string) =>
      ({
        id,
        sessionId: session.id,
        runId: id === 'runtime-current' ? 'run-current' : null,
        status: id === 'runtime-current' ? 'RUNNING' : 'SUCCEEDED',
        userItemId: `${id}:user`,
        model: null,
        effort: null,
        access: null,
        startedAt: at,
        completedAt: id === 'runtime-current' ? null : at,
        items: [
          {
            id: `${id}:user`,
            kind: 'user_message',
            startedAt: at,
            completedAt: at,
            payload: { clientMessageId }
          }
        ]
      }) as unknown as NodeConversationTurn;
    const runtime = turn('runtime-current', 10, 'current');
    const old = turn('official-old', 2, 'old');
    const laggingCurrent = turn('official-current', 10, 'current');
    const readOfficial = vi.fn(async () => ({ turns: [old, laggingCurrent], nextCursor: null }));
    const service = new ConversationHistoryService({
      runtime: {
        getAgentSession: () => session,
        listConversationTurns: () => ({ turns: [runtime], nextCursor: null })
      },
      runners: {
        require: () => ({
          readConversationHistory: async (readers: {
            official(): Promise<{ turns: NodeConversationTurn[]; nextCursor: null }>;
          }) => ({ ...(await readers.official()), source: 'official' })
        })
      },
      capabilities: () => ({}) as never,
      attachments: {},
      snapshotSequence: () => 1,
      hasActiveRun: () => true,
      setExternalActivity: () => undefined
    } as never);
    service.readOfficial = readOfficial as never;
    service.readNative = async () => undefined;

    const initial = await service.read(session, { limit: 30 });
    const older = await service.readHistoryPage(session, { limit: 30 });
    expect(initial.turns.map((value) => value.id)).toEqual(['runtime-current']);
    expect(older.turns.map((value) => value.id)).toEqual(['official-old']);
    expect(readOfficial).toHaveBeenCalledOnce();
  });
  it('preserves realtime Agent output for the same managed Turn when official history is temporarily unavailable', async () => {
    const database = new NodeDatabase(':memory:', 'node-official-agent-message');
    const workspace = database.saveWorkspace({
      path: '/workspace/official-agent-message',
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
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
      };
      emitRunEvent(runId: string, eventType: string, payload: unknown): void;
    };
    vi.spyOn(internals.conversationHistoryService, 'readOfficial').mockRejectedValue(
      new Error('RPC_UNAVAILABLE')
    );
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-agent-message'
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'agent-message',
      content: 'Please respond'
    }).run;
    internals.emitRunEvent(run.id, 'text.delta', { text: 'the same Agent response' });
    internals.emitRunEvent(run.id, 'run.completed', { status: 'SUCCEEDED' });

    const page = (await operation(connector, 'session.turns.list', { sessionId: session.id })) as {
      turns: { items: { kind: string; payload: { text?: string } }[] }[];
    };
    expect(
      page.turns.flatMap((turn) =>
        turn.items.filter(
          (item) =>
            item.kind === 'assistant_message' && item.payload.text === 'the same Agent response'
        )
      )
    ).toHaveLength(1);
    connector.stop();
  });
  it('presents local Codex command output and Agent text in conversation order', async () => {
    const database = new NodeDatabase(':memory:', 'node-official-item-order');
    const workspace = database.saveWorkspace({
      path: '/workspace/official-item-order',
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
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      nativeSessionProjectionService: NativeSessionProjectionService;
      conversationHistoryService: ConversationHistoryService;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        createMessageRun(input: Record<string, unknown>): { run: { id: string } };
        createExecution(runId: string): { id: string };
      };
      emitConversationItem(runId: string, item: Record<string, unknown>): void;
    };
    vi.spyOn(internals.conversationHistoryService, 'readOfficial').mockRejectedValue(
      new Error('RPC_UNAVAILABLE')
    );
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-item-order'
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'hybrid-item-order',
      content: 'check the status'
    }).run;
    internals.runtime.createExecution(run.id);
    internals.emitConversationItem(run.id, {
      itemId: 'local-command',
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        command: 'git status --short',
        cwd: workspace.path,
        outputPreview: 'command output',
        exitCode: 0,
        durationMs: 1,
        truncated: false
      }
    });
    internals.emitConversationItem(run.id, {
      itemId: 'local-agent',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'checking status', format: 'markdown' }
    });

    const page = (await operation(connector, 'session.turns.list', { sessionId: session.id })) as {
      turns: { items: { kind: string; payload: { text?: string; inputSummary?: string } }[] }[];
    };
    expect(page.turns[0]?.items).toMatchObject([
      { kind: 'user_message', payload: { text: 'check the status' } },
      { kind: 'command_execution', payload: { command: 'git status --short' } },
      { kind: 'assistant_message', payload: { text: 'checking status' } }
    ]);
    connector.stop();
  });
  it('deletes only discovered native sessions and rejects active managed sessions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-session-remove-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const database = new NodeDatabase(':memory:', 'node-session-remove');
    const workspace = database.saveWorkspace({
      path: '/workspace/remove',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const adjacentWorkspace = database.saveWorkspace({
      path: '/workspace/remove-adjacent',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const transcriptDirectory = join(home, '.claude', 'projects', 'workspace-remove');
    const writeTranscript = (id: string, text: string, cwd = workspace.path) =>
      writeFile(
        join(transcriptDirectory, `${id}.jsonl`),
        JSON.stringify({
          type: 'user',
          sessionId: id,
          cwd,
          message: { role: 'user', content: text }
        })
      );
    let connector: NodeConnector | undefined;
    try {
      await mkdir(transcriptDirectory, { recursive: true });
      await writeTranscript('claude-remove', 'delete this one');
      await writeTranscript('claude-active', 'keep the active session');
      await writeTranscript('claude-adjacent', 'keep the adjacent session', adjacentWorkspace.path);
      connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true, version: 'codex-cli 0.147.0' },
          claudeCode: { available: true, version: '2.1' }
        }
      });
      const internals = connector as unknown as {
        conversationHistoryService: ConversationHistoryService;
        promptCompletion: { invalidateSession(workspaceId: string, sessionId: string): void };
        discoverWorkspaceSessions(workspaceId: string): Promise<readonly NodeAgentSession[]>;
        send(type: string, payload: unknown): void;
        workspaceSessionService: { invalidateCache(workspaceId: string): void };
        runtime: {
          createAgentSession(input: {
            workspaceId: string;
            runner: 'claude-code';
            externalSessionId: string;
            nativeControl: 'MAR_MANAGED';
            cwd: string;
          }): { readonly id: string };
          createMessageRun(input: {
            sessionId: string;
            clientMessageId: string;
            content: string;
          }): unknown;
        };
      };
      const discoverWorkspaceSessions = vi.spyOn(internals, 'discoverWorkspaceSessions');
      const warmed = (await operation(connector, 'session.list', {
        workspaceId: workspace.id
      })) as { readonly sessions: readonly NodeAgentSession[] };
      expect(warmed.sessions.map((session) => session.id)).toContain('claude-remove');
      const removable = warmed.sessions.find((session) => session.id === 'claude-remove')!;
      const adjacentWarmed = (await operation(connector, 'session.list', {
        workspaceId: adjacentWorkspace.id
      })) as { readonly sessions: readonly NodeAgentSession[] };
      expect(adjacentWarmed.sessions.map((session) => session.id)).toContain('claude-adjacent');
      expect(removable.id).toBe('claude-remove');
      const renamed = (await operation(connector, 'session.metadata.update', {
        sessionId: removable.id,
        customTitle: 'Claude renamed'
      })) as { readonly session: { readonly id: string; readonly customTitle: string | null } };
      expect(renamed.session).toMatchObject({ customTitle: 'Claude renamed' });
      await operation(connector, 'session.metadata.update', {
        sessionId: removable.id,
        pinned: true
      });
      const detailed = (await operation(connector, 'session.get', {
        sessionId: removable.id
      })) as { readonly session: { readonly pinOrder: number | null } };
      expect(detailed.session.pinOrder).toBe(0);
      for (const customTitle of [null, '', '   ']) {
        await expect(
          operation(connector, 'session.metadata.update', {
            sessionId: removable.id,
            customTitle
          })
        ).rejects.toThrow('SESSION_TITLE_REQUIRED');
      }
      const listed = (await operation(connector, 'session.list', {})) as {
        readonly sessions: readonly { readonly id: string; readonly customTitle: string | null }[];
      };
      expect(
        listed.sessions.filter((session) => session.customTitle === 'Claude renamed')
      ).toHaveLength(1);
      const send = vi.spyOn(internals, 'send');
      await operation(connector, 'workspace.watch', {
        workspaceId: workspace.id,
        watchId: 'session-remove-observer',
        workbenchConnectionId: 'history-delete-workbench',
        mode: 'initial',
        topics: { sessions: true }
      });
      await operation(connector, 'workspace.watch', {
        workspaceId: adjacentWorkspace.id,
        watchId: 'session-remove-adjacent-observer',
        workbenchConnectionId: 'history-adjacent-workbench',
        mode: 'initial',
        topics: { sessions: true }
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.workspace.snapshot',
            watchId: 'session-remove-observer',
            workspaceId: workspace.id,
            topic: 'sessions',
            payload: expect.objectContaining({
              sessions: expect.arrayContaining([expect.objectContaining({ id: 'claude-remove' })])
            })
          })
        );
        expect(send).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.workspace.snapshot',
            watchId: 'session-remove-adjacent-observer',
            workspaceId: adjacentWorkspace.id,
            topic: 'sessions',
            payload: expect.objectContaining({
              sessions: expect.arrayContaining([expect.objectContaining({ id: 'claude-adjacent' })])
            })
          })
        );
      });
      send.mockClear();
      const invalidateWorkspaceSessions = vi.spyOn(
        internals.workspaceSessionService,
        'invalidateCache'
      );
      const invalidatePrediction = vi.spyOn(internals.promptCompletion, 'invalidateSession');
      await expect(
        operation(connector, 'session.remove', { sessionId: renamed.session.id })
      ).resolves.toEqual({
        deleted: true
      });
      expect(invalidatePrediction).toHaveBeenCalledExactlyOnceWith(
        workspace.id,
        renamed.session.id
      );
      expect(invalidateWorkspaceSessions).toHaveBeenCalledExactlyOnceWith(workspace.id);
      expect(invalidateWorkspaceSessions).not.toHaveBeenCalledWith(adjacentWorkspace.id);
      const immediatelyRelisted = (await operation(connector, 'session.list', {
        workspaceId: workspace.id
      })) as { readonly sessions: readonly NodeAgentSession[] };
      expect(immediatelyRelisted.sessions.map((session) => session.id)).not.toContain(
        renamed.session.id
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'watch.event',
          expect.objectContaining({
            type: 'watch.workspace.snapshot',
            watchId: 'session-remove-observer',
            workspaceId: workspace.id,
            topic: 'sessions',
            payload: expect.objectContaining({
              sessions: expect.not.arrayContaining([
                expect.objectContaining({ id: renamed.session.id })
              ])
            })
          })
        )
      );
      expect(send).not.toHaveBeenCalledWith(
        'watch.event',
        expect.objectContaining({
          type: 'watch.workspace.snapshot',
          watchId: 'session-remove-adjacent-observer',
          workspaceId: adjacentWorkspace.id,
          topic: 'sessions'
        })
      );
      const adjacentRelisted = (await operation(connector, 'session.list', {
        workspaceId: adjacentWorkspace.id
      })) as { readonly sessions: readonly NodeAgentSession[] };
      expect(adjacentRelisted.sessions.map((session) => session.id)).toContain('claude-adjacent');
      expect(
        discoverWorkspaceSessions.mock.calls.filter(
          ([workspaceId]) => workspaceId === adjacentWorkspace.id
        )
      ).toHaveLength(1);
      await expect(
        operation(connector, 'session.get', { sessionId: renamed.session.id })
      ).rejects.toThrow('SESSION_NOT_FOUND');

      const active = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'claude-code',
        externalSessionId: 'claude-active',
        nativeControl: 'MAR_MANAGED',
        cwd: workspace.path
      });
      internals.runtime.createMessageRun({
        sessionId: active.id,
        clientMessageId: 'active-remove',
        content: 'still running'
      });
      await expect(
        operation(connector, 'session.remove', { sessionId: active.id })
      ).rejects.toThrow('SESSION_ACTIVE');
    } finally {
      await connector?.stop();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  it('restores Claude native tool results as realtime-consistent tool cards instead of user messages', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-claude-native-tools-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const database = new NodeDatabase(':memory:', 'node-claude-native-tools');
    const workspace = database.saveWorkspace({
      path: '/workspace/native-tools',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const transcriptDirectory = join(home, '.claude', 'projects', 'workspace-native-tools');
    try {
      await mkdir(transcriptDirectory, { recursive: true });
      await writeFile(
        join(transcriptDirectory, 'claude-tools.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-tools',
            cwd: workspace.path,
            message: { role: 'user', content: 'inspect the directory' }
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'claude-tools',
            cwd: workspace.path,
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'tool-pwd', name: 'Bash', input: { command: 'pwd' } }
              ]
            }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-tools',
            cwd: workspace.path,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tool-pwd',
                  content: '/workspace/native-tools\n'
                }
              ]
            }
          })
        ].join('\n')
      );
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
      const internals = connector as unknown as {
        nativeSessionProjectionService: NativeSessionProjectionService;
        conversationHistoryService: ConversationHistoryService;
      };
      const session = internals.nativeSessionProjectionService.project({
        workspace,
        runner: 'claude-code',
        externalSessionId: 'claude-tools',
        cwd: workspace.path,
        title: 'inspect the directory'
      });
      internals.nativeSessionProjectionService.remember([session]);

      const result = (await operation(connector, 'session.turns.list', {
        sessionId: session.id,
        limit: 10
      })) as { readonly turns: readonly unknown[] };
      expect(result.turns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userItemId: expect.any(String),
            items: [
              expect.objectContaining({
                kind: 'user_message',
                payload: expect.objectContaining({ text: 'inspect the directory' })
              }),
              expect.objectContaining({
                kind: 'command_execution',
                payload: expect.objectContaining({
                  command: 'pwd',
                  output: { blocks: [{ channel: 'COMBINED', text: '/workspace/native-tools\n' }] }
                })
              })
            ]
          })
        ])
      );
    } finally {
      database.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  it('restores Claude AskUserQuestion history as a completed read-only question item', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-claude-native-question-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const database = new NodeDatabase(':memory:', 'node-claude-native-question');
    const workspace = database.saveWorkspace({
      path: '/workspace/native-question',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const transcriptDirectory = join(home, '.claude', 'projects', 'native-question');
    try {
      await mkdir(transcriptDirectory, { recursive: true });
      await writeFile(
        join(transcriptDirectory, 'claude-question.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-question',
          cwd: workspace.path,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'ask-1',
                name: 'AskUserQuestion',
                input: {
                  questions: [
                    {
                      question: 'Choose an implementation approach?',
                      header: 'Implementation approach',
                      options: [
                        { label: 'Option A', description: 'Modify directly' },
                        { label: 'Option B', description: 'Add tests first' }
                      ],
                      multiSelect: false
                    }
                  ]
                }
              }
            ]
          }
        })
      );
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
      const internals = connector as unknown as {
        nativeSessionProjectionService: NativeSessionProjectionService;
        conversationHistoryService: ConversationHistoryService;
      };
      const session = internals.nativeSessionProjectionService.project({
        workspace,
        runner: 'claude-code',
        externalSessionId: 'claude-question',
        cwd: workspace.path
      });
      internals.nativeSessionProjectionService.remember([session]);

      const result = (await operation(connector, 'session.turns.list', {
        sessionId: session.id,
        limit: 10
      })) as { readonly turns: readonly unknown[] };
      expect(result.turns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userItemId: null,
            items: [
              expect.objectContaining({
                kind: 'user_input_request',
                status: 'COMPLETED',
                payload: {
                  requestId: 'native:ask-1',
                  questions: [
                    expect.objectContaining({
                      prompt: 'Choose an implementation approach?',
                      input: 'SINGLE_SELECT',
                      multiSelect: false,
                      options: [
                        expect.objectContaining({ value: 'Option A' }),
                        expect.objectContaining({ value: 'Option B' })
                      ]
                    })
                  ]
                }
              })
            ]
          })
        ])
      );
      connector.stop();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});
