import {
  waitForAbort,
  releaseTerminal,
  commandHost,
  envelope
} from './support/opencode-runner-fixture.js';
import { executionActivity } from './support/execution-activity.js';
import { describe, expect, it, vi } from 'vitest';
import { conversationItemSchema } from '../../../packages/protocol/src/index.js';
import type { NodeAgentSession } from '../../src/database.js';
import type { OpenCodeServerClient } from '../../src/runner/opencode/opencode-server.js';
import { projectMessages } from '../../src/runner/opencode/native-projection.js';
import { OpenCodeRunner } from '../../src/runner/opencode-runner.js';
import { homedir } from 'node:os';
import { openCodeConversationPage } from '../../src/runner/opencode/conversation-parser.js';
import { OpenCodeManagedRunController } from '../../src/runner/opencode/managed-run-controller.js';
import { normalizeOpenCodeTool } from '../../src/runner/opencode/tool-normalizer.js';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';
import type { NodeConversationItem, NodeConversationTurn } from '../../src/runtime-model.js';

describe('OpenCode Runner', () => {
  it('keeps reasoning process identity across SSE and official history without empty cards', async () => {
    const items: Record<string, unknown>[] = [];
    let listener: ((event: unknown) => void) | undefined;
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: vi.fn(
        async (
          _cwd: string,
          signal: AbortSignal,
          event: (value: unknown) => void,
          ready: () => void
        ) => {
          listener = event;
          ready();
          await waitForAbort(signal);
        }
      ),
      prompt: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const controller = new OpenCodeManagedRunController(runner, {
      ...commandHost(),
      intercepted: () => false,
      ...executionActivity(),
      parseAttachments: () => [],
      persistAttachments: async () => [],
      emit: () => undefined,
      emitItem: (_id, item) => items.push({ ...item }),
      adopt: () => undefined,
      promote: () => undefined,
      rememberNative: () => undefined,
      send: () => undefined,
      createApproval: () => undefined,
      publishApproval: () => undefined,
      expireApproval: () => undefined
    });
    try {
      controller.start(envelope());
      await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
      const info = {
        id: 'assistant',
        sessionID: 'native-1',
        role: 'assistant',
        parentID: 'user',
        time: { completed: 2 }
      };
      listener?.({ type: 'message.updated', properties: { info } });
      const parts = ['', '  ', 'Inspect the files.'].map((text, index) => ({
        id: `reasoning-${index}`,
        messageID: 'assistant',
        sessionID: 'native-1',
        type: 'reasoning',
        text,
        time: { start: 1, end: 2 }
      }));
      for (const part of parts) listener?.({ type: 'message.part.updated', properties: { part } });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: 'reasoning',
        payload: { representation: 'unspecified' }
      });
      const history = openCodeConversationPage(
        { id: 'session', runner: 'opencode' } as NodeAgentSession,
        [
          {
            info: { id: 'user', role: 'user', time: { created: 1 } },
            parts: [{ type: 'text', text: 'Inspect.' }]
          },
          { info, parts }
        ],
        {},
        () => undefined
      )!.turns[0]!;
      const official = projectConversationWorkProcesses(history);
      expect(official.items.filter((item) => item.kind === 'reasoning')).toHaveLength(1);
      const reasoning = official.items.find((item) => item.kind === 'reasoning')!;
      expect(reasoning.sourceItemId).toBe(items[0]?.sourceItemId);
      const live = projectConversationWorkProcesses({
        ...history,
        items: [
          history.items[0]!,
          {
            ...reasoning,
            id: `run:${items[0]!.itemId}`,
            runId: 'run',
            sourceItemId: items[0]!.sourceItemId
          } as NodeConversationItem
        ]
      });
      expect(live.items[1]?.processGroup).toEqual(reasoning.processGroup);
    } finally {
      listener?.({ type: 'session.idle', properties: { sessionID: 'native-1' } });
      await runner.stop();
    }
  });
  it('normalizes the shell tool to a command while keeping patch as a regular tool', () => {
    expect(
      normalizeOpenCodeTool('bash', {
        status: 'completed',
        input: { command: 'pwd' },
        output: '/workspace'
      })
    ).toMatchObject({
      kind: 'command_execution',
      payload: { command: 'pwd', output: { blocks: [{ channel: 'COMBINED', text: '/workspace' }] } }
    });
    expect(normalizeOpenCodeTool('patch', { status: 'completed' })).toMatchObject({
      kind: 'tool_call',
      payload: { toolName: 'patch' }
    });
    expect(normalizeOpenCodeTool('', { status: 'completed' })).toMatchObject({
      kind: 'tool_call',
      payload: { toolName: 'unknown', title: 'unknown' }
    });
  });
  it('preserves Agent messages with different stable Part IDs during consecutive updates', () => {
    const runtime = new NodeRuntimeState(
      () => 'node-opencode',
      (id) =>
        id === 'workspace-1'
          ? {
              id,
              path: '/workspace',
              kind: 'DIRECTORY',
              gitSummary: null,
              createdAt: 1,
              updatedAt: 1
            }
          : undefined
    );
    const session = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'opencode',
      cwd: '/workspace'
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'opencode-stable-parts',
      content: 'Continue'
    }).run;

    for (const [index, status] of ['IN_PROGRESS', 'COMPLETED'].entries())
      runtime.appendRunEvent({
        runId: run.id,
        sequence: index + 1,
        eventType: 'conversation.item',
        payload: {
          itemId: `opencode:part-${index + 1}`,
          kind: 'assistant_message',
          status,
          payload: { text: `Message ${index + 1}`, format: 'markdown', model: null }
        }
      });

    expect(
      runtime
        .listConversationTurns({ sessionId: session.id })
        .turns[0]?.items.filter((item) => item.kind === 'assistant_message')
        .map((item) => (item.payload as { text?: string }).text)
    ).toEqual(['Message 1', 'Message 2']);
  });
  it('session discovery excludes derived Sessions with a parentID', async () => {
    const runner = new OpenCodeRunner({
      sessions: vi.fn(async () => [
        {
          id: 'root-session',
          directory: '/workspace',
          title: 'Root session',
          time: { updated: 2 }
        },
        {
          id: 'child-session',
          parentID: 'root-session',
          directory: '/workspace',
          title: 'Derived session',
          time: { updated: 3 }
        }
      ])
    } as unknown as OpenCodeServerClient);
    const sessions = await runner.discoverSessions(
      {
        workspaces: [],
        createProjection: (input: { externalSessionId: string }) =>
          ({ id: input.externalSessionId }) as NodeAgentSession
      },
      { id: 'workspace-1', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
    );

    expect(sessions.map((session) => session.id)).toEqual(['root-session']);
  });
  it('allocates a separate OpenCode Server for each managed Run', async () => {
    const clients = [
      { configureEnvironment: vi.fn(), stop: vi.fn(async () => undefined) },
      { configureEnvironment: vi.fn(), stop: vi.fn(async () => undefined) }
    ] as unknown as OpenCodeServerClient[];
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () => clients.shift()!
    );

    const first = runner.managedClient({}, 'run-1');
    const second = runner.managedClient({}, 'run-2');

    expect(first).not.toBe(second);
    runner.releaseManagedClient(first);
    runner.releaseManagedClient(second);
    await runner.stop();
  });
  it('discovers Node-wide providers through an isolated client using the current secret environment', async () => {
    const configureEnvironment = vi.fn();
    const stop = vi.fn(async () => undefined);
    const environmentClient = {
      configureEnvironment,
      providers: vi.fn(async () => ({
        connected: ['company'],
        all: [
          {
            id: 'company',
            name: 'Company',
            source: 'config',
            models: { coding: { id: 'coding', name: 'Coding', limit: { context: 200_000 } } }
          }
        ]
      })),
      stop
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () => environmentClient
    );

    const profile = await runner.refreshProfile(
      {
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.1.5',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        openCode: { available: true }
      },
      undefined,
      { ANTHROPIC_API_KEY: 'secret' }
    );

    expect(configureEnvironment).toHaveBeenCalledWith({ ANTHROPIC_API_KEY: 'secret' });
    expect(environmentClient.providers).toHaveBeenCalledWith(homedir());
    expect(profile.models).toEqual([
      expect.objectContaining({ id: 'company/coding', supportedEfforts: [] })
    ]);
    expect(stop).toHaveBeenCalledOnce();
    await runner.stop();
  });
  it('uses the Node-wide profile context limit across secret environments', async () => {
    const messages = vi.fn(async () => [
      {
        info: {
          role: 'assistant',
          providerID: 'company',
          modelID: 'coding',
          tokens: { input: 1_000 }
        }
      }
    ]);
    const runner = new OpenCodeRunner(
      { messages, stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () => {
        return {
          configureEnvironment: vi.fn(),
          providers: vi.fn(async () => ({
            connected: ['company'],
            all: [
              {
                id: 'company',
                source: 'config',
                models: { coding: { id: 'coding', limit: { context: 10_000 } } }
              }
            ]
          })),
          stop: vi.fn(async () => undefined)
        } as unknown as OpenCodeServerClient;
      }
    );
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.1.5',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false },
      openCode: { available: true }
    } as const;
    const session = {
      externalSessionId: 'native',
      cwd: '/workspace',
      modelId: 'company/coding'
    } as NodeAgentSession;

    await runner.refreshProfile(capabilities, undefined, { API_KEY: 'first' });
    await expect(runner.readContextUsage(session)).resolves.toMatchObject({
      maxTokens: 10_000
    });
    await runner.refreshProfile(capabilities, undefined, { API_KEY: 'second' });
    await expect(runner.readContextUsage(session)).resolves.toMatchObject({
      maxTokens: 10_000
    });
    await runner.stop();
  });
  it('keeps one provider Profile across Workspaces and secret environments and coalesces concurrent refreshes', async () => {
    let finishProviders!: (value: unknown) => void;
    const providers = vi.fn(() => new Promise<unknown>((resolve) => (finishProviders = resolve)));
    const environmentClient = {
      configureEnvironment: vi.fn(),
      providers,
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () => environmentClient
    );
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.1.5',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false },
      openCode: { available: true }
    } as const;
    const workspace = {
      id: 'workspace-cache',
      path: '/workspace/cache',
      kind: 'DIRECTORY',
      gitSummary: null
    } as const;
    const otherWorkspace = { ...workspace, id: 'workspace-other', path: '/workspace/other' };
    const first = runner.refreshProfile(capabilities, workspace, { API_KEY: 'first' });
    const concurrent = runner.refreshProfile(capabilities, otherWorkspace, { API_KEY: 'first' });
    await vi.waitFor(() => expect(providers).toHaveBeenCalledOnce());
    finishProviders({
      connected: ['company'],
      all: [
        {
          id: 'company',
          name: 'Company',
          source: 'config',
          models: { coding: { id: 'coding', name: 'Coding' } }
        }
      ]
    });
    await expect(Promise.all([first, concurrent])).resolves.toHaveLength(2);
    await expect(
      runner.refreshProfile(capabilities, otherWorkspace, { API_KEY: 'first' })
    ).resolves.toMatchObject({ models: [expect.objectContaining({ id: 'company/coding' })] });
    expect(providers).toHaveBeenCalledOnce();
    const firstConfiguration = {
      runner: 'opencode',
      modelId: 'company/coding',
      effort: '',
      access: 'default'
    } as const;
    expect(runner.supportsConfiguration(firstConfiguration, workspace, { API_KEY: 'first' })).toBe(
      true
    );
    expect(
      runner.supportsConfiguration(firstConfiguration, otherWorkspace, { API_KEY: 'first' })
    ).toBe(true);
    expect(runner.supportsConfiguration(firstConfiguration, workspace, { API_KEY: 'second' })).toBe(
      true
    );

    await runner.refreshProfile(capabilities, workspace, { API_KEY: 'second' });
    expect(providers).toHaveBeenCalledOnce();
    expect(runner.defaultConfiguration(workspace, { API_KEY: 'first' }).modelId).toBe(
      'company/coding'
    );
    expect(runner.defaultConfiguration(workspace, { API_KEY: 'second' }).modelId).toBe(
      'company/coding'
    );
    await runner.stop();
  });
  it('keeps a stale Profile and backs off after an OpenCode provider refresh fails', async () => {
    vi.useFakeTimers();
    const providers = vi
      .fn()
      .mockResolvedValueOnce({
        connected: ['company'],
        all: [
          {
            id: 'company',
            name: 'Company',
            source: 'config',
            models: {
              coding: { id: 'coding', name: 'Coding', limit: { context: 200_000 } }
            }
          }
        ]
      })
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce({
        connected: ['company'],
        all: [
          {
            id: 'company',
            name: 'Company',
            source: 'config',
            models: { next: { id: 'next', name: 'Next' } }
          }
        ]
      });
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () =>
        ({
          configureEnvironment: vi.fn(),
          providers,
          stop: vi.fn(async () => undefined)
        }) as unknown as OpenCodeServerClient
    );
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.1.5',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false },
      openCode: { available: true }
    } as const;

    const environment = { API_KEY: 'first' };
    await runner.refreshProfile(capabilities, undefined, environment);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(providers).toHaveBeenCalledTimes(2);
    expect(runner.cachedProfile(capabilities, environment).models).toEqual([
      expect.objectContaining({ id: 'company/coding' })
    ]);
    expect(runner.defaultConfiguration(undefined, environment).modelId).toBe('company/coding');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(providers).toHaveBeenCalledTimes(3);
    expect(runner.cachedProfile(capabilities, environment).models).toEqual([
      expect.objectContaining({ id: 'company/next' })
    ]);
    expect(runner.defaultConfiguration(undefined, environment).modelId).toBe('company/next');

    await runner.stop();
    vi.useRealTimers();
  });
  it('backs off after a cold OpenCode provider refresh fails', async () => {
    const providers = vi.fn(async () => Promise.reject(new Error('temporary')));
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () =>
        ({
          configureEnvironment: vi.fn(),
          providers,
          stop: vi.fn(async () => undefined)
        }) as unknown as OpenCodeServerClient
    );
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.1.5',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false },
      openCode: { available: true }
    } as const;
    const environment = { API_KEY: 'first' };

    await runner.refreshProfile(capabilities, undefined, environment);
    await runner.refreshProfile(capabilities, undefined, environment, true);

    expect(providers).toHaveBeenCalledOnce();
    await runner.stop();
  });
  it('bounds a stalled OpenCode Profile refresh', async () => {
    vi.useFakeTimers();
    const providers = vi.fn(() => new Promise<never>(() => undefined));
    const stop = vi.fn(async () => undefined);
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () =>
        ({
          configureEnvironment: vi.fn(),
          providers,
          stop
        }) as unknown as OpenCodeServerClient
    );
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.1.5',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false },
      openCode: { available: true }
    } as const;

    const refreshing = runner.refreshProfile(capabilities, undefined, { API_KEY: 'first' });
    await vi.advanceTimersByTimeAsync(90_000);

    await expect(refreshing).resolves.toMatchObject({ models: [] });
    expect(providers).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    vi.useRealTimers();
    await runner.stop();
  });
  it.each(['resolve', 'reject'] as const)(
    'does not restore OpenCode Profile state after stop when providers %s late',
    async (settlement) => {
      let resolveProviders!: (value: unknown) => void;
      let rejectProviders!: (reason: Error) => void;
      const providers = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            resolveProviders = resolve;
            rejectProviders = reject;
          })
      );
      const runner = new OpenCodeRunner(
        { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
        () =>
          ({
            configureEnvironment: vi.fn(),
            providers,
            stop: vi.fn(async () => undefined)
          }) as unknown as OpenCodeServerClient
      );
      const capabilities = {
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.1.5',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        openCode: { available: true }
      } as const;
      const refreshing = runner.refreshProfile(capabilities, undefined, { API_KEY: 'first' });
      await vi.waitFor(() => expect(providers).toHaveBeenCalledOnce());
      await runner.stop();
      if (settlement === 'resolve') resolveProviders({ connected: [], all: [] });
      else rejectProviders(new Error('stopped'));
      await refreshing;

      const internals = runner as unknown as {
        profileCache: unknown;
        profileRetryAt: number;
      };
      expect(internals.profileCache).toBeUndefined();
      expect(internals.profileRetryAt).toBe(0);
    }
  );
  it('projects official messages into a paginated conversation while preserving managed Turn identity', () => {
    const session = { id: 'session-1', externalSessionId: 'session-1' } as NodeAgentSession;
    const managed = {
      id: 'managed-turn',
      sessionId: session.id,
      runId: 'run-1',
      userItemId: 'local-user',
      status: 'RUNNING',
      model: 'company/coding',
      effort: null,
      access: 'default',
      startedAt: 10,
      completedAt: null,
      items: [
        {
          id: 'local-user',
          sessionId: session.id,
          turnId: 'managed-turn',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: 'hello', attachments: [{ id: 'image-1' }] },
          startedAt: 10,
          completedAt: 10
        }
      ]
    } as const;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-1', sessionID: session.id, role: 'user', time: { created: 10 } },
          parts: [{ id: 'part-user', type: 'text', text: 'hello' }]
        },
        {
          info: {
            id: 'assistant-1',
            sessionID: session.id,
            role: 'assistant',
            parentID: 'user-1',
            modelID: 'coding',
            time: { created: 11, completed: 20 }
          },
          parts: [{ id: 'part-text', type: 'text', text: 'world' }]
        }
      ],
      { limit: 30 },
      (id) => (id === 'user-1' ? managed : undefined)
    );

    expect(page?.nextCursor).toBeNull();
    expect(page?.turns).toEqual([
      expect.objectContaining({
        id: 'managed-turn',
        runId: 'run-1',
        status: 'SUCCEEDED',
        rewind: { before: 'before:user-1', after: 'tip:assistant-1' },
        items: [
          expect.objectContaining({ id: 'local-user', turnId: 'managed-turn' }),
          expect.objectContaining({
            kind: 'assistant_message',
            turnId: 'managed-turn',
            runId: 'run-1',
            payload: expect.objectContaining({ text: 'world' })
          })
        ]
      })
    ]);
  });
  it('keeps the whole selected OpenCode Turn using the next native message as an exclusive cut', () => {
    const session = { id: 'source', externalSessionId: 'source' } as NodeAgentSession;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-1', role: 'user' },
          parts: [{ id: 'part-1', type: 'text', text: 'one' }]
        },
        { info: { id: 'assistant-1', role: 'assistant', parentID: 'user-1' }, parts: [] },
        {
          info: { id: 'user-2', role: 'user' },
          parts: [{ id: 'part-2', type: 'text', text: 'two' }]
        },
        { info: { id: 'assistant-2', role: 'assistant', parentID: 'user-2' }, parts: [] }
      ],
      {},
      () => undefined
    );
    expect(page?.turns.map((turn) => turn.rewind)).toEqual([
      { before: 'before:user-1', after: 'before:user-2' },
      { before: 'before:user-2', after: 'tip:assistant-2' }
    ]);
  });
  it('keeps OpenCode history continuation anchored when newer messages change the window offsets', () => {
    const session = { id: 'source', externalSessionId: 'source' } as NodeAgentSession;
    const user = (id: string) => ({
      info: { id, role: 'user' },
      parts: [{ id: `${id}-text`, type: 'text', text: id }]
    });
    const records = [user('first'), user('second'), user('third'), user('fourth')];
    const read = (messages: readonly unknown[], cursor?: string, olderHistoryTruncated = false) =>
      openCodeConversationPage(
        session,
        messages,
        { limit: 1, olderHistoryTruncated, ...(cursor === undefined ? {} : { cursor }) },
        () => undefined
      );
    const latest = read(records);
    const cursor = latest.nextCursor!;
    const continued = read([...records.slice(1), user('newer')], cursor, true);
    expect(continued.turns.map(({ rewind }) => rewind?.before)).toEqual(['before:third']);
    expect(read([records[3]!, user('newer')], cursor, true)).toEqual({
      turns: [],
      nextCursor: null,
      olderHistoryTruncated: true
    });
    expect(() => read([user('newer')], cursor, true)).toThrow('NATIVE_TRANSCRIPT_INCOMPLETE');
    expect(() => read([user('newer')], cursor)).toThrow('EVENT_CURSOR_INVALID');
  });
  it('preserves the final prompt for a non-image attachment from OpenCode history after Node restart', () => {
    const runnerInput =
      'Read the attachment\n\nAttachments available in the Workspace:\n- .mar/temp-files/run/notes.pdf';
    const session = {
      id: 'session-attachment-history',
      externalSessionId: 'session-attachment-history'
    } as NodeAgentSession;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-attachment', role: 'user', time: { created: 10 } },
          parts: [{ id: 'user-attachment-text', type: 'text', text: runnerInput }]
        },
        {
          info: {
            id: 'assistant-attachment',
            role: 'assistant',
            parentID: 'user-attachment',
            time: { created: 11, completed: 20 }
          },
          parts: [{ id: 'assistant-attachment-text', type: 'text', text: 'Read' }]
        }
      ],
      { limit: 30 },
      () => undefined
    );

    const user = page?.turns[0]?.items.find((item) => item.kind === 'user_message');
    expect(user?.payload).toMatchObject({ text: runnerInput });
  });
  it('projects OpenCode Plan Agent history text into a plan card', () => {
    const session = { id: 'session-plan', externalSessionId: 'session-plan' } as NodeAgentSession;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-plan', role: 'user', time: { created: 10 } },
          parts: [{ id: 'user-plan-text', type: 'text', text: 'Create a plan' }]
        },
        {
          info: {
            id: 'assistant-plan',
            role: 'assistant',
            parentID: 'user-plan',
            mode: 'plan',
            time: { created: 11, completed: 20 }
          },
          parts: [{ id: 'plan-text', type: 'text', text: 'First step' }]
        }
      ],
      { limit: 30 },
      () => undefined
    );

    expect(page?.turns[0]?.items).toContainEqual(
      expect.objectContaining({ kind: 'plan', payload: { explanation: 'First step', steps: [] } })
    );
  });
  it('restores failed V2 compaction and keeps the real idle message as the rewind tip', () => {
    const rows = projectMessages('native', [
      {
        type: 'compaction',
        id: 'compact',
        time: { created: 1 },
        reason: 'manual',
        status: 'failed',
        error: { type: 'error', message: 'failed' }
      },
      { type: 'idle', id: 'end', time: { created: 2 }, outcome: 'succeeded' }
    ]);
    const page = openCodeConversationPage(
      { id: 'local', externalSessionId: 'native' } as NodeAgentSession,
      rows,
      { limit: 30 },
      () => undefined
    );
    expect(page?.turns[0]).toMatchObject({
      status: 'FAILED',
      rewind: { after: 'tip:end' },
      items: [{ kind: 'context_compaction', status: 'FAILED' }]
    });
  });
  it('restores a completed context-compaction card from a user-side compaction Part', () => {
    const session = {
      id: 'session-compaction',
      externalSessionId: 'session-compaction'
    } as NodeAgentSession;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-compaction', role: 'user', time: { created: 10 } },
          parts: [
            {
              id: 'compaction-part',
              messageID: 'user-compaction',
              type: 'compaction',
              auto: true
            }
          ]
        },
        {
          info: {
            id: 'assistant-summary',
            role: 'assistant',
            parentID: 'user-compaction',
            time: { created: 11, completed: 20 }
          },
          parts: [{ id: 'summary-text', type: 'text', text: 'internal compact summary' }]
        }
      ],
      { limit: 30 },
      () => undefined
    );

    const compaction = page?.turns[0]?.items.find((item) => item.kind === 'context_compaction');
    expect(compaction).toMatchObject({
      id: expect.stringContaining('compaction-part'),
      status: 'COMPLETED',
      payload: { phase: 'COMPLETED', summary: null, trigger: 'AUTOMATIC' }
    });
    expect(page?.turns[0]?.items).not.toContainEqual(
      expect.objectContaining({
        kind: 'assistant_message',
        payload: expect.objectContaining({ text: 'internal compact summary' })
      })
    );
  });
  it.each(['synthetic', 'replay', 'new-input'] as const)(
    'restores paginated work after automatic compaction (%s)',
    (continuation) => {
      const session = {
        id: 'session-compact',
        externalSessionId: 'session-compact'
      } as NodeAgentSession;
      const user = (id: string, parts: unknown[]) => ({
        info: { id, role: 'user', time: { created: 1 } },
        parts
      });
      const assistant = (id: string, parentID: string, parts: unknown[]) => ({
        info: { id, role: 'assistant', parentID, time: { created: 2, completed: 3 } },
        parts
      });
      const thought = (id: string) => ({ id, type: 'reasoning', text: id });
      const records = [
        user('request', [{ type: 'text', text: 'Work on this' }]),
        assistant('first-step', 'request', [thought('before')]),
        user('auto-request', [
          {
            id: 'auto-part',
            type: 'compaction',
            auto: true,
            overflow: continuation !== 'synthetic'
          }
        ]),
        assistant('summary', 'auto-request', [
          { id: 'internal', type: 'text', text: 'Private summary' }
        ]),
        user('continuation', [
          continuation !== 'synthetic'
            ? { type: 'text', text: 'Work on this' }
            : {
                type: 'text',
                text: 'Continue',
                synthetic: true,
                metadata: { compaction_continue: true }
              }
        ]),
        assistant('tail', 'continuation', [thought('after')]),
        user('manual-request', [{ id: 'manual-part', type: 'compaction', auto: false }]),
        assistant('manual-summary', 'manual-request', [])
      ];
      const managed: NodeConversationTurn = {
        id: 'work',
        sessionId: session.id,
        runId: 'run',
        items: [],
        userItemId: null,
        status: 'SUCCEEDED',
        startedAt: 1,
        completedAt: 3,
        model: null,
        effort: null,
        access: null
      };
      const read = (cursor?: string) =>
        openCodeConversationPage(
          session,
          records,
          { limit: 1, ...(cursor === undefined ? {} : { cursor }) },
          (id) =>
            continuation === 'synthetic' || id === 'manual-request'
              ? undefined
              : continuation === 'new-input' && id === 'continuation'
                ? { ...managed, id: 'next-work', runId: 'next-run' }
                : managed
        )!;
      const manualPage = read();
      const manual = projectConversationWorkProcesses(manualPage.turns[0]!);
      expect(manual.items).toMatchObject([
        { kind: 'context_compaction', status: 'COMPLETED', payload: { trigger: 'MANUAL' } }
      ]);
      expect(manual.items[0]?.processGroup).toBeUndefined();
      expect(manualPage.nextCursor).not.toBeNull();
      let workPage = read(manualPage.nextCursor!);
      if (continuation === 'new-input') {
        expect(workPage.turns[0]).toMatchObject({
          id: 'next-work',
          rewind: { before: 'before:continuation', after: 'before:manual-request' },
          items: [{ kind: 'user_message' }, { kind: 'reasoning' }]
        });
        expect(workPage.nextCursor).not.toBeNull();
        workPage = read(workPage.nextCursor!);
      }
      const work = projectConversationWorkProcesses(workPage.turns[0]!);
      expect(work.rewind).toEqual({
        before: 'before:request',
        after: continuation === 'new-input' ? 'before:continuation' : 'before:manual-request'
      });
      expect(work.items.map(({ kind }) => kind)).toEqual([
        'user_message',
        'reasoning',
        'context_compaction',
        ...(continuation === 'new-input' ? [] : ['reasoning'])
      ]);
      const group = work.items[1]?.processGroup?.id;
      expect(group).toBeDefined();
      expect(work.items[2]?.processGroup).toBeUndefined();
      if (continuation !== 'new-input') {
        expect(work.items[3]?.processGroup).toMatchObject({
          isStart: true,
          id: expect.any(String)
        });
        expect(work.items[3]?.processGroup?.id).not.toBe(group);
      }
      expect(workPage.nextCursor).toBeNull();
    }
  );
  it('preserves the remaining live messages from a managed Turn when official history backfills only some Agent Parts', () => {
    const session = {
      id: 'session-partial-history',
      externalSessionId: 'session-partial-history'
    } as NodeAgentSession;
    const managed = {
      id: 'managed-partial-turn',
      sessionId: session.id,
      runId: 'run-partial-history',
      userItemId: 'local-user',
      status: 'SUCCEEDED',
      model: null,
      effort: null,
      access: null,
      startedAt: 10,
      completedAt: 30,
      items: [
        {
          id: 'local-user',
          sessionId: session.id,
          turnId: 'managed-partial-turn',
          runId: 'run-partial-history',
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: 'hello', clientMessageId: 'partial-history' },
          startedAt: 10,
          completedAt: 10
        },
        ...['First live message', 'Second live message', 'Third live message'].map(
          (text, index) => ({
            id: `run-partial-history:opencode:part-${index + 1}`,
            sessionId: session.id,
            turnId: 'managed-partial-turn',
            runId: 'run-partial-history',
            parentItemId: null,
            sourceSequence: index + 2,
            revision: 1,
            kind: 'assistant_message' as const,
            status: 'COMPLETED' as const,
            payload: { text, format: 'markdown', model: null },
            startedAt: 11 + index,
            completedAt: 11 + index
          })
        )
      ]
    } as const;

    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-1', role: 'user', time: { created: 10 } },
          parts: [{ id: 'user-part', type: 'text', text: 'hello' }]
        },
        {
          info: {
            id: 'assistant-1',
            role: 'assistant',
            parentID: 'user-1',
            time: { created: 11, completed: 12 }
          },
          parts: [{ id: 'part-1', type: 'text', text: 'First' }]
        }
      ],
      { limit: 30 },
      (id) => (id === 'user-1' ? (managed as never) : undefined)
    );

    expect(
      page?.turns[0]?.items
        .filter((item) => item.kind === 'assistant_message')
        .map((item) => (item.payload as { text?: string }).text)
    ).toEqual(['First live message', 'Second live message', 'Third live message']);
  });
  it('accepts a shorter official Agent Part when its native item ID matches the live Part', () => {
    const session = {
      id: 'session-final-part',
      externalSessionId: 'session-final-part'
    } as NodeAgentSession;
    const managed = {
      id: 'managed-final-part',
      sessionId: session.id,
      runId: 'run-final-part',
      status: 'SUCCEEDED',
      items: [
        {
          id: 'run-final-part:opencode:part-final',
          kind: 'assistant_message',
          payload: { text: 'Long streamed part' }
        }
      ]
    };
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-final', role: 'user', time: { created: 10 } },
          parts: [{ id: 'user-part', type: 'text', text: 'Request' }]
        },
        {
          info: {
            id: 'assistant-final',
            role: 'assistant',
            parentID: 'user-final',
            time: { completed: 11 }
          },
          parts: [{ id: 'part-final', type: 'text', text: 'Final' }]
        }
      ],
      {},
      () => managed as never
    );
    expect(
      page?.turns[0]?.items.find((item) => item.kind === 'assistant_message')?.payload
    ).toMatchObject({ text: 'Final' });
  });
  it('converts question history, preserves the patch tool, and hides step boundary events', () => {
    const session = { id: 'session-items', externalSessionId: 'session-items' } as NodeAgentSession;
    const page = openCodeConversationPage(
      session,
      [
        {
          info: { id: 'user-items', role: 'user', time: { created: 10 } },
          parts: [{ id: 'user-items-text', type: 'text', text: 'Continue' }]
        },
        {
          info: {
            id: 'assistant-items',
            role: 'assistant',
            parentID: 'user-items',
            time: { created: 11, completed: 20 }
          },
          parts: [
            { id: 'step-start', type: 'step-start' },
            {
              id: 'question-part',
              type: 'tool',
              tool: 'question',
              callID: 'question-call',
              state: {
                status: 'completed',
                input: {
                  questions: [
                    {
                      question: 'Choose a sort order?',
                      options: [{ label: 'Directories first', description: 'VSCode style' }]
                    },
                    {
                      question: 'Second question?',
                      options: [
                        {
                          label: 'Continue',
                          description: 'Must not be dropped because of the count'
                        }
                      ]
                    },
                    {
                      question: 'Third question?',
                      options: [
                        {
                          label: 'Continue',
                          description: 'Must not be dropped because of the count'
                        }
                      ]
                    },
                    {
                      question: 'Fourth question?',
                      options: [
                        {
                          label: 'Continue',
                          description: 'Must not be dropped because of the count'
                        }
                      ]
                    },
                    {
                      question: 'Fifth question?',
                      options: [
                        {
                          label: 'Continue',
                          description: 'Must not be dropped because of the count'
                        }
                      ]
                    }
                  ]
                }
              }
            },
            {
              id: 'patch-part',
              type: 'patch',
              files: ['/workspace/src/a.ts', '/workspace/test/a.test.ts']
            },
            { id: 'future-part', type: 'future-part' },
            { id: 'step-finish', type: 'step-finish' }
          ]
        }
      ],
      {},
      () => undefined
    );

    expect(page?.turns[0]?.items.map((item) => item.kind)).toEqual([
      'user_message',
      'user_input_request',
      'tool_call',
      'unknown'
    ]);
    expect(page?.turns[0]?.items[1]).toMatchObject({
      status: 'COMPLETED',
      payload: {
        requestId: 'native:question-call',
        questions: [
          expect.objectContaining({ prompt: 'Choose a sort order?', allowOther: true }),
          expect.objectContaining({ prompt: 'Second question?', allowOther: true }),
          expect.objectContaining({ prompt: 'Third question?', allowOther: true }),
          expect.objectContaining({ prompt: 'Fourth question?', allowOther: true }),
          expect.objectContaining({ prompt: 'Fifth question?', allowOther: true })
        ]
      }
    });
    expect(page?.turns[0]?.items[2]).toMatchObject({
      kind: 'tool_call',
      payload: {
        namespace: 'opencode',
        toolName: 'patch',
        title: 'patch',
        inputSummary: null,
        outputSummary: 'OpenCode applied the patch'
      }
    });
    expect(page?.turns[0]?.items[3]).toMatchObject({
      status: 'COMPLETED',
      payload: { sourceEventType: 'opencode:future-part', label: 'OpenCode future-part' }
    });
  });
  it.each([false, true])(
    'updates one Compact and hides its summary (Part delivered late: %s)',
    async (latePart) => {
      const items: Record<string, unknown>[] = [];
      let listener: ((value: unknown) => void) | undefined;
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-compaction' })),
        subscribe: vi.fn(
          async (
            _cwd: string,
            signal: AbortSignal,
            event: (value: unknown) => void,
            ready: () => void
          ) => {
            listener = event;
            ready();
            await waitForAbort(signal);
          }
        ),
        prompt: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, {
        ...commandHost(),
        intercepted: () => false,
        ...executionActivity(active),
        parseAttachments: () => [],
        persistAttachments: async () => [],
        emit: (runId, _type, _payload, status) => releaseTerminal(active, runId, status),
        emitItem: (_runId, item) => items.push(item as unknown as Record<string, unknown>),
        adopt: () => undefined,
        promote: () => undefined,
        rememberNative: () => undefined,
        send: () => undefined,
        createApproval: () => undefined,
        publishApproval: () => undefined,
        expireApproval: () => undefined
      });

      controller.start(envelope());
      await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
      listener?.({
        type: 'message.updated',
        properties: {
          info: {
            id: 'user-compaction',
            sessionID: 'native-compaction',
            role: 'user'
          }
        }
      });
      const compactionPart = {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'compaction-part',
            messageID: 'user-compaction',
            sessionID: 'native-compaction',
            type: 'compaction',
            auto: true
          }
        }
      };
      if (!latePart) listener?.(compactionPart);
      listener?.({
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-summary',
            sessionID: 'native-compaction',
            role: 'assistant',
            parentID: 'user-compaction',
            ...(latePart ? { summary: true, mode: 'compaction' } : {})
          }
        }
      });
      listener?.({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'summary-text',
            messageID: 'assistant-summary',
            sessionID: 'native-compaction',
            type: 'text',
            text: 'internal compact summary',
            time: { start: 10, end: 20 }
          }
        }
      });
      listener?.({
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-summary',
            sessionID: 'native-compaction',
            role: 'assistant',
            parentID: 'user-compaction',
            time: { completed: 20 }
          }
        }
      });
      if (latePart) listener?.(compactionPart);

      expect(items).toEqual([
        expect.objectContaining({
          itemId: 'opencode:compaction-part',
          kind: 'context_compaction',
          status: 'IN_PROGRESS',
          payload: { phase: 'STARTED', summary: null, trigger: 'AUTOMATIC' },
          merge: true
        }),
        expect.objectContaining({
          itemId: 'opencode:compaction-part',
          kind: 'context_compaction',
          status: 'COMPLETED',
          payload: { phase: 'COMPLETED', summary: null },
          merge: true
        })
      ]);
      for (const item of items)
        expect(
          conversationItemSchema.safeParse({
            id: item.itemId,
            sessionId: 'session',
            turnId: 'turn',
            runId: 'run-1',
            parentItemId: null,
            sourceSequence: 1,
            revision: 0,
            status: item.status,
            startedAt: 1,
            completedAt: item.status === 'IN_PROGRESS' ? null : 2,
            kind: item.kind,
            payload: item.payload
          }).success
        ).toBe(true);

      listener?.({ type: 'session.idle', properties: { sessionID: 'native-compaction' } });
      await vi.waitFor(() => expect(active).not.toContain('run-1'));
      await runner.stop();
    }
  );
});
