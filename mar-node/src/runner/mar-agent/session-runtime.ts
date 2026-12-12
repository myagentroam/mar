import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { access, constants } from 'node:fs/promises';
import { LocalAgentHost } from '@myagentroam/agent/host';
import {
  SESSION_CONTEXT_PROVIDER,
  type ExtensionSessionContextProvider
} from '@myagentroam/agent/extensions';
import { orchestrationExtension } from '../../orchestration/orchestration-extension.js';
import type { WhiteboardInvoke } from '../../orchestration/whiteboard/whiteboard-tool.js';
import type { AgentNetworkInvoke } from '../../orchestration/agent-network/agent-network-service.js';
import {
  createAgent,
  type ToolApprovalRequest,
  type ToolApprovalDecision
} from '@myagentroam/agent';
import {
  marAgentRuntimeCompactConfigurationSchema,
  type MarAgentRuntimeModelConfiguration
} from '@myagentroam/protocol';
import { nodeExecutionEnvironment } from '../../node-execution-environment.js';
import { nodeLog } from '../../operational.js';
import {
  BUNDLED_RIPGREP_VERSION,
  bundledRipgrepPath,
  appendBundledRipgrepToPath
} from '../../ripgrep-binary.js';
import { canonicalJson } from '../../util/canonical-json.js';
import {
  compactRuntimeConfigurations,
  updateMarAgentCompactState,
  type MarAgentCompactState
} from './compact-extensions.js';
import { marAgentRuntimeExtensionSource } from './runtime-extensions.js';
import { MarAgentConversationNormalizer } from './conversation-normalizer.js';
import { LocalMcpClient, type MarAgentMcpClientCache } from '@myagentroam/agent/host/mcp';
import {
  type MarAgentRuntimeModelFactory,
  type MarAgentRuntimeModel,
  sdkModelConfigurations
} from './runtime-model-factory.js';
import type { ResolvedMcpServer } from '../../mcp/model.js';

export interface MarAgentSessionRuntime {
  readonly runtimeId: string;
  readonly fingerprint: MarAgentHostFingerprint;
  readonly agent: Awaited<ReturnType<typeof createAgent>>;
  readonly session: Awaited<ReturnType<Awaited<ReturnType<typeof createAgent>>['openSession']>>;
  readonly host: LocalAgentHost;
  readonly commandEnvironment: Readonly<Record<string, string>>;
  readonly normalizer: MarAgentConversationNormalizer;
  readonly releaseEnvironment: (() => void) | undefined;
  readonly releaseOrchestrationContext?: () => void;
  automaticTitleEnabled: boolean;
  models: MarAgentRuntimeModel[];
  modelFingerprint: string;
  compactState: MarAgentCompactState;
  readonly replyPresentation: { intelligentUi: boolean };
  personalInstructions: string;
}

export interface MarAgentHostRuntimeConfiguration {
  readonly environment: NodeJS.ProcessEnv;
  readonly commandPath: string | undefined;
  readonly guaranteedCommands: Readonly<Record<string, string>>;
}

export const HOST_CONFIGURATION_CATEGORIES = [
  'cwd',
  'mcpServers',
  'environment',
  'guaranteedCommands'
] as const;
export type HostConfigurationCategory = (typeof HOST_CONFIGURATION_CATEGORIES)[number];
export type MarAgentHostFingerprint = Readonly<Record<HostConfigurationCategory, string>>;

export interface MarAgentRuntimeRequest {
  runId: string;
  sessionId: string;
  cwd: string;
  model: MarAgentRuntimeModelConfiguration;
  models: MarAgentRuntimeModelConfiguration[];
  compact?: unknown;
  runtimeScopeId?: string;
  mcpAuthorizationScope?: string;
  mode: 'run' | 'plan' | 'compact';
  secretEnvironment?: Readonly<Record<string, string>>;
  externalSessionId?: string;
  personalInstructions?: string;
  intelligentUi?: unknown;
  mcpServers: readonly ResolvedMcpServer[];
}

type HostOptions = ConstructorParameters<typeof LocalAgentHost>[0];
export type NodeModelResourcePublisher = (
  image: Parameters<NonNullable<HostOptions['publishModelResource']>>[0],
  context: Parameters<NonNullable<HostOptions['publishModelResource']>>[1] & {
    ownerSessionId: string;
  }
) => ReturnType<NonNullable<HostOptions['publishModelResource']>>;
export interface MarAgentRuntimeResources {
  readonly mcpClients: MarAgentMcpClientCache;
  readonly createAgent: typeof createAgent;
  readonly modelFactory: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly resourceIdleTtlMs: number;
  readonly retainEnvironment?: (environment: Readonly<Record<string, string>>) => () => void;
  readonly customTitle: (sessionId: string) => string | undefined;
  readonly attachOrchestrationContext?: (
    sessionId: string,
    currentExecution: () => string | undefined
  ) => ExtensionSessionContextProvider & {
    close(): void;
    invoke?: AgentNetworkInvoke;
    whiteboard?: WhiteboardInvoke;
  };
  readonly modelUsage: (
    runId: string,
    usage: Parameters<NonNullable<HostOptions['modelUsage']>>[0]
  ) => void;
  readonly publishModelResource?: NodeModelResourcePublisher;
  readonly question: (
    runId: string,
    request: { requestId: string; questions: unknown[] },
    signal: AbortSignal
  ) => Promise<Record<string, unknown>>;
  readonly approval?: (
    runId: string,
    request: ToolApprovalRequest,
    signal: AbortSignal
  ) => Promise<ToolApprovalDecision>;
}

export async function createSessionRuntime(
  input: MarAgentRuntimeRequest,
  sessionKey: string,
  fingerprint: MarAgentHostFingerprint,
  hostConfiguration: MarAgentHostRuntimeConfiguration,
  dependencies: MarAgentRuntimeResources,
  currentRunId: () => string | undefined,
  resolveExecution: (sdkExecutionId: string) => string | undefined,
  signal: AbortSignal
): Promise<MarAgentSessionRuntime> {
  const sharedMcpServers = input.mcpServers.filter((server) => !isExecutionScopedMcp(server));
  const mcp = new LocalMcpClient({
    servers: sharedMcpServers,
    cwd: input.cwd,
    clientCache: dependencies.mcpClients,
    connection: {
      authorizationScope: input.mcpAuthorizationScope ?? canonicalJson(['session', sessionKey])
    }
  });
  let agent: Awaited<ReturnType<typeof createAgent>> | undefined;
  let models: MarAgentRuntimeModel[] = [];
  let releaseEnvironment: (() => void) | undefined;
  let orchestrationContext:
    ReturnType<NonNullable<MarAgentRuntimeResources['attachOrchestrationContext']>> | undefined;
  try {
    signal.throwIfAborted();
    releaseEnvironment = dependencies.retainEnvironment?.(input.secretEnvironment ?? {});
    orchestrationContext = dependencies.attachOrchestrationContext?.(input.sessionId, currentRunId);
    const localHost = new LocalAgentHost({
      publishModelResource:
        dependencies.publishModelResource === undefined
          ? undefined
          : (image, context) =>
              dependencies.publishModelResource!(image, {
                ...context,
                ownerSessionId: input.sessionId
              }),
      modelUsage: (usage) => {
        const runId = currentRunId();
        if (runId !== undefined) dependencies.modelUsage(runId, usage);
      },
      mode: 'node',
      homeDirectory: homedir(),
      workspace: input.cwd,
      environment: hostConfiguration.environment,
      guaranteedCommands: hostConfiguration.guaranteedCommands,
      question: async (request, signal) => {
        const runId = currentRunId();
        return runId === undefined ? {} : dependencies.question(runId, request, signal);
      },
      approval: dependencies.approval
        ? (request, signal) => {
            // Approval precedes the extension handler, so bind it to the same original caller.
            const runId = resolveExecution(request.source.executionId);
            if (runId === undefined) return Promise.resolve('REJECTED');
            return dependencies.approval!(runId, request, signal);
          }
        : undefined,
      mcpClient: mcp,
      resourceIdleTtlMs: dependencies.resourceIdleTtlMs
    });
    models = dependencies.modelFactory.create(
      compactRuntimeConfigurations(input.models, input.compact),
      {
        ...(input.runtimeScopeId === undefined ? {} : { runtimeScopeId: input.runtimeScopeId }),
        executionId: input.runId
      }
    );
    const compactState: MarAgentCompactState = { revision: 0 };
    updateMarAgentCompactState(
      compactState,
      input.compact,
      models,
      input.models.map((model) => model.id)
    );
    const replyPresentation = { intelligentUi: input.intelligentUi === true };
    let rootSessionId = input.externalSessionId;
    const runtimeSource = marAgentRuntimeExtensionSource(
      compactState,
      (sessionId) => sessionId === rootSessionId && replyPresentation.intelligentUi
    );
    const orchestrationProvider = orchestrationContext;
    agent = await dependencies.createAgent({
      mode: 'node',
      host: localHost,
      models: sdkModelConfigurations(
        models.filter((model) => input.models.some((candidate) => candidate.id === model.id))
      ),
      defaultModelId: input.model.id,
      extensions:
        orchestrationProvider === undefined
          ? runtimeSource
          : {
              async resolve(request) {
                const snapshot = await runtimeSource.resolve(request);
                return {
                  ...snapshot,
                  extensions: [
                    ...snapshot.extensions,
                    {
                      id: 'mar.node.orchestration-context',
                      apiVersion: '1.0' as const,
                      attachSession(context) {
                        context.services.provide(SESSION_CONTEXT_PROVIDER, orchestrationProvider);
                      }
                    },
                    ...(orchestrationProvider.invoke === undefined
                      ? []
                      : [
                          orchestrationExtension(
                            orchestrationProvider.invoke,
                            resolveExecution,
                            orchestrationProvider.whiteboard
                          )
                        ])
                  ]
                };
              }
            },
      ...(input.personalInstructions ? { systemInstruction: input.personalInstructions } : {})
    });
    const customTitle = dependencies.customTitle(input.sessionId) ?? undefined;
    const session = input.externalSessionId
      ? await agent.openSession(input.externalSessionId)
      : await agent.createSession({
          workspace: input.cwd,
          ...(customTitle === undefined ? {} : { title: customTitle })
        });
    rootSessionId = session.id;
    // Keep only lookup paths, not arbitrary environment variables, for run-scoped overlays.
    const commandEnvironment: Record<string, string> = {};
    for (const [key, value] of Object.entries(hostConfiguration.environment)) {
      const name = process.platform === 'win32' ? key.toUpperCase() : key;
      if (value !== undefined && ['NODE_PATH', 'PYTHONPATH', 'XDG_DATA_DIRS'].includes(name))
        commandEnvironment[name] = value;
    }
    if (hostConfiguration.commandPath !== undefined)
      commandEnvironment['PATH'] = hostConfiguration.commandPath;
    const runtime: MarAgentSessionRuntime = {
      runtimeId: randomUUID(),
      fingerprint,
      agent,
      session,
      host: localHost,
      commandEnvironment,
      normalizer: new MarAgentConversationNormalizer(),
      releaseEnvironment,
      ...(orchestrationContext === undefined
        ? {}
        : { releaseOrchestrationContext: () => orchestrationProvider?.close() }),
      automaticTitleEnabled: input.externalSessionId === undefined,
      models,
      compactState,
      replyPresentation,
      modelFingerprint: sessionModelFingerprint(input),
      personalInstructions: input.personalInstructions ?? ''
    };
    return runtime;
  } catch (error) {
    for (const cleanup of [
      () => agent?.dispose(),
      () => orchestrationContext?.close(),
      () => closeModelCredentialProviders(models),
      () => mcp.close(),
      () => releaseEnvironment?.()
    ]) {
      try {
        await cleanup();
      } catch {
        nodeLog('runner.mar-agent.runtime.cleanup_failed', {
          sessionId: sessionKey,
          code: 'MAR_AGENT_RUNTIME_CLEANUP_FAILED',
          stage: 'creation_rollback'
        });
      }
    }
    throw error;
  }
}

export async function reconfigureSessionRuntime(
  existing: MarAgentSessionRuntime,
  input: MarAgentRuntimeRequest,
  modelFactory: MarAgentRuntimeResources['modelFactory'],
  beforeReplacingModels: () => void
): Promise<void> {
  const modelFingerprint = sessionModelFingerprint(input);
  const configurations = compactRuntimeConfigurations(input.models, input.compact);
  if (
    existing.modelFingerprint !== modelFingerprint ||
    configurations.some((model) => model.credential?.type === 'RUNTIME_TICKET')
  ) {
    const models = modelFactory.create(configurations, {
      ...(input.runtimeScopeId === undefined ? {} : { runtimeScopeId: input.runtimeScopeId }),
      executionId: input.runId
    });
    try {
      beforeReplacingModels();
      await existing.agent.reconfigureModels({
        models: sdkModelConfigurations(
          models.filter((model) => input.models.some((candidate) => candidate.id === model.id))
        ),
        defaultModelId: input.model.id
      });
      existing.models = models;
      existing.modelFingerprint = modelFingerprint;
    } catch (error) {
      await closeModelCredentialProviders(models);
      throw error;
    }
  }
  const personalInstructions =
    input.personalInstructions ?? (input.mode === 'compact' ? existing.personalInstructions : '');
  if (existing.personalInstructions !== personalInstructions) {
    existing.agent.setSystemInstruction(personalInstructions || undefined);
    existing.personalInstructions = personalInstructions;
  }
  existing.replyPresentation.intelligentUi = input.intelligentUi === true;
  updateMarAgentCompactState(
    existing.compactState,
    input.compact,
    existing.models,
    input.models.map((model) => model.id)
  );
}

export async function releaseSessionRuntime(runtime: MarAgentSessionRuntime): Promise<void> {
  const failures: unknown[] = [];
  for (const [resource, cleanup] of [
    ['agent', () => runtime.agent.dispose()],
    ['orchestration', () => runtime.releaseOrchestrationContext?.()],
    ['environment', () => runtime.releaseEnvironment?.()]
  ] as const) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
      try {
        nodeLog('runner.mar-agent.runtime.cleanup_failed', {
          sessionId: runtime.session.id,
          code: 'MAR_AGENT_RUNTIME_CLEANUP_FAILED',
          stage: 'resource_release',
          resource
        });
      } catch {
        // Keep releasing resources even when the diagnostic sink is unavailable.
      }
    }
  }
  if (failures.length > 0) throw failures[0];
}

export function isExecutionScopedMcp(
  server: import('../../mcp/model.js').ResolvedMcpServer
): boolean {
  return server.lifecycle === 'EXECUTION';
}

export function sessionHostFingerprint(
  input: {
    cwd: string;
    mcpServers: readonly import('../../mcp/model.js').ResolvedMcpServer[];
    mcpAuthorizationScope?: string;
  },
  hostConfiguration: MarAgentHostRuntimeConfiguration
): MarAgentHostFingerprint {
  const configuration = {
    cwd: input.cwd,
    mcpServers: input.mcpServers.filter((server) => !isExecutionScopedMcp(server)),
    environment: Object.entries(hostConfiguration.environment)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .sort(([left], [right]) => left.localeCompare(right)),
    guaranteedCommands: Object.entries(hostConfiguration.guaranteedCommands).sort(
      ([left], [right]) => left.localeCompare(right)
    )
  };
  const digest = (value: unknown) =>
    createHash('sha256').update(canonicalJson(value)).digest('hex');
  return {
    cwd: digest(configuration.cwd),
    mcpServers: digest({
      servers: configuration.mcpServers,
      authorizationScope: input.mcpAuthorizationScope
    }),
    environment: digest([configuration.environment, hostConfiguration.commandPath ?? null]),
    guaranteedCommands: digest(configuration.guaranteedCommands)
  };
}

function sessionModelFingerprint(input: {
  compact?: unknown;
  model: MarAgentRuntimeModelConfiguration;
  models: readonly MarAgentRuntimeModelConfiguration[];
}): string {
  const compact = marAgentRuntimeCompactConfigurationSchema.safeParse(input.compact);
  return createHash('sha256')
    .update(
      JSON.stringify({
        defaultModelId: input.model.id,
        compact: compact.success
          ? {
              model: runtimeModelFingerprint(compact.data.model),
              effort: compact.data.reasoningEffort
            }
          : null,
        models: input.models.map(runtimeModelFingerprint)
      })
    )
    .digest('hex');
}

export async function resolveMarAgentHostRuntimeConfiguration(
  secretEnvironment: Readonly<Record<string, string>> = {}
): Promise<MarAgentHostRuntimeConfiguration> {
  const provided = {
    ...secretEnvironment,
    MAR_CTL_CONTEXT_REQUIRED: '1'
  };
  const environment = nodeExecutionEnvironment(provided);
  // CLI credentials are bound to each execution, never retained as Host configuration.
  delete environment['MAR_CTL_USER_TOKEN'];
  for (const key of [
    'MAR_CTL_NODE_ID',
    'MAR_CTL_WORKSPACE_ID',
    'MAR_CTL_SESSION_ID',
    'MAR_CTL_RUN_ID',
    'MAR_CTL_RUNNER'
  ])
    delete environment[key];
  const ripgrep = await availableBundledRipgrep();
  // Login profiles can append to the inherited PATH. Give them the original value,
  // not an already extended one that would put CLI/rg ahead of profile entries.
  const pathKey =
    process.platform === 'win32'
      ? (Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'Path')
      : 'PATH';
  const commandPath = (
    ripgrep === undefined ? environment : appendBundledRipgrepToPath(environment, ripgrep)
  )[pathKey];
  const originalPath = secretEnvironment[pathKey] ?? process.env[pathKey];
  if (originalPath === undefined) delete environment[pathKey];
  else environment[pathKey] = originalPath;
  return {
    environment,
    commandPath,
    guaranteedCommands: ripgrep === undefined ? {} : { rg: BUNDLED_RIPGREP_VERSION }
  };
}

async function availableBundledRipgrep(): Promise<string | undefined> {
  try {
    const executable = bundledRipgrepPath();
    await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return executable;
  } catch {
    return undefined;
  }
}

function runtimeModelFingerprint(model: MarAgentRuntimeModelConfiguration): object {
  const { apiKey, credential, imageGeneration: _imageGeneration, ...configuration } = model;
  return {
    ...configuration,
    ...(apiKey === undefined
      ? {}
      : { apiKeyHash: createHash('sha256').update(apiKey).digest('hex') }),
    credential: runtimeCredentialFingerprint(credential)
  };
}

function runtimeCredentialFingerprint(
  credential: MarAgentRuntimeModelConfiguration['credential']
): object | undefined {
  return credential?.type === 'INLINE_API_KEY'
    ? {
        type: credential.type,
        valueHash: createHash('sha256').update(credential.value).digest('hex')
      }
    : credential === undefined
      ? undefined
      : {
          type: credential.type,
          credentialId: credential.credentialId
        };
}

async function closeModelCredentialProviders(
  models: readonly {
    readonly credentialProvider?: {
      close(): Promise<void>;
    };
  }[]
): Promise<void> {
  await Promise.allSettled(
    [
      ...new Set(
        models.flatMap((model) => [
          ...(model.credentialProvider === undefined ? [] : [model.credentialProvider])
        ])
      )
    ].map((provider) => provider.close())
  );
}
