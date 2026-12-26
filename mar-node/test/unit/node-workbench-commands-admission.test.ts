import { operation, saveTempWorkspace } from './support/node-workbench-commands-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';

describe('Node Workbench Manifest and command control', () => {
  it('allows only the initiating user to interrupt Codex compact and requests a real Runner stop', async () => {
    const database = new NodeDatabase(':memory:', 'node-owned-compact-interrupt');
    const workspace = database.saveWorkspace({
      path: '/workspace/owned-compact-interrupt',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    let notify: ((notification: { method: string; params: unknown }) => void) | undefined;
    const interruptTurn = vi.fn(async () => undefined);
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      },
      codexClient: {
        onNotification(listener: (notification: { method: string; params: unknown }) => void) {
          notify = listener;
          return () => undefined;
        },
        start: async () => undefined,
        resumeThread: async () => ({ thread: { id: 'thread-owned-compact' } }),
        request: async () => ({}),
        configureEnvironment: vi.fn(),
        interruptTurn,
        stop: () => undefined
      } as never
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        getRun(runId: string): { status: string; initiatedByUserId?: number } | undefined;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-owned-compact',
      nativeControl: 'MAR_MANAGED'
    });

    try {
      const result = (await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'compact',
        input: '/compact',
        __requestUserId: 7
      })) as { run: { id: string } };
      notify?.({
        method: 'turn/started',
        params: { threadId: 'thread-owned-compact', turn: { id: 'turn-owned-compact' } }
      });

      expect(internals.runtime.getRun(result.run.id)?.initiatedByUserId).toBe(7);
      await expect(
        operation(connector, 'run.interrupt', {
          runId: result.run.id,
          __requestUserId: 8
        })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      await expect(
        operation(connector, 'run.interrupt', {
          runId: result.run.id,
          __requestUserId: 7
        })
      ).resolves.toMatchObject({ run: { id: result.run.id, status: 'CANCELLING' } });
      await vi.waitFor(() =>
        expect(interruptTurn).toHaveBeenCalledWith('thread-owned-compact', 'turn-owned-compact')
      );
    } finally {
      connector.stop();
    }
  });
  it('allows only one command Run to acquire the SessionLease when Codex compact starts concurrently', async () => {
    const database = new NodeDatabase(':memory:', 'node-compact-concurrent');
    const workspace = database.saveWorkspace({
      path: '/workspace/compact-concurrent',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    let releaseStart: (() => void) | undefined;
    let firstStarted: (() => void) | undefined;
    const startBarrier = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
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
      },
      codexClient: {
        onNotification: () => () => undefined,
        start: async () => {
          firstStarted?.();
          await startBarrier;
        },
        resumeThread: async () => ({ thread: { id: 'thread-compact-concurrent' } }),
        request: async () => ({}),
        configureEnvironment: vi.fn(),
        stop: () => undefined
      } as never
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        listRunsForSession(sessionId: string): readonly { status: string }[];
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-compact-concurrent',
      nativeControl: 'MAR_MANAGED'
    });

    const first = operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact'
    });
    await firstStartedPromise;
    const second = operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact'
    });
    await Promise.resolve();
    releaseStart?.();

    const results = await Promise.allSettled([first, second]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: new Error('RUNNER_COMMAND_UNAVAILABLE')
    });
    expect(internals.runtime.listRunsForSession(session.id)).toHaveLength(1);
    connector.stop();
  });
  it('runs Claude Code compact in a separate managed Run without writing a /compact user bubble', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-compact');
    const workspace = database.saveWorkspace({
      path: '/workspace/claude-compact',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    let prompt: string | undefined;
    let sdkModel: string | undefined;
    let complete!: () => void;
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: true, version: '2.1.0' }
      },
      claudeClient: {
        start(input: { prompt: string; model?: string; onMessage(message: unknown): void }) {
          prompt = input.prompt;
          sdkModel = input.model;
          return {
            completed: new Promise<void>((resolve) => {
              complete = () => {
                input.onMessage({ type: 'result', subtype: 'success' });
                resolve();
              };
            }),
            interrupt: async () => undefined,
            cancel: () => undefined,
            getContextUsage: async () => ({
              model: 'claude-sonnet',
              usedTokens: 1,
              maxTokens: 2,
              rawMaxTokens: 2,
              percentage: 50
            })
          };
        }
      } as never
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        getRun(runId: string): { status: string; initiatedByUserId?: number } | undefined;
        listConversationTurns(input: { sessionId: string }): {
          turns: readonly {
            runId: string | null;
            items: readonly {
              id: string;
              kind: string;
              status: string;
              payload: Record<string, unknown>;
            }[];
          }[];
        };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      externalSessionId: 'claude-compact',
      modelId: 'opus',
      nativeControl: 'MAR_MANAGED'
    });
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'compact',
        input: '/compact',
        model: 'legacy-model',
        __requestUserId: 7
      })
    ).rejects.toThrow('RUNNER_COMMAND_INVALID');
    expect(prompt).toBeUndefined();
    expect(sdkModel).toBeUndefined();
    const result = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact',
      __requestUserId: 7
    })) as { run: { id: string } };
    expect(prompt).toBe('/compact');
    expect(sdkModel).toBe('opus');
    expect(sdkModel).not.toBe('sonnet');
    expect(internals.runtime.getRun(result.run.id)?.status).toBe('RUNNING');
    expect(internals.runtime.getRun(result.run.id)?.initiatedByUserId).toBe(7);
    const started = internals.runtime
      .listConversationTurns({ sessionId: session.id })
      .turns.find((turn) => turn.runId === result.run.id)
      ?.items.find((item) => item.kind === 'context_compaction');
    expect(started).toMatchObject({
      status: 'IN_PROGRESS',
      payload: { phase: 'STARTED', summary: null }
    });
    complete();
    await vi.waitFor(() => expect(internals.runtime.getRun(result.run.id)).toBeUndefined());
    const completed = internals.runtime
      .listConversationTurns({ sessionId: session.id })
      .turns.find((turn) => turn.runId === result.run.id)
      ?.items.find((item) => item.kind === 'context_compaction');
    expect(completed).toMatchObject({
      id: started?.id,
      status: 'COMPLETED',
      payload: { phase: 'COMPLETED', summary: null }
    });
    connector.stop();
  });
  it('returns a separate managed Run immediately for OpenCode compact and settles it after asynchronous compaction', async () => {
    const database = new NodeDatabase(':memory:', 'node-opencode-compact');
    const workspace = database.saveWorkspace({
      path: '/workspace/opencode-compact',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    let complete!: () => void;
    const summarize = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('COMPACT_FAILED'));
    const configureEnvironment = vi.fn();
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        openCode: { available: true, version: '1.0.0' }
      },
      openCodeClient: {
        summarize,
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as never
    });
    const internals = connector as unknown as {
      openCodeClient: { clientFactory(): unknown };
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        getRun(runId: string): { status: string; initiatedByUserId?: number } | undefined;
        listConversationTurns(input: { sessionId: string }): {
          turns: readonly {
            runId: string | null;
            items: readonly {
              id: string;
              kind: string;
              status: string;
              payload: Record<string, unknown>;
            }[];
          }[];
        };
      };
    };
    // Environment-scoped executions must use fixture clients rather than a real OpenCode server.
    vi.spyOn(internals.openCodeClient, 'clientFactory').mockImplementation(() => ({
      configureEnvironment,
      summarize,
      abort: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    }));
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'opencode',
      cwd: workspace.path,
      externalSessionId: 'opencode-compact',
      modelId: 'provider/model',
      nativeControl: 'MAR_MANAGED'
    });

    const result = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact',
      __requestUserId: 7
    })) as { run: { id: string } };

    expect(internals.runtime.getRun(result.run.id)?.status).toBe('RUNNING');
    expect(internals.runtime.getRun(result.run.id)?.initiatedByUserId).toBe(7);
    expect(configureEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        MAR_CTL_CONTEXT_REQUIRED: '1',
        MAR_NODE_CONTEXT: '1',
        MAR_USERNAME: ''
      })
    );
    expect(summarize).toHaveBeenCalledWith(workspace.path, 'opencode-compact', 'provider/model');
    const started = internals.runtime
      .listConversationTurns({ sessionId: session.id })
      .turns.find((turn) => turn.runId === result.run.id)
      ?.items.find((item) => item.kind === 'context_compaction');
    expect(started).toMatchObject({
      status: 'IN_PROGRESS',
      payload: { phase: 'STARTED', summary: null }
    });
    complete();
    await vi.waitFor(() => expect(internals.runtime.getRun(result.run.id)).toBeUndefined());
    const completed = internals.runtime
      .listConversationTurns({ sessionId: session.id })
      .turns.find((turn) => turn.runId === result.run.id)
      ?.items.find((item) => item.kind === 'context_compaction');
    expect(completed).toMatchObject({
      id: started?.id,
      status: 'COMPLETED',
      payload: { phase: 'COMPLETED', summary: null }
    });
    const failed = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact'
    })) as { run: { id: string } };
    await vi.waitFor(() => expect(internals.runtime.getRun(failed.run.id)).toBeUndefined());
    const failedCompaction = internals.runtime
      .listConversationTurns({ sessionId: session.id })
      .turns.find((turn) => turn.runId === failed.run.id)
      ?.items.find((item) => item.kind === 'context_compaction');
    expect(failedCompaction).toMatchObject({
      status: 'FAILED',
      payload: { phase: 'COMPLETED', summary: null, trigger: 'MANUAL' }
    });
    connector.stop();
  });
  it('switches Claude Code /plan into tag-based plan state and declares execution continuation', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-plan');
    const workspace = database.saveWorkspace({
      path: '/workspace/claude-plan',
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
        claudeCode: { available: true, version: '2.1.0' }
      }
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        listConversationTurns(input: { sessionId: string }): { turns: readonly unknown[] };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      externalSessionId: 'claude-plan',
      nativeControl: 'MAR_MANAGED'
    });

    const enabled = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'plan',
      input: '/plan'
    })) as { states: readonly Record<string, unknown>[]; session: { commandStates: unknown[] } };
    expect(enabled.states).toEqual([
      expect.objectContaining({
        commandId: 'plan',
        active: true,
        closable: true,
        closeInput: '/plan',
        continuation: { label: 'Implement', prompt: 'Implement the plan above.' }
      })
    ]);
    expect(enabled.session.commandStates).toEqual(enabled.states);
    expect(internals.runtime.listConversationTurns({ sessionId: session.id }).turns).toEqual([]);

    const disabled = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'plan',
      input: '/plan'
    })) as { states: readonly unknown[] };
    expect(disabled.states).toEqual([]);
    connector.stop();
  });
  it('rejects /plan when the Claude Code session already has plan access', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-plan-access');
    const workspace = database.saveWorkspace({
      path: '/workspace/claude-plan-access',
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
        claudeCode: { available: true, version: '2.1.0' }
      }
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      externalSessionId: 'claude-plan-access',
      nativeControl: 'MAR_MANAGED',
      access: 'plan'
    });
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'plan',
        input: '/plan'
      })
    ).rejects.toThrow('RUNNER_COMMAND_UNAVAILABLE');
    connector.stop();
  });
  it('wraps only the input sent to the Runner while Claude Code Plan Mode is active', async () => {
    const database = new NodeDatabase(':memory:', 'node-claude-plan-input');
    const workspace = await saveTempWorkspace(database, 'mar-claude-plan-input-');
    let prompt: string | undefined;
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: true, version: '2.1.0' }
      },
      claudeClient: {
        start(input: { prompt: string }) {
          prompt = input.prompt;
          return {
            completed: new Promise<void>(() => undefined),
            interrupt: async () => undefined,
            cancel: () => undefined,
            getContextUsage: async () => ({
              model: 'claude-sonnet',
              usedTokens: 1,
              maxTokens: 2,
              rawMaxTokens: 2,
              percentage: 50
            })
          };
        }
      } as never
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        listConversationTurns(input: { sessionId: string }): {
          turns: readonly { items: readonly { kind: string; payload: unknown }[] }[];
        };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'plan',
      input: '/plan'
    });
    await operation(connector, 'session.message', {
      sessionId: session.id,
      clientMessageId: 'msg-plan-1',
      content: 'Plan the home page refactor'
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(prompt).toContain('<plan_mode>');
    expect(prompt?.endsWith('Plan the home page refactor')).toBe(true);
    const turns = internals.runtime.listConversationTurns({ sessionId: session.id }).turns;
    const userItem = turns[0]?.items.find((item) => item.kind === 'user_message');
    expect(userItem?.payload).toMatchObject({ text: 'Plan the home page refactor' });
    connector.stop();
  });
  it('requires a normal first message before executing an external-session command', async () => {
    const database = new NodeDatabase(':memory:', 'node-command-resume');
    const workspace = database.saveWorkspace({
      path: '/workspace/command-resume',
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
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        listConversationTurns(input: { sessionId: string }): { turns: readonly unknown[] };
      };
    };
    const external = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      nativeControl: 'EXTERNAL',
      externalSessionId: 'thread-external'
    });
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: external.id,
        commandId: 'plan',
        input: '/plan'
      })
    ).rejects.toThrow('SESSION_ACTIVATION_REQUIRED');
    expect(internals.runtime.listConversationTurns({ sessionId: external.id }).turns).toEqual([]);
    database.close();
  });
  it('activates an existing MAR Agent session before running a runtime command', async () => {
    const database = new NodeDatabase(':memory:', 'node-mar-command-activation');
    const workspace = await saveTempWorkspace(database, 'mar-command-activation-');
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.63' }
      }
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): NodeAgentSession;
        getAgentSession(id: string): NodeAgentSession | undefined;
      };
      marAgentClient: {
        executeCommand: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const external = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: crypto.randomUUID(),
      nativeControl: 'EXTERNAL'
    });
    const command = vi
      .spyOn(internals.marAgentClient, 'executeCommand')
      .mockResolvedValue({ command: 'compact' });
    const installations = [{ serverName: 'fixture', enabled: true }];
    const mcps = vi
      .spyOn(database, 'effectiveMcpInstallations')
      .mockReturnValue(installations as never);
    try {
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: external.id,
          commandId: 'compact',
          input: '/compact',
          mcpInstallations: [{ serverName: 'untrusted-client' }]
        })
      ).resolves.toMatchObject({
        command: 'compact',
        session: { id: external.id, nativeControl: 'MAR_MANAGED' }
      });
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({ id: external.id, nativeControl: 'MAR_MANAGED' }),
        expect.objectContaining({ id: 'compact' }),
        '/compact',
        expect.objectContaining({ mcpInstallations: installations })
      );
      expect(mcps).toHaveBeenCalledWith(workspace.id);
      mcps.mockReturnValue([]);
      await operation(connector, 'session.command.execute', {
        sessionId: external.id,
        commandId: 'compact',
        input: '/compact'
      });
      expect(command.mock.calls.at(-1)?.[3]).toMatchObject({ mcpInstallations: [] });
      expect(internals.runtime.getAgentSession(external.id)?.nativeControl).toBe('MAR_MANAGED');
    } finally {
      await connector.stop();
    }
  });
  it('clears an idle MAR Agent session through the destructive command and rejects active, queued, or racing history', async () => {
    const database = new NodeDatabase(':memory:', 'node-mar-agent-clear-command');
    const workspace = database.saveWorkspace({
      path: '/workspace/mar-agent-clear',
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
        marAgent: { available: true, version: '0.9.63' }
      }
    });
    const internals = connector as unknown as {
      marAgentClient: {
        clearNative(session: NodeAgentSession): Promise<number>;
        pruneNativeHistory(session: NodeAgentSession): Promise<{
          pruned: boolean;
          previousBytes: number;
          retainedBytes: number;
          removedResourceCount: number;
          reason?: 'below_threshold' | 'no_eligible_boundary';
        }>;
      };
      workspaceWorkbenchService: {
        invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
      };
      nativeSessionWatchService: { invalidate(sessionId: string): void };
      workspaceSessionService: { invalidateCache(workspaceId: string): void };
      runtime: {
        invalidateSessionTurns(sessionId: string): void;
        createAgentSession(input: Record<string, unknown>): NodeAgentSession;
        createMessageRun(input: Record<string, unknown>): { readonly run: { readonly id: string } };
        createQueueItem(input: Record<string, unknown>): unknown;
        finishRun(runId: string, status: 'SUCCEEDED'): unknown;
        listConversationTurns(input: { sessionId: string }): { readonly turns: readonly unknown[] };
      };
    };
    const createSession = () =>
      internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: crypto.randomUUID(),
        nativeControl: 'MAR_MANAGED'
      });
    const source = createSession();
    const pruneSession = createSession();
    const pruneNoopSession = createSession();
    const active = createSession();
    const queued = createSession();
    const terminalRun = internals.runtime.createMessageRun({
      sessionId: source.id,
      clientMessageId: 'source-message',
      content: 'history to clear'
    }).run;
    internals.runtime.finishRun(terminalRun.id, 'SUCCEEDED');
    internals.runtime.createMessageRun({
      sessionId: active.id,
      clientMessageId: 'active-message',
      content: 'active'
    });
    internals.runtime.createQueueItem({
      sessionId: queued.id,
      clientMessageId: 'queued-message',
      content: 'queued'
    });
    let completeClear!: (lastActivityAt: number) => void;
    const clearNative = vi.spyOn(internals.marAgentClient, 'clearNative').mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          completeClear = resolve;
        })
    );
    const dropTurns = vi.spyOn(internals.runtime, 'invalidateSessionTurns');
    const pruneNativeHistory = vi
      .spyOn(internals.marAgentClient, 'pruneNativeHistory')
      .mockResolvedValue({
        pruned: true,
        previousBytes: 21 * 1024 * 1024,
        retainedBytes: 10 * 1024 * 1024,
        removedResourceCount: 2
      });
    const invalidateHistory = vi.spyOn(internals.nativeSessionWatchService, 'invalidate');
    const invalidateTopic = vi.spyOn(internals.workspaceWorkbenchService, 'invalidateTopic');
    const invalidateWorkspace = vi.spyOn(internals.workspaceSessionService, 'invalidateCache');

    try {
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: source.id,
          commandId: 'clear',
          input: '/clear unexpected'
        })
      ).rejects.toThrow('RUNNER_COMMAND_ARGUMENT_INVALID');
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: active.id,
          commandId: 'clear',
          input: '/clear'
        })
      ).rejects.toThrow('RUNNER_COMMAND_UNAVAILABLE');
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: queued.id,
          commandId: 'clear',
          input: '/clear'
        })
      ).rejects.toThrow('SESSION_QUEUE_NOT_EMPTY');

      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: pruneSession.id,
          commandId: 'prune',
          input: '/prune'
        })
      ).resolves.toMatchObject({
        prune: {
          pruned: true,
          previousBytes: 21 * 1024 * 1024,
          retainedBytes: 10 * 1024 * 1024,
          removedResourceCount: 2
        },
        session: { id: pruneSession.id }
      });
      expect(pruneNativeHistory).toHaveBeenCalledOnce();
      expect(dropTurns).toHaveBeenCalledExactlyOnceWith(pruneSession.id);
      expect(clearNative).not.toHaveBeenCalled();
      expect(invalidateHistory).not.toHaveBeenCalled();
      expect(invalidateWorkspace).not.toHaveBeenCalled();
      expect(invalidateTopic).not.toHaveBeenCalledWith(workspace.id, 'sessions');
      pruneNativeHistory.mockResolvedValueOnce({
        pruned: false,
        previousBytes: 100,
        retainedBytes: 100,
        removedResourceCount: 0,
        reason: 'below_threshold'
      });
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: pruneNoopSession.id,
          commandId: 'prune',
          input: '/prune'
        })
      ).resolves.toMatchObject({ prune: { pruned: false, reason: 'below_threshold' } });
      expect(invalidateHistory).not.toHaveBeenCalled();
      expect(invalidateWorkspace).not.toHaveBeenCalled();
      expect(invalidateTopic).not.toHaveBeenCalledWith(workspace.id, 'sessions');
      expect(dropTurns).toHaveBeenCalledOnce();

      const pending = operation(connector, 'session.command.execute', {
        sessionId: source.id,
        commandId: 'clear',
        input: '/clear'
      });
      await vi.waitFor(() => expect(clearNative).toHaveBeenCalledOnce());
      expect(() =>
        internals.runtime.createMessageRun({
          sessionId: source.id,
          clientMessageId: 'racing-message',
          content: 'must be rejected'
        })
      ).toThrow('SESSION_ACTIVE');
      completeClear(1_789_000_000_000);

      await expect(pending).resolves.toMatchObject({
        command: 'clear',
        session: { id: source.id, lastActivityAt: 1_789_000_000_000 }
      });
      expect(internals.runtime.listConversationTurns({ sessionId: source.id }).turns).toEqual([]);
      expect(invalidateHistory).toHaveBeenCalledWith(source.id);
      expect(invalidateWorkspace).not.toHaveBeenCalled();
      expect(invalidateTopic).not.toHaveBeenCalledWith(workspace.id, 'sessions');
      expect(() =>
        internals.runtime.createMessageRun({
          sessionId: source.id,
          clientMessageId: 'after-clear',
          content: 'allowed'
        })
      ).not.toThrow();
    } finally {
      await connector.stop();
    }
  });
});
