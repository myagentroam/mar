import type { PreparedExecution } from '@myagentroam/protocol';
import type { MarctlUserCredentials } from './marctl-user-credentials.js';
import type { PersonalInstructionReader, ProcessSecretResolver } from './session-run-contracts.js';
import type { PersonalGitService } from './personal-git-service.js';
import { prepareGitExecutionContext } from './git-execution-forwarding.js';
import { runtimeModelPayload } from './run-model-payload.js';

/** Shared preparation for manual and background inputs; authorization stays with the caller. */
export async function prepareSessionExecutionContext(input: {
  readonly user: {
    readonly userId: number;
    readonly username?: string;
    readonly sessionHash?: string;
    readonly scheduled?: boolean;
    readonly channel?: boolean;
    readonly marctlExpiresAt?: number;
  };
  readonly nodeId: string;
  readonly workspaceId: string | undefined;
  readonly serverUrl: string | undefined;
  readonly searchBackendAvailable?: boolean;
  readonly credentials: MarctlUserCredentials | undefined;
  readonly instructions: PersonalInstructionReader | undefined;
  readonly secrets: ProcessSecretResolver;
  readonly git?: Pick<PersonalGitService, 'getRuntime'>;
  readonly model?: Omit<
    Parameters<typeof runtimeModelPayload>[0],
    'userId' | 'nodeId' | 'workspaceId'
  >;
}) {
  // Resolve the resource boundary before preparing independent execution context.
  const secrets = await input.secrets.resolve(input.user.userId, input.nodeId, input.workspaceId);
  const [credentials, personalInstructions, git, model] = await Promise.all([
    input.credentials?.environment(
      input.user,
      input.serverUrl,
      input.workspaceId === undefined
        ? undefined
        : {
            nodeId: input.nodeId,
            workspaceId: input.workspaceId
          },
      { type: 'delegation' },
      input.user.marctlExpiresAt
    ),
    input.instructions?.forWorkspace(input.user.userId),
    input.git === undefined ? undefined : prepareGitExecutionContext(input.git, input.user.userId),
    input.model === undefined
      ? undefined
      : runtimeModelPayload({
          ...input.model,
          userId: input.user.userId,
          nodeId: input.nodeId,
          workspaceId: input.workspaceId as string
        })
  ]);
  return {
    ...(input.searchBackendAvailable === undefined
      ? {}
      : { searchBackendAvailable: input.searchBackendAvailable }),
    secretEnvironment: {
      ...secrets,
      MAR_USERNAME: input.user.username ?? '',
      ...credentials
    },
    ...(input.instructions === undefined ? {} : { personalInstructions }),
    ...(git === undefined ? {} : git),
    ...model
  };
}

/** Project the established execution preparation result into the trusted dispatch envelope. */
export function preparedSessionResources(context: Record<string, unknown>): PreparedExecution {
  const {
    marAgentModel,
    marAgentModels,
    marAgentCompact,
    marAgentRuntimeScopeId,
    connectors,
    searchBackendAvailable,
    personalInstructions,
    gitConfiguration
  } = context;
  return {
    model: {
      selected: marAgentModel,
      catalog: marAgentModels,
      compact: marAgentCompact,
      runtimeScopeId: marAgentRuntimeScopeId
    },
    ...(Array.isArray(connectors)
      ? { connectors: connectors as import('@myagentroam/protocol').PreparedConnector[] }
      : {}),
    ...(typeof searchBackendAvailable === 'boolean'
      ? { dispatchHints: { searchBackendAvailable } }
      : {}),
    ...(typeof context.secretEnvironment === 'object' && context.secretEnvironment !== null
      ? { environment: context.secretEnvironment as Readonly<Record<string, string>> }
      : {}),
    personalInstructions,
    gitConfiguration
  };
}
