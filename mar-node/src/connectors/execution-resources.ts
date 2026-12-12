import { connectorCredentialResponseSchema, type PreparedConnector } from '@myagentroam/protocol';
import type { NodeConfig } from '../config.js';
import type { ConnectorCredentialResolver } from './credential-ipc-service.js';
import type { ConnectorSyncService, ConnectorVersionReference } from './sync.js';

/** Admission takes ownership of the entire set or none of it. The caller has already applied the scene filter. */
export async function acquireConnectorVersions(
  sync: Pick<ConnectorSyncService, 'acquire'>,
  selected: readonly Pick<PreparedConnector, 'packageId' | 'version'>[]
): Promise<readonly ConnectorVersionReference[]> {
  const references: ConnectorVersionReference[] = [];
  try {
    for (const { packageId, version } of selected)
      references.push(await sync.acquire(packageId, version));
    return references;
  } catch (error) {
    await Promise.allSettled(references.map((ref) => ref.release()));
    throw error;
  }
}

/** Only the Node holds its registration credential. Commands never receive the ticket or control the endpoint. */
export function connectorCredentialResolver(
  current: () => NodeConfig | undefined,
  request: typeof fetch = fetch
): ConnectorCredentialResolver {
  return async (binding, signal) => {
    const config = current();
    if (!config?.nodeId || !config.credential) throw new Error('NODE_UNAUTHENTICATED');
    const response = await request(
      `${config.serverUrl.replace(/\/$/u, '')}/api/connectors/runtime/credentials/resolve`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-mar-node-id': config.nodeId,
          authorization: `Bearer ${config.credential}`
        },
        body: JSON.stringify(binding),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
      }
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    }
    const result = connectorCredentialResponseSchema.safeParse(await response.json());
    signal.throwIfAborted();
    if (!result.success) throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    return result.data;
  };
}
