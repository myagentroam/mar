import {
  getBuiltInConnectorPackage,
  listBuiltInConnectorManifests,
  listBuiltInConnectorPackages
} from '@myagentroam/connectors';
import type { NodeCapabilities } from '@myagentroam/protocol';
import { connectorPackageStatus } from './connector-package-status.js';

/** Static Server build output. This boundary exposes bytes and data, never package handlers. */
export const connectorCatalog = {
  manifests: listBuiltInConnectorManifests(),
  packages: listBuiltInConnectorPackages(),
  archive: (id: string, version: string) => getBuiltInConnectorPackage(id, version)?.archive,
  status(id: string, capabilities: NodeCapabilities | undefined) {
    const descriptor = this.packages.find((pkg) => pkg.id === id);
    if (!descriptor) throw new Error('CONNECTOR_TEMPLATE_UNAVAILABLE');
    return connectorPackageStatus(descriptor, capabilities);
  }
};
