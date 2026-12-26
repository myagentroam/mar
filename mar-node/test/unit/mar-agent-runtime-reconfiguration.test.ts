import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import * as commands from '../../src/bundled-commands.js';
import { executionActivity } from './support/execution-activity.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { LocalAgentHost } from '@myagentroam/agent/host';
import type { AgentEvent } from '@myagentroam/agent';
import type {
  MarAgentRuntimeModelConfiguration,
  RunnerCommandDescriptor
} from '../../../packages/protocol/src/index.js';
import type { NodeAgentSession } from '../../src/database.js';
import { MarAgentMcpClientCache, MarAgentMcpClientPool } from '@myagentroam/agent/host/mcp';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { intelligentUiReplyGuidance } from '../../src/runner/intelligent-ui.js';
import { GitExecutionService } from '../../src/service/git-execution-service.js';
import { GitOperationService } from '../../src/service/git-operation-service.js';
import * as operational from '../../src/operational.js';
import * as ripgrep from '../../src/ripgrep-binary.js';
import {
  MarAgentManagedRunController,
  resolveRunModels
} from '../../src/runner/mar-agent/managed-run-controller.js';

type CreateAgent = NonNullable<
  NonNullable<ConstructorParameters<typeof MarAgentManagedRunController>[2]>['createAgent']
>;

it.each([
  'transport',
  'catalog',
  'instructions',
  'clear instructions',
  'Intelligent UI',
  'credential kind',
  'model update failure',
  'host environment',
  'host cwd',
  'host guaranteed commands',
  'host simultaneous',
  'host equivalent environment',
  'late finalizer',
  'git CLI rotation',
  'git CLI removal',
  'git idle gap',
  'git principal',
  'git configuration',
  'git stable environment',
  'mcp header order',
  'mcp source order',
  'mcp header value',
  'mcp array order',
  'mcp principal',
  'compact MCP',
  'compact MCP removal',
  'compact no MCP'
] as const)(
  'preserves only compatible Host resources after %s changes',
  async (change) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-runtime-reconfiguration-'));
    const log = vi.spyOn(operational, 'nodeLog').mockImplementation(() => undefined);
    const changesCommands = change === 'host guaranteed commands' || change === 'host simultaneous';
    const changesCwd = change === 'host cwd' || change === 'host simultaneous';
    const nextCwd = join(root, 'private-next-workspace');
    if (changesCwd) await mkdir(nextCwd);
    const usesGit = change.startsWith('git ');
    const usesMcp =
      change.startsWith('mcp ') || change.startsWith('compact ') || change === 'host simultaneous';
    const completedCell = change === 'late finalizer' || usesGit || usesMcp;
    const mcpAcquire = usesMcp
      ? vi.spyOn(MarAgentMcpClientCache.prototype, 'acquire').mockImplementation(async () => {
          const pool = new MarAgentMcpClientPool();
          return { pool, release: async () => pool.close() };
        })
      : undefined;
    const git = new GitExecutionService({ idleTimeoutMs: 20, directory: join(root, 'git') });
    const gitConfiguration = {
      credentials: [
        {
          id: 'fixture',
          name: 'Fixture',
          protocol: 'HTTPS' as const,
          host: 'fixture.invalid',
          port: 443,
          pathPrefix: '',
          username: 'fixture',
          commitName: '',
          commitEmail: '',
          secret: 'fixture-only'
        }
      ]
    };
    const environments: Readonly<Record<string, string>>[] = [];
    const gitOperations = new GitOperationService({
      git: () => git,
      workspace: async () => ({
        id: 'fixture',
        path: root,
        kind: 'DIRECTORY',
        gitSummary: null,
        preserveGitConfig: false
      }),
      runActive: () => false
    });
    const capabilityStatus = async (environment: Readonly<Record<string, string>>) => {
      const response = await fetch(`${environment.MAR_GIT_ENDPOINT}/restore`, {
        method: 'POST',
        headers: { authorization: `Bearer ${environment.MAR_GIT_TOKEN}` },
        body: '{}'
      });
      await response.text();
      return response.status;
    };
    const hosts: LocalAgentHost[] = [];
    const failures: Array<Extract<AgentEvent, { type: 'tool.failed' }>> = [];
    const hostInstructions: string[] = [];
    const presentation: Array<{ operation: string | undefined; content: string }> = [];
    const instructionUpdates: Array<string | undefined> = [];
    const usedModels: string[] = [];
    const usedNames: string[] = [];
    const cellResults: string[] = [];
    let nativeId = '';
    let processId = '';
    let cellId = '';
    let phase = 0;
    const bundledPath = join(root, 'fixture-rg');
    const ripgrepPath = changesCommands
      ? vi
          .spyOn(ripgrep, 'bundledRipgrepPath')
          .mockImplementation(() => (phase === 0 ? bundledPath : join(root, 'missing-rg')))
      : undefined;
    // Keep the environment stable so command availability is an independent category.
    const appendPath = changesCommands
      ? vi
          .spyOn(commands, 'bundledCommandPath')
          .mockImplementation((path) => ({ path: path ?? '', prefix: '' }))
      : undefined;
    let round = 0;
    let blocked!: () => void;
    const firstBlocked = new Promise<void>((resolve) => (blocked = resolve));
    let cleanupStarted!: () => void;
    let finishCleanup!: () => void;
    const firstCleanup = new Promise<void>((resolve) => (cleanupStarted = resolve));
    const cleanupGate = new Promise<void>((resolve) => (finishCleanup = resolve));
    let first: Promise<void> | undefined;
    const configuration: MarAgentRuntimeModelConfiguration = {
      ...runtimeModelDefaults,
      id: 'fixture',
      name: 'Fixture',
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://fixture.invalid',
      credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
      modelId: 'fixture',
      contextWindowTokens: 200_000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      titleGeneration: false,
      codeMode: true,
      enabled: true
    };
    const createAgent: CreateAgent = vi.fn(async (options: Parameters<CreateAgent>[0]) => {
      const host = options.host as LocalAgentHost;
      hosts.push(host);
      const describe = host.describe.bind(host);
      host.describe = async () => ({ ...(await describe()), homeDirectory: root });
      const emit = host.emit.bind(host);
      host.emit = async (event) => {
        if (event.type === 'tool.failed') failures.push(event);
        await emit(event);
      };
      const execute = host.executeTool.bind(host);
      host.executeTool = async (call, context) => {
        // This fixture checks warm resource ownership, not the process wait duration.
        const result = await execute(
          call,
          call.name === 'run_command' || call.name === 'run_command_wait'
            ? { ...context, waitInterrupt: { pending: () => true, subscribe: () => () => {} } }
            : context
        );
        if (completedCell && call.name === 'run_code_wait') cellResults.push(result.content);
        return result;
      };
      const agent = await createAgentWithAdapter(
        {
          ...options
        },
        (model) => ({
          configuration: model,
          async *start(request, signal) {
            // Contextual changes are append-only; only the latest block is current.
            const instruction = request.messages
              .filter((message) => message.contextualBlock?.id === 'core:caller-instructions')
              .at(-1);
            hostInstructions.push(
              instruction?.contextualBlock?.operation === 'remove'
                ? ''
                : (instruction?.content ?? '')
            );
            const reply = request.messages
              .filter((message) => message.contextualBlock?.id === 'mar.node.intelligent-ui')
              .at(-1);
            presentation.push({
              operation: reply?.contextualBlock?.operation,
              content: reply?.content ?? ''
            });
            usedModels.push(model.id);
            usedNames.push(model.name);
            if (phase === 0 && round++ === 0) {
              yield {
                type: 'client_tool.call',
                callId: 'start',
                name: 'run_code',
                inputMode: 'freeform',
                arguments: `// @options: {"yieldMs":${completedCell ? 0 : 1000}}
observe.result(await tools.run_command({command:${JSON.stringify(`${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`)},timeoutMs:60000}));
await cell.sleep(${completedCell ? 25 : 30000});
observe.text("retained fixture result");`
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else if (phase === 0) {
              if (completedCell)
                await vi.waitFor(async () => {
                  const resources = await host.listSessionResources(nativeId);
                  expect(resources.codeCells?.some((cell) => cell.status === 'completed')).toBe(
                    true
                  );
                });
              blocked();
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener('abort', () => resolve(), { once: true });
              });
              signal.throwIfAborted();
            } else if (round++ === 0) {
              if (change === 'late finalizer') {
                finishCleanup();
                await first;
                await new Promise((resolve) => setTimeout(resolve, 100));
                signal.throwIfAborted();
              }
              yield {
                type: 'client_tool.call',
                callId: `poll-process-${phase}`,
                name: 'run_code',
                inputMode: 'freeform',
                arguments: `observe.result(await tools.run_command_wait({processId:${JSON.stringify(processId)}}));`
              };
              yield {
                type: 'client_tool.call',
                callId: `poll-cell-${phase}`,
                name: 'run_code_wait',
                arguments: { cellId, yieldMs: 0 }
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield { type: 'text.completed', itemId: 'answer', text: 'done' };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      const createSession = agent.createSession.bind(agent);
      const setSystemInstruction = agent.setSystemInstruction.bind(agent);
      vi.spyOn(agent, 'setSystemInstruction').mockImplementation((instruction) => {
        instructionUpdates.push(instruction);
        setSystemInstruction(instruction);
      });
      agent.createSession = async (input) => {
        const session = await createSession(input);
        nativeId = session.id;
        return session;
      };
      if (change === 'model update failure')
        vi.spyOn(agent, 'reconfigureModels').mockRejectedValueOnce(
          new Error('Fixture model reconfiguration failed.')
        );
      return agent;
    });
    const emitRun = vi.fn();
    const runner = new MarAgentRunner(root);
    const controller = new MarAgentManagedRunController(
      runner,
      {
        ...executionActivity(),
        adopt: vi.fn(),
        promote: vi.fn(),
        syncTitle: vi.fn(),
        emit: emitRun,
        emitItem: vi.fn(),
        run: vi.fn(),
        commandState: vi.fn(),
        setCommandState: vi.fn(),
        clearCommandState: vi.fn(),
        commandStates: vi.fn(() => []),
        webSearch: vi.fn()
      },
      {
        createAgent,
        retainEnvironment: (environment) => git.retain(environment),
        ...(change === 'late finalizer'
          ? {
              resourceIdleTtlMs: 50,
              computerUse: {
                releaseSession: vi.fn(),
                dispose: vi.fn(),
                bind: async ({ runId }: { runId: string }) => ({
                  tools: [],
                  call: vi.fn(),
                  close: async () => {
                    if (runId === 'first') {
                      cleanupStarted();
                      await cleanupGate;
                    }
                  }
                })
              }
            }
          : {})
      }
    );
    const controllerRun = (
      controller as unknown as { run(input: Record<string, unknown>): Promise<void> }
    ).run.bind(controller);
    const run = async (input: Record<string, unknown>) => {
      if (!usesGit) return controllerRun(input);
      await gitOperations.execute(
        'session.message',
        {
          __requestUserId: 1,
          gitConfiguration,
          secretEnvironment: {
            MAR_CTL_USER_TOKEN: 'first-fixture',
            MAR_CTL_SERVER_URL: 'https://fixture.invalid'
          },
          ...input
        },
        async (data) => {
          const prepared = data as Record<string, unknown>;
          environments.push(prepared.secretEnvironment as Readonly<Record<string, string>>);
          await controllerRun(prepared);
        }
      );
    };
    const model = resolveRunModels(configuration, [configuration])[0]!;
    const mcpInstallations = (reverse: boolean) => [
      {
        id: 'fixture',
        serverName: 'fixture',
        enabled: true,
        runtime: { transport: 'HTTP', url: 'https://fixture.invalid/mcp', headers: {} },
        configuration: {
          headers: reverse
            ? { X_FIXTURE_B: { secretName: 'fixture-b' }, X_FIXTURE_A: { secretName: 'fixture-a' } }
            : { X_FIXTURE_A: { secretName: 'fixture-a' }, X_FIXTURE_B: { secretName: 'fixture-b' } }
        }
      }
    ];
    const mcpEnvironment = { MAR_USERNAME: 'fixture', 'fixture-a': 'a', 'fixture-b': 'b' };
    const initialMcp =
      usesMcp && change !== 'compact no MCP'
        ? (runner.mcpConfiguration(
            mcpInstallations(false),
            mcpEnvironment
          ) as readonly import('../../src/mcp/model.js').ResolvedMcpServer[])
        : [];
    const firstMcp =
      change === 'mcp array order'
        ? [...initialMcp, { ...initialMcp[0]!, name: 'second-private-server' }]
        : initialMcp;
    const input = {
      sessionId: 'projection',
      cwd: root,
      input: 'fixture',
      model,
      models: [model],
      personalInstructions: 'ORIGINAL_HOST_INSTRUCTION',
      intelligentUi: change === 'Intelligent UI',
      effort: '',
      mode: 'run',
      mcpServers: firstMcp,
      images: [],
      ...(usesMcp ? { secretEnvironment: mcpEnvironment } : {}),
      ...(change === 'host equivalent environment'
        ? { secretEnvironment: { PRIVATE_ENV_A: 'private-a', PRIVATE_ENV_B: 'private-b' } }
        : {})
    };
    try {
      if (changesCommands) await writeFile(bundledPath, '', { mode: 0o700 });
      first = run({ ...input, runId: 'first' });
      await Promise.race([
        firstBlocked,
        first.then(() => {
          throw new Error('Initial execution ended before starting warm resources.');
        })
      ]);
      const initial = await hosts[0]!.listSessionResources(nativeId);
      expect(hostInstructions.at(-1)).toContain(input.personalInstructions);
      processId = initial.processes.find((process) => process.status === 'running')!.processId;
      cellId = initial.codeCells!.find(
        (cell) => cell.status === (completedCell ? 'completed' : 'running')
      )!.cellId;
      expect(controller.cancel('first', 'INTERRUPT')).toBe(true);
      if (change === 'late finalizer') {
        await firstCleanup;
        expect(
          emitRun.mock.calls.some(([id, type]) => id === 'first' && type === 'run.cancelled')
        ).toBe(false);
        finishCleanup();
      }
      await first;
      expect(
        emitRun.mock.calls.some(([id, type]) => id === 'first' && type === 'run.cancelled')
      ).toBe(true);
      if (change === 'git idle gap') {
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(await capabilityStatus(environments[0]!)).toBe(200);
      }
      if (change.startsWith('compact ')) {
        phase = 2;
        round = 1;
        const dispatch = vi.spyOn(
          controller as unknown as { run(input: Record<string, unknown>): Promise<void> },
          'run'
        );
        try {
          await controller.executeCommand(
            {
              id: nativeId,
              externalSessionId: nativeId,
              nativeControl: 'MAR_MANAGED',
              cwd: root,
              modelId: configuration.id,
              effort: ''
            } as NodeAgentSession,
            { id: 'compact' } as RunnerCommandDescriptor,
            '/compact',
            {
              secretEnvironment: mcpEnvironment,
              executionContext: new MarAgentRunner().prepareExecutionContext({
                marAgentModel: configuration,
                marAgentModels: [configuration]
              }),
              mcpInstallations: change === 'compact MCP' ? mcpInstallations(false) : []
            }
          );
          expect(dispatch).toHaveBeenCalledOnce();
          await dispatch.mock.results[0]!.value;
          if (change !== 'compact MCP removal')
            // Compact reuses the configured instruction instead of sending an update or removal.
            expect(instructionUpdates).toEqual([]);
        } finally {
          dispatch.mockRestore();
        }
      }
      phase = 1;
      round = 0;
      const nextConfiguration: MarAgentRuntimeModelConfiguration =
        change === 'transport' || change === 'model update failure'
          ? { ...configuration, id: 'switched', modelId: 'switched', protocol: 'OPENAI_RESPONSES' }
          : change === 'catalog'
            ? {
                ...configuration,
                name: 'Renamed',
                credential: { type: 'INLINE_API_KEY', value: 'fixture-updated' },
                maxOutputTokens: 2048
              }
            : change === 'credential kind'
              ? {
                  ...configuration,
                  credential: {
                    type: 'RUNTIME_TICKET',
                    credentialId: 'fixture-credential',
                    ticket: {
                      userId: 1,
                      credentialId: 'fixture-credential',
                      nodeId: 'fixture-node',
                      workspaceId: 'fixture-workspace',
                      sessionId: nativeId,
                      runtimeScopeId: 'fixture-scope',
                      allowedModelIds: ['fixture'],
                      issuedAt: Date.now(),
                      expiresAt: Date.now() + 3_600_000,
                      nonce: 'fixture-nonce',
                      signature: 'a'.repeat(64)
                    }
                  }
                }
              : configuration;
      const catalog =
        change === 'catalog'
          ? [nextConfiguration, { ...configuration, id: 'additional', name: 'Additional' }]
          : [nextConfiguration];
      const nextModel = resolveRunModels(nextConfiguration, catalog)[0]!;
      const continuation = {
        ...input,
        sessionId: nativeId,
        externalSessionId: nativeId,
        runId: 'second',
        model: nextModel,
        models: resolveRunModels(nextConfiguration, catalog),
        personalInstructions:
          change === 'clear instructions'
            ? undefined
            : change === 'instructions'
              ? 'REPLACEMENT_HOST_INSTRUCTION'
              : input.personalInstructions,
        ...(change === 'credential kind' ? { runtimeScopeId: 'fixture-scope' } : {}),
        ...(changesCwd ? { cwd: nextCwd } : {}),
        ...(change === 'host environment' || change === 'host simultaneous'
          ? { secretEnvironment: { FIXTURE_HOST_SCOPE: 'new' } }
          : {}),
        ...(change === 'host equivalent environment'
          ? { secretEnvironment: { PRIVATE_ENV_B: 'private-b', PRIVATE_ENV_A: 'private-a' } }
          : {}),
        ...(change === 'mcp array order' ? { mcpServers: [...firstMcp].reverse() } : {}),
        ...(change === 'mcp header order'
          ? { mcpServers: [{ ...firstMcp[0]!, headers: { X_FIXTURE_B: 'b', X_FIXTURE_A: 'a' } }] }
          : {}),
        ...(change === 'mcp source order'
          ? { mcpServers: runner.mcpConfiguration(mcpInstallations(true), mcpEnvironment) }
          : {}),
        ...(change === 'mcp header value' || change === 'host simultaneous'
          ? {
              mcpServers: [
                { ...firstMcp[0]!, headers: { X_FIXTURE_A: 'changed', X_FIXTURE_B: 'b' } }
              ]
            }
          : {}),
        ...(change === 'mcp principal'
          ? { mcpServers: [{ ...firstMcp[0]!, authorizationIdentity: 'other-fixture' }] }
          : {}),
        ...(usesGit
          ? {
              __requestUserId: change === 'git principal' ? 2 : 1,
              gitConfiguration:
                change === 'git configuration'
                  ? {
                      credentials: [
                        { ...gitConfiguration.credentials[0]!, secret: 'changed-fixture' }
                      ]
                    }
                  : gitConfiguration,
              secretEnvironment: {
                MAR_CTL_SERVER_URL: 'https://fixture.invalid',
                ...(change === 'git CLI removal' ? {} : { MAR_CTL_USER_TOKEN: 'second-fixture' }),
                ...(change === 'git stable environment' ? { FIXTURE_SCOPE: 'changed' } : {})
              }
            }
          : {})
      };
      await run({ ...continuation, intelligentUi: false });
      if (change === 'model update failure') {
        expect(createAgent).toHaveBeenCalledOnce();
        expect(emitRun.mock.calls.filter((args) => args[1] === 'run.failed')).toHaveLength(1);
        const afterFailure = await hosts[0]!.listSessionResources(nativeId);
        expect(afterFailure.processes.some((process) => process.processId === processId)).toBe(
          true
        );
        expect(afterFailure.codeCells?.some((cell) => cell.cellId === cellId)).toBe(true);
        await run({ ...continuation, runId: 'retry' });
      }
      const retained = ![
        'host environment',
        'host cwd',
        'host guaranteed commands',
        'host simultaneous',
        'git principal',
        'git configuration',
        'git stable environment',
        'mcp header value',
        'mcp array order',
        'mcp principal',
        'compact MCP removal'
      ].includes(change);
      if (completedCell && retained) {
        expect(cellResults).toHaveLength(1);
        expect(JSON.parse(cellResults[0]!).status).toBe('completed');
        expect(cellResults[0]).toContain('retained fixture result');
      }
      expect(createAgent).toHaveBeenCalledTimes(
        change === 'compact MCP removal' ? 3 : retained ? 1 : 2
      );
      expect(
        emitRun.mock.calls.filter((args) => args[1] === 'run.failed'),
        JSON.stringify(emitRun.mock.calls.filter((args) => args[1] === 'run.failed'))
      ).toHaveLength(change === 'model update failure' ? 1 : 0);
      const current = await hosts.at(-1)!.listSessionResources(nativeId);
      expect(current.processes.some((process) => process.processId === processId)).toBe(retained);
      expect(current.codeCells?.some((cell) => cell.cellId === cellId) ?? false).toBe(retained);
      expect(failures.some((event) => event.code === 'MAR_AGENT_PROCESS_NOT_FOUND')).toBe(
        !retained
      );
      expect(usedModels.at(-1)).toBe(nextModel.id);
      expect(usedNames.at(-1)).toBe(nextModel.name);
      if (change === 'instructions') {
        expect(hostInstructions.at(-1)).toContain('REPLACEMENT_HOST_INSTRUCTION');
        expect(hostInstructions.at(-1)).not.toContain('ORIGINAL_HOST_INSTRUCTION');
      } else if (change === 'clear instructions') {
        expect(hostInstructions.at(-1)).not.toContain('ORIGINAL_HOST_INSTRUCTION');
      } else if (change === 'Intelligent UI') {
        expect(presentation[0]?.content).toContain(intelligentUiReplyGuidance);
        expect(presentation.at(-1)?.operation).toBe('remove');
        expect(presentation.at(-1)?.content).not.toContain(intelligentUiReplyGuidance);
        await run({ ...continuation, runId: 'third', intelligentUi: true });
        expect(presentation.at(-1)?.content).toContain(intelligentUiReplyGuidance);
        expect(
          hostInstructions.every(
            (text) =>
              text.includes('ORIGINAL_HOST_INSTRUCTION') &&
              !text.includes(intelligentUiReplyGuidance)
          )
        ).toBe(true);
        expect(instructionUpdates).toEqual([]);
        expect(createAgent).toHaveBeenCalledOnce();
      }
      if (change === 'credential kind') {
        phase = 2;
        round = 0;
        await run({ ...input, sessionId: nativeId, externalSessionId: nativeId, runId: 'third' });
        expect(createAgent).toHaveBeenCalledOnce();
        expect(failures).toEqual([]);
      } else if (retained) expect(failures).toEqual([]);
      if (usesGit) {
        expect(environments[1]!.MAR_GIT_TOKEN === environments[0]!.MAR_GIT_TOKEN).toBe(retained);
        expect(environments[0]!.MAR_CTL_USER_TOKEN).toBe('first-fixture');
        expect(environments[1]!.MAR_CTL_USER_TOKEN).toBe(
          change === 'git CLI removal' ? undefined : 'second-fixture'
        );
        await controller.releaseSession(nativeId);
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(await capabilityStatus(environments[0]!)).toBe(403);
        expect(await capabilityStatus(environments[1]!)).toBe(403);
      }
      const expectedCategories =
        change === 'host simultaneous'
          ? ['cwd', 'mcpServers', 'environment', 'guaranteedCommands']
          : change === 'host cwd'
            ? ['cwd']
            : change === 'host guaranteed commands'
              ? ['guaranteedCommands']
              : change.startsWith('mcp ') || change === 'compact MCP removal'
                ? ['mcpServers']
                : ['environment'];
      const releases = log.mock.calls.filter(
        ([event, data]) =>
          event === 'runner.mar-agent.runtime.releasing' &&
          data?.reason === 'host_configuration_changed'
      );
      expect(releases).toHaveLength(retained ? 0 : change === 'compact MCP removal' ? 2 : 1);
      for (const [, data] of releases) {
        expect(data).toEqual({
          runtimeId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
          sessionId: nativeId,
          reason: 'host_configuration_changed',
          changedCategories: expectedCategories
        });
      }
      // Exact payloads forbid paths, environment entries, MCP settings, credentials and hashes.
      for (const [event, data] of log.mock.calls.filter(([event]) =>
        event.startsWith('runner.mar-agent.runtime.')
      )) {
        if (event === 'runner.mar-agent.runtime.releasing') {
          if (data?.reason !== 'host_configuration_changed')
            expect(data).toEqual({
              runtimeId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
              sessionId: nativeId,
              reason: 'session_released'
            });
        } else
          expect(data).toEqual({
            runtimeId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
            sessionId: nativeId,
            runId: expect.any(String)
          });
      }
    } finally {
      finishCleanup();
      await controller.dispose();
      await first;
      gitOperations.clear();
      await git.close();
      mcpAcquire?.mockRestore();
      ripgrepPath?.mockRestore();
      appendPath?.mockRestore();
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000
);

it('denies collaboration from a retained cell without borrowing the successor Execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-collaboration-execution-'));
  const releaseRead = Promise.withResolvers<void>();
  const calls = [
    ['agent_start', "tools.agent_start({title:'Child',content:'work'})"],
    ['agent_send', "tools.agent_send({agentId:'target',content:'work'})"],
    [
      'whiteboard',
      "tools.whiteboard({action:'update',boardAgentId:'owner',ops:[{op:'add',content:'work'}]})"
    ]
  ] as const;
  const invoke = vi.fn<
    import('../../src/orchestration/agent-network/agent-network-service.js').AgentNetworkInvoke
  >(async () => ({}));
  const whiteboard = vi.fn<
    import('../../src/orchestration/whiteboard/whiteboard-tool.js').WhiteboardInvoke
  >(() => ({ data: {} }));
  const configuration: MarAgentRuntimeModelConfiguration = {
    ...runtimeModelDefaults,
    id: 'fixture',
    name: 'Fixture',
    protocol: 'ANTHROPIC_MESSAGES',
    baseUrl: 'https://fixture.invalid',
    credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
    modelId: 'fixture',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    hostedWebSearch: false,
    titleGeneration: false,
    codeMode: true,
    enabled: true
  };
  let phase: 'first' | 'second' = 'first';
  let round = 0;
  let cellId: string | undefined;
  let retainedResult: unknown;
  let successorResult: unknown;
  const createAgent: CreateAgent = vi.fn(async (options: Parameters<CreateAgent>[0]) => {
    const host = options.host as LocalAgentHost;
    const describe = host.describe.bind(host);
    host.describe = async () => ({ ...(await describe()), homeDirectory: root });
    const execute = host.executeTool.bind(host);
    host.executeTool = async (call, context) => {
      if (call.name === 'read') await releaseRead.promise;
      const result = await execute(call, context);
      if (call.name === 'run_code' && phase === 'first')
        cellId = (result.data as { cellId: string }).cellId;
      else if (call.name === 'run_code_wait') retainedResult = JSON.parse(result.content);
      else if (call.name === 'run_code') successorResult = JSON.parse(result.content);
      return result;
    };
    return createAgentWithAdapter(options, (model) => ({
      configuration: model,
      async *start() {
        const index = round++;
        if ((phase === 'first' && index === 0) || (phase === 'second' && index === 1)) {
          const instructions = calls.map(
            ([name, source]) => `try { await ${source}; observe.text('${name}:ok'); }
catch (error) { observe.text('${name}:' + error.code); }`
          );
          instructions.push(`const result = await tools.agent_send({
            agentId:'target', content:'approval fixture',
            permission:{action:'ask',reason:'Confirm the fixture call.'}
          });
          observe.text('approval:' + (result.data.error ?? 'ok'));`);
          yield {
            type: 'client_tool.call',
            callId: `${phase}-cell`,
            name: 'run_code',
            arguments: {
              code: [
                ...(phase === 'first'
                  ? [
                      'cell.yield_control();',
                      `await tools.read({reads:[{path:${JSON.stringify(join(root, 'gate.txt'))}}]});`
                    ]
                  : []),
                ...instructions
              ].join('\n')
            }
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else if (phase === 'second' && index === 0) {
          releaseRead.resolve();
          yield {
            type: 'client_tool.call',
            callId: 'poll-retained-cell',
            name: 'run_code_wait',
            arguments: { cellId, yieldMs: 5000 }
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: 'answer', text: 'done' };
          yield { type: 'completed', reason: 'completed' };
        }
      }
    }));
  });
  const emit = vi.fn();
  const createApproval = vi.fn();
  const controller = new MarAgentManagedRunController(
    new MarAgentRunner(root),
    {
      ...executionActivity(),
      adopt: vi.fn(),
      promote: vi.fn(),
      syncTitle: vi.fn(),
      emit,
      emitItem: vi.fn(),
      run: vi.fn(),
      commandState: vi.fn(),
      setCommandState: vi.fn(),
      clearCommandState: vi.fn(),
      commandStates: vi.fn(() => []),
      webSearch: vi.fn(),
      createApproval,
      publishApproval: ({ runId, approvalId }) => {
        controller.decideApproval({ runId, approvalId, decision: 'APPROVED' });
      }
    },
    {
      createAgent,
      generateTitle: async () => undefined,
      attachOrchestrationContext: () => ({ collect: () => [], close: () => {}, invoke, whiteboard })
    }
  );
  const run = (
    controller as unknown as { run(input: Record<string, unknown>): Promise<void> }
  ).run.bind(controller);
  const model = resolveRunModels(configuration, [configuration])[0]!;
  const input = {
    sessionId: 'session',
    cwd: root,
    input: 'fixture',
    model,
    models: [model],
    effort: '',
    access: 'auto',
    mode: 'run',
    mcpServers: [],
    images: []
  };
  try {
    await writeFile(join(root, 'gate.txt'), 'fixture');
    await run({ ...input, runId: 'node-first' });
    expect(emit).toHaveBeenCalledWith(
      'node-first',
      'run.completed',
      expect.anything(),
      'SUCCEEDED'
    );
    expect(cellId).toMatch(/^c_/u);
    expect(invoke).not.toHaveBeenCalled();
    expect(whiteboard).not.toHaveBeenCalled();
    phase = 'second';
    round = 0;
    await run({ ...input, runId: 'node-second' });

    expect(createAgent).toHaveBeenCalledOnce();
    expect(retainedResult).toMatchObject({
      status: 'completed',
      observations: [
        { value: 'agent_start:AGENT_ACTOR_NOT_ACTIVE' },
        { value: 'agent_send:AGENT_ACTOR_NOT_ACTIVE' },
        { value: 'whiteboard:WHITEBOARD_UNAVAILABLE' },
        { value: 'approval:MAR_AGENT_APPROVAL_REJECTED' }
      ]
    });
    expect(successorResult).toMatchObject({
      status: 'completed',
      observations: [...calls.map(([name]) => ({ value: `${name}:ok` })), { value: 'approval:ok' }]
    });
    expect(invoke.mock.calls.map(([id, action]) => [id, action])).toEqual([
      ['node-second', 'start'],
      ['node-second', 'send'],
      ['node-second', 'send']
    ]);
    expect(createApproval).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: 'node-second' })
    );
    expect(whiteboard).toHaveBeenCalledExactlyOnceWith('node-second', {
      action: 'update',
      boardAgentId: 'owner',
      ops: [{ op: 'add', content: 'work' }]
    });
  } finally {
    releaseRead.resolve();
    await controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
