import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { ConnectorManifest, ConnectorPackage } from '@myagentroam/protocol';

interface PackagedConnector {
  readonly manifest: ConnectorManifest;
  readonly descriptor: ConnectorPackage;
}

const metadataPath = fileURLToPath(new URL('./artifacts/catalog.json', import.meta.url));
const artifactDirectory = fileURLToPath(new URL('./artifacts/', import.meta.url));
const packaged = JSON.parse(readFileSync(metadataPath, 'utf8')) as readonly PackagedConnector[];

export function listBuiltInConnectorManifests(): readonly ConnectorManifest[] {
  return packaged.map(({ manifest }) => manifest);
}

export function listBuiltInConnectorPackages(): readonly ConnectorPackage[] {
  return packaged.map(({ descriptor }) => descriptor);
}

/** Returns trusted metadata and exact canonical archive bytes; it never imports package code. */
export function getBuiltInConnectorPackage(
  id: string,
  version: string
): { readonly manifest: ConnectorManifest; readonly archive: Uint8Array } | undefined {
  const item = packaged.find(
    ({ descriptor }) => descriptor.id === id && descriptor.version === version
  );
  if (item === undefined) return undefined;
  const path = resolve(artifactDirectory, id, `${version}.json`);
  return { manifest: item.manifest, archive: readFileSync(path) };
}

export type { ConnectorManifest, ConnectorPackage } from '@myagentroam/protocol';
