import { codeModeEvents, operation } from './support/mar-agent-runner-fixture.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentEvent } from '../../../mar-agent/src/index.js';
import { openAgentSessionCatalog } from '../../../mar-agent/src/index.js';
import { JsonlSessionStore } from '../../../mar-agent/src/session/store/index.js';
import { JsonlSessionStore as RuntimeJsonlSessionStore } from '../../../mar-agent/dist/session/store/index.js';
import { describe, expect, it, vi } from 'vitest';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { unavailableCapabilities } from '../../src/capabilities.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import { NativeSessionProjectionService } from '../../src/session/native-session-projection-service.js';
import { RunnerService } from '../../src/service/runner-service.js';
import { SessionLifecycleService } from '../../src/session/session-lifecycle-service.js';

describe('MAR Agent Node Runner', () => {
  it('filters child model candidates by both usage flags and rechecks current configuration', () => {
    const runner = new MarAgentRunner();
    const base = {
      name: 'Model',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      modelId: 'model',
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      titleGeneration: false,
      codeMode: false,
      hostedWebSearch: false,
      enabled: true,
      sortOrder: 0
    };
    const both = { ...base, id: 'both', conversationModel: true, subagentModel: true };
    const models = [
      { ...base, id: 'neither', conversationModel: false, subagentModel: false },
      { ...base, id: 'conversation', conversationModel: true, subagentModel: false },
      { ...base, id: 'subagent', conversationModel: false, subagentModel: true },
      { ...base, id: 'missing-subagent', conversationModel: true },
      { ...base, id: 'disabled', conversationModel: true, subagentModel: true, enabled: false },
      both
    ];
    runner.configureModels(models);
    const context = runner.prepareExecutionContext({ marAgentModels: models });
    expect(runner.childModels().map((model) => model.id)).toEqual(['both']);
    expect(() => runner.assertChildModel('both', context)).not.toThrow();
    for (const id of ['neither', 'conversation', 'subagent', 'missing-subagent', 'disabled'])
      expect(() => runner.assertChildModel(id, context)).toThrow(
        'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE'
      );
    const revoked = runner.prepareExecutionContext({
      marAgentModels: [{ ...both, subagentModel: false }]
    });
    expect(() => runner.assertChildModel('both', revoked)).toThrow(
      'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE'
    );
  });
  it('keeps models with unknown catalog hints but rejects sensitive or invalid model entries', () => {
    const runner = new MarAgentRunner();
    const model = {
      id: 'coding',
      name: 'Coding',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://gateway.example.test',
      modelId: 'coding',
      contextWindowTokens: 200000,
      maxOutputTokens: 16384,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      hostedWebSearch: false,
      enabled: true,
      sortOrder: 0
    };
    runner.configureModels([
      { ...model, futureDisplayHint: 'preview' },
      { ...model, id: 'invalid', serviceTier: 'invalid' },
      { ...model, id: 'sensitive', credential: { type: 'INLINE_API_KEY', value: 'secret' } }
    ]);

    expect(runner.profile(unavailableCapabilities())?.models.map((entry) => entry.id)).toEqual([
      'coding'
    ]);
  });
  it('normalizes unsupported legacy metadata and rejects unsupported access for new sessions', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-access-workspace-')));
    const runner = new MarAgentRunner();
    runner.configureModels([
      {
        id: 'coding',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'coding',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 0
      }
    ]);
    const updateAgentSessionConfiguration = vi.fn((input) => input);
    const session = {
      id: 'session',
      workspaceId: 'workspace',
      runner: 'mar-agent',
      modelId: 'coding',
      effort: 'high',
      access: 'on-request'
    } as NodeAgentSession;
    const projection = new NativeSessionProjectionService({
      database: () =>
        ({
          getWorkspace: () => ({ id: 'workspace', path: workspacePath }),
          getRunnerDefaults: () => []
        }) as never,
      nodeId: () => 'node',
      runtime: { updateAgentSessionConfiguration } as never,
      runners: { require: () => runner } as never,
      capabilities: () => unavailableCapabilities(),
      commands: {} as never,
      releaseResumeState: vi.fn(),
      present: (value) => value as never
    });

    expect(projection.resumedConfiguration(session).access).toBe('full-access');
    projection.ensureResumedConfiguration(session);
    expect(updateAgentSessionConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session', access: 'full-access' })
    );

    const lifecycle = new SessionLifecycleService({
      database: () =>
        ({
          getWorkspace: () => ({ id: 'workspace', path: workspacePath }),
          getRunnerDefaults: () => [],
          saveRunnerDefaults: vi.fn()
        }) as never,
      runtime: { createAgentSession: vi.fn() } as never,
      runners: { product: () => runner } as never,
      projection,
      identity: { markBootstrap: vi.fn() } as never,
      present: (value) => value,
      emitSession: vi.fn(),
      invalidateWorkspaceSessions: vi.fn(),
      execute: vi.fn(),
      interceptedSessionId: () => undefined
    });

    for (const access of ['on-request']) {
      await expect(
        lifecycle.operations()['session.create']?.({
          workspaceId: 'workspace',
          runner: 'mar-agent',
          cwd: workspacePath,
          modelId: 'coding',
          effort: 'high',
          access
        })
      ).rejects.toThrow('SESSION_INVALID');
    }
    await rm(workspacePath, { recursive: true, force: true });
  });
  it.each(['auto', 'full-access'])(
    'preserves and round-trips MAR Agent %s defaults',
    async (access) => {
      const database = new NodeDatabase(':memory:', 'node-mar-agent-defaults');
      try {
        const configuration = {
          runner: 'mar-agent' as const,
          modelId: 'coding',
          effort: 'medium',
          access
        };
        const other = {
          runner: 'codex' as const,
          modelId: 'codex',
          effort: '',
          access: 'read-only'
        };
        database.saveRunnerDefaults(other);
        database.saveRunnerDefaults(configuration);
        const saveRunnerDefaults = vi.spyOn(database, 'saveRunnerDefaults');
        const service = new RunnerService(
          () => database,
          unavailableCapabilities,
          {
            optional: (name: string) => (name === 'mar-agent' ? new MarAgentRunner() : undefined),
            profiles: () => [],
            refreshProfiles: vi.fn(async () => [])
          } as never,
          {} as never
        );

        for (const waitForRefresh of [true, false]) {
          await expect(
            service.operations()['runner.profiles.list']?.({ waitForRefresh })
          ).resolves.toMatchObject({ defaults: [other, configuration] });
          expect(database.getRunnerDefaults()).toEqual([other, configuration]);
        }
        expect(saveRunnerDefaults).not.toHaveBeenCalled();

        const updated = { ...configuration, modelId: 'updated-model', effort: 'high' };
        expect(service.operations()['runner.defaults.save']?.(updated)).toEqual({
          defaults: updated
        });
        await expect(service.operations()['runner.profiles.list']?.({})).resolves.toMatchObject({
          defaults: [other, updated]
        });
        expect(database.getRunnerDefaults()).toEqual([other, updated]);
        expect(saveRunnerDefaults).toHaveBeenCalledExactlyOnceWith(updated);
      } finally {
        database.close();
      }
    }
  );
  it('normalizes saved defaults and rejects writing unsupported MAR Agent access', async () => {
    const runner = new MarAgentRunner();
    const saved = {
      runner: 'mar-agent' as const,
      modelId: 'coding',
      effort: 'high',
      access: 'on-request'
    };
    const saveRunnerDefaults = vi.fn((configuration) => [configuration]);
    const service = new RunnerService(
      () =>
        ({
          getRunnerDefaults: () => [saved],
          saveRunnerDefaults
        }) as never,
      unavailableCapabilities,
      {
        optional: () => runner,
        profiles: () => [],
        refreshProfiles: vi.fn(async () => [])
      } as never,
      {} as never
    );

    await expect(service.operations()['runner.profiles.list']?.({})).resolves.toMatchObject({
      defaults: [{ runner: 'mar-agent', access: 'full-access' }]
    });
    expect(saveRunnerDefaults).toHaveBeenCalledWith(
      expect.objectContaining({ runner: 'mar-agent', access: 'full-access' })
    );
    for (const access of ['on-request', 'read-only', 'unknown', '']) {
      expect(() => service.operations()['runner.defaults.save']?.({ ...saved, access })).toThrow(
        'RUNNER_DEFAULT_INVALID'
      );
    }
    expect(saveRunnerDefaults).toHaveBeenCalledTimes(1);
  });
  it('returns the cached Runner Profiles without waiting for the background refresh', async () => {
    const refreshProfiles = vi.fn(() => new Promise<never>(() => undefined));
    const profiles = vi.fn(() => [
      {
        runner: 'mar-agent',
        models: [],
        accessOptions: [],
        commands: [],
        capabilities: []
      }
    ]);
    const service = new RunnerService(
      () =>
        ({
          getRunnerDefaults: () => []
        }) as never,
      unavailableCapabilities,
      {
        optional: () => undefined,
        profiles,
        refreshProfiles
      } as never,
      {} as never
    );

    await expect(
      service.operations()['runner.profiles.list']?.({ waitForRefresh: false })
    ).resolves.toMatchObject({
      profiles: [expect.objectContaining({ runner: 'mar-agent' })]
    });
    expect(refreshProfiles).toHaveBeenCalledOnce();
    expect(profiles).toHaveBeenCalledOnce();
  });
  it('advertises Rewind and Rollback for a persisted MAR Agent session', () => {
    const runner = new MarAgentRunner();
    const capabilities = {
      ...unavailableCapabilities(),
      marAgent: { available: true, version: '0.9.23' }
    };

    expect(
      runner.presentSession(
        {
          id: 'native-session',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: 'native-session',
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: 'Native',
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      ).runtime.capabilities
    ).toEqual(
      expect.arrayContaining(['session.rewind', 'session.rewind.running', 'session.rollback'])
    );
  });
  it('releases warm resources before rolling back an earlier persisted input in place', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-rollback-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Rollback', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'keep' },
        executionId: 'execution-1',
        turnId: 'turn-1'
      });
      await store.append(native.id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          eventId: 'message-1',
          sequence: 1,
          timestamp: '2026-09-09T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution-1',
          turnId: 'turn-1',
          phase: 'final_answer',
          text: 'kept'
        },
        executionId: 'execution-1',
        turnId: 'turn-1'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'remove' },
        executionId: 'execution-2',
        turnId: 'turn-2'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'remove later input too' },
        executionId: 'execution-3',
        turnId: 'turn-3'
      });
      await store.close();
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      runner.setSessionResourceReleaser(releaseSessionResources);
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent',
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL',
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'Rollback',
        pinnedAt: null,
        titleSource: 'RUNNER',
        lastActivityAt: 0,
        createdAt: 0
      } as const;

      const invalidate = vi.fn();
      runner.setWebSessionInvalidator(invalidate);
      const before = (await runner.readOfficialConversation(session, {}))!;
      expect(before.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2', 'turn-3']);
      const readHistory = vi.spyOn(runner, 'readOfficialConversation');
      const target = { turnId: 'turn-2', itemId: 'turn-2:user', boundary: 'turn-1' };
      await expect(
        runner.rollbackUserMessage(session, { ...target, boundary: null })
      ).rejects.toThrow('SESSION_ROLLBACK_TARGET_INVALID');
      expect(invalidate).not.toHaveBeenCalled();
      await expect(runner.rollbackUserMessage(session, target)).resolves.toEqual(
        expect.any(Number)
      );
      await expect(runner.rollbackUserMessage(session, target)).rejects.toThrow(
        'SESSION_ROLLBACK_TARGET_INVALID'
      );
      expect(readHistory).not.toHaveBeenCalled();
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(native.id);
      await expect(runner.readOfficialConversation(session, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn-1',
            items: expect.arrayContaining([expect.objectContaining({ kind: 'user_message' })])
          }
        ]
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it.each([false, true])(
    'rolls back before a steered user message (deferred = %s)',
    async (deferred) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-steer-rollback-home-'));
      try {
        const store = await JsonlSessionStore.open(home);
        const native = await store.createSession({
          title: 'Steer rollback',
          workspace: '/workspace'
        });
        for (const [executionId, turnId, prompt, clientMessageId] of [
          ['execution-1', 'turn-1', 'keep previous turn', 'previous-message'],
          ['execution-2a', 'turn-2', 'keep first input', 'first-message'],
          ['execution-2b', 'turn-2', 'remove selected steer', 'steer-message'],
          ['execution-2c', 'turn-2', 'remove later input', 'later-message']
        ] as const) {
          await store.append(native.id, {
            type: 'turn.user',
            payload: {
              prompt,
              clientMessageId,
              ...(deferred && clientMessageId === 'steer-message' ? { deferred } : {})
            },
            executionId,
            turnId
          });
        }
        await store.close();
        const runner = new MarAgentRunner(home);
        const session = {
          id: native.id,
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: native.id,
          nativeControl: 'EXTERNAL',
          cwd: '/workspace',
          modelId: null,
          effort: null,
          access: null,
          customTitle: null,
          runnerTitle: 'Steer rollback',
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        } as const;

        const before = (await runner.readOfficialConversation(session, {}))!;
        const selected = before.turns[1]!.items.filter((item) => item.kind === 'user_message')[1]!;
        const target = { turnId: 'turn-2', boundary: 'turn-1' };
        await expect(runner.rollbackUserMessage(session, target)).rejects.toThrow(
          'SESSION_ROLLBACK_TARGET_INVALID'
        );
        await expect(
          runner.rollbackUserMessage(session, { ...target, itemId: selected.id })
        ).resolves.toEqual(expect.any(Number));
        const history = await runner.readOfficialConversation(session, {});
        if (history === undefined) throw new Error('Native history was not returned.');
        const retained = history.turns.find((turn) => turn.id === 'turn-2');
        expect(retained?.items.filter((item) => item.kind === 'user_message')).toHaveLength(1);
        expect(JSON.stringify(retained?.items)).toContain('keep first input');
        expect(JSON.stringify(history.turns)).not.toContain('remove selected steer');
        expect(JSON.stringify(history.turns)).not.toContain('remove later input');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  );
  it('enters Goal without changing the fixed MAR Agent access configuration', async () => {
    const database = new NodeDatabase(':memory:', 'node-mar-agent-goal');
    const workspace = database.saveWorkspace({
      path: '/workspace/mar-agent-goal',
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
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.20' }
      }
    });
    try {
      const session = (
        connector as unknown as {
          runtime: {
            createAgentSession(input: Record<string, unknown>): { id: string };
          };
        }
      ).runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        nativeControl: 'MAR_MANAGED',
        access: 'full-access'
      });

      const opened = (await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal'
      })) as {
        goalAccessChanged: boolean;
        session: {
          runner: string;
          access: string;
          commandStates: readonly { commandId: string; active: boolean; goal?: unknown }[];
        };
      };
      expect(opened).toMatchObject({
        goalAccessChanged: false,
        session: {
          runner: 'mar-agent',
          access: 'full-access',
          commandStates: [expect.objectContaining({ commandId: 'goal', active: true })]
        }
      });
      expect(
        opened.session.commandStates.find((state) => state.commandId === 'goal')?.goal
      ).toBeUndefined();
    } finally {
      connector.stop();
    }
  });
  it('closes unfinished tool rows when a partial branch ends during tool execution', () => {
    const [start] = codeModeEvents('run_code', 'pending', 'completed', []);
    const cancelled: AgentEvent = {
      type: 'execution.cancelled',
      sessionId: start.sessionId,
      executionId: start.executionId,
      turnId: start.turnId!,
      timestamp: '2026-10-02T00:00:01.000Z',
      sequence: 2,
      eventId: 'branch-end'
    };
    const project = (events: AgentEvent[]) =>
      projectMarAgentHistory(
        { id: 'branch' } as NodeAgentSession,
        events.map((event) => ({ kind: 'event', sequence: event.sequence, event }))
      )[0]?.items[0];
    expect(project([start])).toMatchObject({ status: 'IN_PROGRESS', completedAt: null });
    expect(project([start, cancelled])).toMatchObject({
      status: 'INTERRUPTED',
      completedAt: Date.parse(cancelled.timestamp)
    });
  });
  it('anchors completed live replies and received inputs to distinct native identities', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const entry = {
      sequence: 1,
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      timestamp: new Date().toISOString(),
      text: 'Earlier'
    };
    const event = {
      ...entry,
      type: 'message.completed',
      itemId: 'item',
      eventId: 'event',
      phase: 'commentary',
      modelId: 'model',
      modelName: 'Model'
    } as const;
    expect(normalizer.normalize(event, { nodeExecutionId: 'run' })[0]?.payload).toMatchObject({
      rewindAfter: 'reply:turn:event'
    });
    expect(normalizer.normalize(event)[0]?.payload).not.toHaveProperty('rewindAfter');
    expect(normalizer.input({ ...entry, kind: 'user', recordId: 'record' }).payload).toMatchObject({
      rewindBefore: 'input:turn:record'
    });
  });
  it('discovers persisted native sessions after restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Persisted', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'execution.header',
        payload: {
          modelId: 'shared-model',
          modelName: 'Shared Model',
          reasoningEffort: 'high'
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'hello', clientMessageId: 'client-message' },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          eventId: 'message',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          phase: 'final_answer',
          text: 'world'
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const workspace = {
        id: 'workspace',
        path: '/workspace',
        kind: 'DIRECTORY' as const,
        gitSummary: null
      };
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      runner.setSessionResourceReleaser(releaseSessionResources);
      const sessions = await runner.discoverSessions(
        {
          workspaces: [workspace],
          createProjection: (input) => ({
            id: input.externalSessionId,
            nodeId: 'node',
            workspaceId: input.workspace.id,
            runner: input.runner,
            externalSessionId: input.externalSessionId,
            nativeControl: 'EXTERNAL',
            cwd: input.cwd,
            modelId: null,
            effort: null,
            access: null,
            customTitle: null,
            runnerTitle: input.title ?? null,
            pinnedAt: null,
            titleSource: 'RUNNER',
            lastActivityAt: input.lastActivityAt ?? 0,
            createdAt: 0
          })
        },
        workspace
      );
      expect(sessions).toEqual([
        expect.objectContaining({
          externalSessionId: native.id,
          runnerTitle: 'Persisted',
          modelId: 'shared-model',
          effort: 'high'
        })
      ]);
      await expect(runner.readOfficialConversation(sessions[0]!, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn',
            rewind: { before: null, after: 'turn' },
            items: [
              {
                kind: 'user_message',
                payload: { text: 'hello', clientMessageId: 'client-message' }
              },
              { kind: 'assistant_message', payload: { text: 'world' } }
            ]
          }
        ]
      });
      // Use the Runner's installed SDK instance so the in-process lease is visible to its catalog.
      const writer = await RuntimeJsonlSessionStore.open(home);
      const release = await writer.acquireSessionLease(native.id);
      try {
        await expect(
          runner.forkNative(sessions[0]!, 'turn', 'Persisted (Busy Copy)')
        ).rejects.toMatchObject({ message: 'MAR_AGENT_SESSION_LOCKED' });
      } finally {
        await release();
        await writer.close();
      }
      const active = await RuntimeJsonlSessionStore.open(home);
      const finish = await active.acquireSessionLease(native.id, {});
      try {
        const empty = await runner.forkNative(sessions[0]!, 'before:turn', 'Live branch');
        expect(await active.read(empty)).toMatchObject([
          { type: 'session.created' },
          {
            type: 'model.context',
            payload: {
              role: 'user',
              content:
                '<mar_fork>\nThis conversation was forked from another conversation.\nThe preceding messages are inherited history.\n</mar_fork>'
            }
          }
        ]);
        await expect(
          runner.readOfficialConversation({ ...sessions[0]!, externalSessionId: empty }, {})
        ).resolves.toMatchObject({ turns: [{ items: [{ kind: 'fork_boundary' }] }] });
        await active.delete(empty);
        await expect(
          runner.forkNative(sessions[0]!, 'reply:turn:unknown', 'Missing')
        ).rejects.toThrow('MAR_AGENT_REWIND_TARGET_INVALID');
        const reply = await runner.forkNative(sessions[0]!, 'reply:turn:message', 'At message');
        expect((await active.read(reply)).slice(-3).map((r) => r.type)).toEqual([
          'message.completed',
          'execution.cancelled',
          'model.context'
        ]);
        await active.delete(reply);
      } finally {
        await finish();
        await active.close();
      }
      const forkedId = await runner.forkNative(sessions[0]!, 'turn', 'Persisted (Copy 1)');
      const forkedSession = {
        ...sessions[0]!,
        id: forkedId,
        externalSessionId: forkedId,
        runnerTitle: 'Persisted (Copy 1)'
      };
      await expect(runner.readOfficialConversation(forkedSession, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn',
            rewind: { before: null, after: 'turn' },
            items: [
              { kind: 'user_message' },
              { kind: 'assistant_message' },
              { kind: 'fork_boundary' }
            ]
          }
        ]
      });
      expect(await runner.removeNative(sessions[0]!, native.id)).toBe(true);
      expect(await runner.removeNative(forkedSession, forkedId)).toBe(true);
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      await expect(
        runner.discoverSessions(
          {
            workspaces: [workspace],
            createProjection: (input) => ({
              ...sessions[0]!,
              id: input.externalSessionId,
              externalSessionId: input.externalSessionId
            })
          },
          workspace
        )
      ).resolves.toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('cleans a stale MAR Agent catalog entry without reporting a native deletion', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-stale-session-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Stale', workspace: '/workspace' });
      await store.close();
      await rm(join(home, '.mar', 'agent', 'sessions', native.id), {
        recursive: true,
        force: true
      });
      const runner = new MarAgentRunner(home);
      const session = {
        id: native.id,
        runner: 'mar-agent',
        externalSessionId: native.id
      } as NodeAgentSession;

      await expect(runner.removeNative(session, native.id)).resolves.toBe('MISSING');
      await expect(
        runner.discoverSessions(
          {
            workspaces: [
              { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
            ],
            createProjection: (input) =>
              ({
                id: input.externalSessionId,
                externalSessionId: input.externalSessionId
              }) as NodeAgentSession
          },
          { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
        )
      ).resolves.toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('pages native history without skipping turns trimmed from the latest page', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-history-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'History', workspace: '/workspace' });
      for (let index = 1; index <= 12; index++) {
        const executionId = `execution-${index}`;
        const turnId = `turn-${index}`;
        await store.append(native.id, {
          type: 'turn.user',
          payload: { prompt: `question-${index}` },
          executionId,
          turnId
        });
        await store.append(native.id, {
          type: 'message.completed',
          payload: {
            type: 'message.completed',
            eventId: `message-${index}`,
            sequence: index,
            timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
            sessionId: native.id,
            executionId,
            turnId,
            phase: 'final_answer',
            text: `answer-${index}`
          },
          executionId,
          turnId
        });
      }
      await store.close();
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent' as const,
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL' as const,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'History',
        pinnedAt: null,
        titleSource: 'RUNNER' as const,
        lastActivityAt: 0,
        createdAt: 0
      };
      const runner = new MarAgentRunner(home);
      const latest = await runner.readOfficialConversation(session, { limit: 10 });
      expect(latest?.turns.map((turn) => turn.id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `turn-${index + 3}`)
      );
      expect(latest?.turns[0]?.rewind).toEqual({ before: 'turn-2', after: 'turn-3' });
      const nextCursor = latest?.nextCursor;
      expect(nextCursor).toEqual(expect.any(String));
      if (nextCursor === null || nextCursor === undefined)
        throw new Error('Expected history cursor.');
      const older = await runner.readOfficialConversation(session, {
        cursor: nextCursor,
        limit: 10
      });
      expect(older?.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2']);
      expect(older?.turns.map((turn) => turn.rewind)).toEqual([
        { before: null, after: 'turn-1' },
        { before: 'turn-1', after: 'turn-2' }
      ]);
      expect(older?.nextCursor).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('projects the pruned marker only on the final page at the history top', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-pruned-history-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({
        title: 'Pruned history',
        workspace: '/workspace'
      });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'old',
        executionId: 'old',
        payload: { prompt: 'old'.repeat(5_000) }
      });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'middle',
        executionId: 'middle',
        payload: { prompt: 'middle'.repeat(600) }
      });
      await store.compact(native.id, { summary: 'checkpoint one' });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'new',
        executionId: 'new',
        payload: { prompt: 'new'.repeat(1_000) }
      });
      await store.compact(native.id, { summary: 'checkpoint two' });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'newest',
        executionId: 'newest',
        payload: { prompt: 'newest'.repeat(600) }
      });
      const catalog = await openAgentSessionCatalog({ sessionStore: store });
      try {
        expect(
          await catalog.pruneSessionHistory(native.id, { maxBytes: 12_000, retainBytes: 5_000 })
        ).toMatchObject({ pruned: true });
        await store.append(native.id, {
          type: 'turn.user',
          turnId: 'later-one',
          executionId: 'later-one',
          payload: { prompt: 'later'.repeat(300) }
        });
        await store.append(native.id, {
          type: 'turn.user',
          turnId: 'later-two',
          executionId: 'later-two',
          payload: { prompt: 'latest'.repeat(300) }
        });
      } finally {
        await catalog.close();
      }
      await store.close();
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent' as const,
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL' as const,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'Pruned history',
        pinnedAt: null,
        titleSource: 'RUNNER' as const,
        lastActivityAt: 0,
        createdAt: 0
      };
      const runner = new MarAgentRunner(home);
      await expect(runner.readOfficialConversation(session, { limit: 10 })).resolves.toMatchObject({
        nextCursor: null,
        pruned: true
      });
      const page = await runner.readOfficialConversation(session, { limit: 1 });
      expect(page?.nextCursor).not.toBeNull();
      expect(page).not.toHaveProperty('pruned');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
