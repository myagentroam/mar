import type { ConnectorScene, PreparedConnector } from '@myagentroam/protocol';
import type { ConnectorVersionReference } from './store.js';

/** Logical path shared by the sandbox, the read tool and Skill guidance. */
export function hostedConnectorDirectory(packageId: string) {
  return '/connectors/' + packageId;
}

export interface ConnectorBindingIdentity {
  readonly packageId: string;
  readonly version: string;
  readonly instanceId: string;
  readonly bindingRevision: number;
}

/** Verifies that every prepared package is backed by the exact admission-time pin. */
export function connectorReferencesMatch(
  connectors: readonly PreparedConnector[],
  references: readonly ConnectorVersionReference[]
): boolean {
  if (connectors.length !== references.length) return false;
  const counts = new Map<string, number>();
  for (const connector of connectors) {
    const key = `${connector.packageId}\0${connector.version}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const reference of references) {
    const key = `${reference.package.id}\0${reference.package.version}`;
    const count = counts.get(key);
    if (count === undefined) return false;
    if (count === 1) counts.delete(key);
    else counts.set(key, count - 1);
  }
  return counts.size === 0;
}

export function connectorsForScene(
  connectors: readonly PreparedConnector[],
  scene: ConnectorScene
): readonly PreparedConnector[] {
  return connectors.filter((connector) => connector.scenes.includes(scene));
}

export function connectorBindingsForScene(
  connectors: readonly PreparedConnector[],
  scene: ConnectorScene
): readonly ConnectorBindingIdentity[] {
  return connectorsForScene(connectors, scene)
    .map(({ packageId, version, instanceId, bindingRevision }) => ({
      packageId,
      version,
      instanceId,
      bindingRevision
    }))
    .sort(
      (left, right) =>
        left.packageId.localeCompare(right.packageId) ||
        left.version.localeCompare(right.version) ||
        left.instanceId.localeCompare(right.instanceId) ||
        left.bindingRevision - right.bindingRevision
    );
}

/** Both sides use the admission order above. Ticket renewal does not change the active binding. */
export function sameConnectorBindings(
  active: readonly ConnectorBindingIdentity[],
  incoming: readonly ConnectorBindingIdentity[] = []
): boolean {
  return (
    active.length === incoming.length &&
    active.every((item, index) => {
      const next = incoming[index]!;
      return (
        item.packageId === next.packageId &&
        item.version === next.version &&
        item.instanceId === next.instanceId &&
        item.bindingRevision === next.bindingRevision
      );
    })
  );
}

export function releaseConnectorReferences(references: readonly ConnectorVersionReference[]): void {
  void Promise.allSettled(references.map((reference) => reference.release()));
}
