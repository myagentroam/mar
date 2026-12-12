import type { ConnectorPackage, ConnectorOverride, NodeCapabilities } from '@myagentroam/protocol';

/** Project the same live snapshot for management and admission. Installed versions retained only for queued work are not ready versions. */
export function connectorPackageStatus(
  descriptor: ConnectorPackage,
  capabilities: Pick<NodeCapabilities, 'connectors'> | undefined
): Pick<ConnectorOverride, 'syncStatus' | 'targetVersion' | 'installedVersion'> {
  const targetVersion = descriptor.version;
  if (!capabilities) return { targetVersion, syncStatus: 'OFFLINE' };
  const report = capabilities.connectors;
  if (!report || report.apiVersion !== descriptor.runtimeApiVersion)
    return { targetVersion, syncStatus: 'INCOMPATIBLE' };
  const failure = report.failures?.find((item) => item.id === descriptor.id);
  if (failure)
    return {
      targetVersion,
      syncStatus: failure.code === 'RUNTIME_API_INCOMPATIBLE' ? 'INCOMPATIBLE' : 'FAILED'
    };
  const installed = report.packages.find((item) => item.id === descriptor.id);
  if (!installed) return { targetVersion, syncStatus: 'PENDING' };
  const versions = { targetVersion, installedVersion: installed.version };
  if (installed.version !== targetVersion) return { ...versions, syncStatus: 'PENDING' };
  if (
    installed.runtimeApiVersion !== descriptor.runtimeApiVersion ||
    installed.configVersion !== descriptor.configVersion
  )
    return { ...versions, syncStatus: 'INCOMPATIBLE' };
  return {
    ...versions,
    syncStatus: installed.contentHash === descriptor.contentHash ? 'READY' : 'FAILED'
  };
}
