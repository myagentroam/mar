import type { NetworkProxyResolver } from '@myagentroam/server-core/network-proxy-service';
import { ConnectorUploadService } from '@myagentroam/server-core/connector-upload-service';
import { connectorPackageStatus } from '@myagentroam/server-core/connector-package-status';
import { MarAgentModelService } from '../service/mar-agent-model-service.js';
import {
  MarAgentRuntimeModelService,
  MarAgentCompactService
} from '@myagentroam/server-core/mar-agent-runtime-model-service';
import { ConnectorConfigurationService } from '@myagentroam/server-core/connector-configuration-service';
import { connectorCatalog } from '@myagentroam/server-core/connector-catalog';
import { connectorAccess } from '../rbac/connector-access.js';
import { RuntimeCredentialService } from '@myagentroam/server-core/runtime-credential-service';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { CodexCredentialService } from '../service/codex-credential-service.js';
import type { ResourceAccessService } from '../rbac/resource-access-service.js';
import type { NodeControl } from '../node-control.js';

/** Compose model configuration and its runtime-only credential projection. */
export function composeServerModels(input: {
  readonly onConnectorBudgetExceeded: (packageId: string, version: string) => void;
  readonly database: MysqlServerDatabase;
  readonly networkProxies: NetworkProxyResolver;
  readonly credentials: CodexCredentialService;
  readonly resources: ResourceAccessService;
  readonly community: () => Promise<boolean>;
  readonly personalHostingAdmission: (userId: number) => Promise<boolean>;
  readonly nodeCapability: NodeControl['runtimeCredentialCapability'];
  readonly nodeCapabilities: NodeControl['nodeCapabilities'];
  readonly runtimeCredentialHmacKey: Buffer;
  readonly now: () => number;
}) {
  const { database, credentials, resources, now } = input;
  const models = new MarAgentModelService(
    database,
    now,
    undefined,
    resources,
    credentials,
    input.personalHostingAdmission,
    input.networkProxies
  );
  const access = connectorAccess(database, resources, credentials, input.community);
  const uploads = new ConnectorUploadService(database.raw, access, now);
  const connectors = new ConnectorConfigurationService(database, {
    networkProxies: input.networkProxies,
    catalog: connectorCatalog.manifests,
    packageStatus: (nodeId, id, descriptor) =>
      descriptor
        ? connectorPackageStatus(descriptor, input.nodeCapabilities(nodeId))
        : connectorCatalog.status(id, input.nodeCapabilities(nodeId)),
    access,
    credentials,
    now
  });
  const runtimeCredentials = new RuntimeCredentialService({
    connectors,
    resolveCredential: (credentialId, reason, userId) =>
      credentials.resolve(credentialId, reason, userId),
    readModel: (modelId) => models.stored(modelId),
    canUseModel: (userId, modelId) => resources.canUseModel(userId, modelId),
    canUseCredential: (userId, credentialId) => credentials.assertUserInScope(userId, credentialId),
    now,
    hmacKey: input.runtimeCredentialHmacKey
  });
  const runtimeModels = new MarAgentRuntimeModelService({
    allowHostedPersonal: async () => !(await input.community()),
    models,
    compact: new MarAgentCompactService(database, models),
    connectors,
    packages: connectorCatalog.packages,
    onConnectorBudgetExceeded: input.onConnectorBudgetExceeded,
    nodeCapabilities: input.nodeCapabilities,
    tickets: runtimeCredentials,
    capability: input.nodeCapability
  });
  return { models, uploads, connectors, runtimeCredentials, runtimeModels };
}
