import type { ConnectorPackage, ConnectorOverride, NodeCapabilities } from '@myagentroam/protocol';

/** Project distribution progress for management, independently of execution. */
export function connectorPackageStatus(
  descriptor: ConnectorPackage,
  capabilities: Pick<NodeCapabilities, 'connectors'> | undefined
): Pick<ConnectorOverride, 'syncStatus' | 'targetVersion' | 'installedVersion'> {
  const targetVersion = descriptor.version;
  if (!capabilities) return { targetVersion, syncStatus: 'OFFLINE' };
  const report = capabilities.connectors;
  const installed = report?.packages.find((item) => item.id === descriptor.id);
  const versions = { targetVersion, ...(installed ? { installedVersion: installed.version } : {}) };
  if (!report || report.apiVersion !== descriptor.runtimeApiVersion)
    return { ...versions, syncStatus: 'INCOMPATIBLE' };
  const failure = report.failures?.find((item) => item.id === descriptor.id);
  if (failure)
    return {
      ...versions,
      syncStatus: failure.code === 'RUNTIME_API_INCOMPATIBLE' ? 'INCOMPATIBLE' : 'FAILED'
    };
  if (installed?.version !== targetVersion || installed.contentHash !== descriptor.contentHash)
    return { ...versions, syncStatus: 'PENDING' };
  if (
    installed.runtimeApiVersion !== descriptor.runtimeApiVersion ||
    installed.configVersion !== descriptor.configVersion
  )
    return { ...versions, syncStatus: 'INCOMPATIBLE' };
  return { ...versions, syncStatus: 'READY' };
}
