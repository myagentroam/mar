import {
  executionPrepareResponseSchema,
  type ExecutionPrepareRequest
} from '@myagentroam/protocol';
import { prepareSessionExecutionContext } from '@myagentroam/server-core/session-execution-context';
import type { NodeRequestAuthorization } from '@myagentroam/server-core/node-access-contracts';
import type { MarctlServerUrlForNode } from '@myagentroam/server-core/marctl-user-credentials';
import type { ModelUsageGrants } from '@myagentroam/server-core/model-usage-grant';
import type { ExecutionPreparer } from '@myagentroam/server-core/scheduled-run-authorization-channel';
import type { AutomationExecutionPreparer } from '@myagentroam/server-core/automation-dispatch-bridge';

type Preparation = Parameters<typeof prepareSessionExecutionContext>[0];

/** Authorizes and assembles background execution resources for authenticated Nodes.
 * Resource services remain the owners of secrets, credentials and configuration; this
 * application workflow owns sequencing and response validation, not transport or execution.
 */
export class BackgroundExecutionPreparationService {
  constructor(
    private readonly options: {
      readonly authorize: NodeRequestAuthorization;
      readonly serverUrl: string | undefined;
      readonly marctlServerUrlForNode?: MarctlServerUrlForNode;
      readonly searchBackendAvailable?: () => boolean;
      readonly secrets: Preparation['secrets'];
      readonly credentials: Preparation['credentials'];
      readonly instructions: Preparation['instructions'];
      readonly git: NonNullable<Preparation['git']>;
      readonly runtimeModels: NonNullable<
        NonNullable<Preparation['model']>['marAgentRuntimeModels']
      >;
      readonly usageGrants: Pick<ModelUsageGrants, 'issue'>;
    }
  ) {}

  readonly prepare: ExecutionPreparer = (nodeId, request) =>
    this.prepareContext(nodeId, request, 'EXECUTION_MODEL_UNAVAILABLE');

  readonly prepareSchedule: AutomationExecutionPreparer = (nodeId, { targetKind, ...request }) =>
    this.prepareContext(
      nodeId,
      request,
      'SCHEDULE_MODEL_UNAVAILABLE',
      targetKind === 'newSession' ? 'session.start' : 'session.message'
    );

  private async prepareContext(
    nodeId: string,
    request: ExecutionPrepareRequest,
    modelUnavailableCode: string,
    operation: 'session.message' | 'session.start' = 'session.message'
  ) {
    const { userId, workspaceId, sessionId, runner, modelId } = request;
    const target =
      operation === 'session.start' ? { workspaceId, runner } : { workspaceId, sessionId };
    if (!(await this.options.authorize(userId, nodeId, operation, target, workspaceId)))
      throw new Error('WORKSPACE_ACCESS_DENIED');
    if (runner === 'mar-agent' && modelId === null) throw new Error(modelUnavailableCode);
    const context = await prepareSessionExecutionContext({
      user: { userId },
      nodeId,
      workspaceId,
      serverUrl: (await this.options.marctlServerUrlForNode?.(nodeId)) ?? this.options.serverUrl,
      ...(this.options.searchBackendAvailable === undefined
        ? {}
        : { searchBackendAvailable: this.options.searchBackendAvailable() }),
      secrets: this.options.secrets,
      credentials: this.options.credentials,
      instructions: this.options.instructions,
      git: this.options.git,
      ...(runner === 'mar-agent' && modelId !== null
        ? {
            model: {
              selectedModelId: modelId,
              sessionId,
              marAgentRuntimeModels: this.options.runtimeModels
            }
          }
        : {})
    });
    const parsed = executionPrepareResponseSchema.parse({
      context: { ...context, usageGrant: this.options.usageGrants.issue(nodeId, userId, 'work') }
    });
    if (!('context' in parsed)) throw new Error('EXECUTION_CONTEXT_INVALID');
    return parsed.context;
  }
}
