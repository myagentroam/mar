import { HOST_CATALOG_SKILL_MAX_BYTES } from '@myagentroam/agent/host';
import { CORE_SCHEMA, dump, load } from 'js-yaml';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  connectorArchiveSchema,
  connectorManifestSchema,
  connectorPackageSchema,
  type ConnectorManifest,
  type ConnectorPackage
} from '@myagentroam/protocol';

const INSTALL_RECORD = '.connector-install.json';

interface ConnectorInstallRecord {
  readonly apiVersion: number;
  readonly package: ConnectorPackage;
  readonly installedAt: number;
}

export interface StoredConnectorVersion {
  readonly package: ConnectorPackage;
  readonly manifest: ConnectorManifest;
  readonly directory: string;
  readonly installedAt: number;
}

export interface ConnectorVersionReference extends StoredConnectorVersion {
  release(): Promise<void>;
}

/** Owns immutable, server-provided connector directories and local execution pins. */
export class ConnectorStore {
  private readonly versions = new Map<string, StoredConnectorVersion>();
  private readonly references = new Map<string, number>();
  private initialized = false;

  constructor(private readonly root: string) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const packageName of await directories(this.root)) {
      let packageId: string;
      try {
        packageId = safeSegment(packageName);
      } catch {
        continue;
      }
      const packageDirectory = path.join(this.root, packageId);
      for (const versionName of await directories(packageDirectory)) {
        let version: string;
        try {
          version = safeSegment(versionName);
        } catch {
          continue;
        }
        const directory = path.join(packageDirectory, version);
        try {
          const record = parseInstallRecord(
            JSON.parse(await readFile(path.join(directory, INSTALL_RECORD), 'utf8'))
          );
          const manifest = connectorManifestSchema.parse(
            JSON.parse(await readFile(path.join(directory, 'connector.json'), 'utf8'))
          );
          if (
            manifest.id !== record.package.id ||
            manifest.version !== record.package.version ||
            packageId !== safeSegment(record.package.id) ||
            version !== safeSegment(record.package.version)
          )
            continue;
          this.versions.set(versionKey(record.package.id, record.package.version), {
            package: record.package,
            manifest,
            directory,
            installedAt: record.installedAt
          });
        } catch {
          // Incomplete or malformed installs are not available to execution.
        }
      }
    }
    this.initialized = true;
  }

  get(packageId: string, version: string): StoredConnectorVersion | undefined {
    this.assertInitialized();
    return this.versions.get(versionKey(packageId, version));
  }

  acquire(packageId: string, version: string): ConnectorVersionReference {
    this.assertInitialized();
    const key = versionKey(packageId, version);
    const stored = this.versions.get(key);
    if (!stored) throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
    this.references.set(key, (this.references.get(key) ?? 0) + 1);
    let released = false;
    return {
      ...stored,
      release: async () => {
        if (released) return;
        released = true;
        const count = this.references.get(key) ?? 0;
        if (count <= 1) this.references.delete(key);
        else this.references.set(key, count - 1);
      }
    };
  }

  async install(
    descriptor: ConnectorPackage,
    archiveBytes: Uint8Array
  ): Promise<StoredConnectorVersion> {
    this.assertInitialized();
    const key = versionKey(descriptor.id, descriptor.version);
    const existing = this.versions.get(key);
    if (existing) {
      if (existing.package.contentHash !== descriptor.contentHash)
        throw new Error('CONNECTOR_CONTENT_CONFLICT');
      return existing;
    }
    if (archiveBytes.byteLength !== descriptor.size) throw new Error('CONNECTOR_ARCHIVE_INVALID');
    const actualHash = createHash('sha256').update(archiveBytes).digest('hex');
    if (actualHash !== descriptor.contentHash) throw new Error('CONNECTOR_CONTENT_HASH_MISMATCH');

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(archiveBytes).toString('utf8'));
    } catch {
      throw new Error('CONNECTOR_ARCHIVE_INVALID');
    }
    const archive = connectorArchiveSchema.parse(parsed);
    const files = new Map<string, Buffer>();
    for (const file of archive.files) {
      const relativePath = safeArchivePath(file.path);
      if (files.has(relativePath)) throw new Error('CONNECTOR_ARCHIVE_INVALID');
      let decoded: Buffer;
      try {
        decoded = Buffer.from(file.content, 'base64');
      } catch {
        throw new Error('CONNECTOR_ARCHIVE_INVALID');
      }
      if (decoded.toString('base64') !== file.content) throw new Error('CONNECTOR_ARCHIVE_INVALID');
      files.set(relativePath, decoded);
    }
    const manifestBytes = files.get('connector.json');
    if (!manifestBytes) throw new Error('CONNECTOR_MANIFEST_INVALID');
    let manifest: ConnectorManifest;
    try {
      manifest = connectorManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
    } catch {
      throw new Error('CONNECTOR_MANIFEST_INVALID');
    }
    if (
      manifest.id !== descriptor.id ||
      manifest.version !== descriptor.version ||
      manifest.configVersion !== descriptor.configVersion ||
      manifest.runtimeApiVersion !== descriptor.runtimeApiVersion
    )
      throw new Error('CONNECTOR_MANIFEST_MISMATCH');
    validateManifestFiles(manifest, files);
    // Normalize the verified install copy, never the archive, directory or resource references.
    for (const skill of manifest.skills ?? []) {
      const file = `skills/${skill.name}/SKILL.md`;
      const installed = installedSkill(
        files.get(file)!,
        connectorSkillName(manifest.sourceId ?? manifest.id, skill.name)
      );
      // Re-encoding YAML can expand metadata. Never publish a version with unreadable guidance.
      if (installed.length > HOST_CATALOG_SKILL_MAX_BYTES)
        throw new Error('CONNECTOR_MANIFEST_INVALID');
      files.set(file, installed);
    }

    const packageDirectory = path.join(this.root, safeSegment(descriptor.id));
    const target = path.join(packageDirectory, safeSegment(descriptor.version));
    await mkdir(packageDirectory, { recursive: true, mode: 0o700 });
    const temporary = path.join(packageDirectory, `.install-${randomUUID()}`);
    await mkdir(temporary, { mode: 0o700 });
    try {
      for (const [relativePath, content] of files) {
        const destination = path.join(temporary, ...relativePath.split('/'));
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        const executable = manifest.scripts?.some((script) => script.file === relativePath);
        const handle = await open(destination, 'wx', executable ? 0o700 : 0o600);
        try {
          await handle.writeFile(content);
        } finally {
          await handle.close();
        }
      }
      const installedAt = Date.now();
      const record: ConnectorInstallRecord = { apiVersion: 1, package: descriptor, installedAt };
      await openWriteExclusive(path.join(temporary, INSTALL_RECORD), JSON.stringify(record));
      // A target that appeared concurrently is never replaced; the caller may retry against it.
      await rename(temporary, target);
      const stored = { package: descriptor, manifest, directory: target, installedAt };
      this.versions.set(key, stored);
      return stored;
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const concurrent = this.versions.get(key);
        if (concurrent?.package.contentHash === descriptor.contentHash) return concurrent;
        throw new Error('CONNECTOR_CONTENT_CONFLICT');
      }
      throw error;
    }
  }

  async remove(packageId: string, version: string): Promise<boolean> {
    this.assertInitialized();
    const key = versionKey(packageId, version);
    const stored = this.versions.get(key);
    if (!stored || (this.references.get(key) ?? 0) !== 0) return false;
    this.versions.delete(key);
    try {
      await rm(stored.directory, { recursive: true, force: true });
    } catch (error) {
      this.versions.set(key, stored);
      throw error;
    }
    return true;
  }

  async removeExpired(retain: ReadonlySet<string>): Promise<void> {
    this.assertInitialized();
    for (const [key, stored] of this.versions) {
      if (!retain.has(key) && (this.references.get(key) ?? 0) === 0)
        await this.remove(stored.package.id, stored.package.version);
    }
  }

  list(): readonly StoredConnectorVersion[] {
    this.assertInitialized();
    return [...this.versions.values()];
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new Error('CONNECTOR_STORE_NOT_INITIALIZED');
  }
}

export function connectorVersionKey(packageId: string, version: string): string {
  return versionKey(packageId, version);
}

async function directories(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function openWriteExclusive(file: string, content: string): Promise<void> {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}

function parseInstallRecord(value: unknown): ConnectorInstallRecord {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>)['apiVersion'] !== 1 ||
    typeof (value as Record<string, unknown>)['installedAt'] !== 'number'
  )
    throw new Error('CONNECTOR_INSTALL_RECORD_INVALID');
  const record = value as Record<string, unknown>;
  return {
    apiVersion: 1,
    package: connectorPackageSchema.parse(record['package']),
    installedAt: record['installedAt'] as number
  };
}

/** Public Skill ID. Keep the source and original folder as separate metadata, never parse this ID. */
export function connectorSkillName(sourceId: string, directory: string) {
  return 'cr-' + sourceId + '-' + directory;
}

function installedSkill(bytes: Buffer, name: string): Buffer {
  const text = bytes.toString('utf8');
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/u.exec(text);
  if (!header) return Buffer.from(`---\nname: ${name}\n---\n` + text);
  let metadata: unknown;
  try {
    metadata = load(header[1]!, { schema: CORE_SCHEMA });
  } catch {
    throw new Error('CONNECTOR_MANIFEST_INVALID');
  }
  if (
    metadata !== undefined &&
    (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata))
  )
    throw new Error('CONNECTOR_MANIFEST_INVALID');
  const normalized = dump({ ...metadata, name }, { schema: CORE_SCHEMA, lineWidth: -1 });
  return Buffer.from('---\n' + normalized + '---' + text.slice(header[0].length));
}

function validateManifestFiles(
  manifest: ConnectorManifest,
  files: ReadonlyMap<string, Buffer>
): void {
  const required = [
    ...(manifest.setup ? ['SKILL.md'] : []),
    ...(manifest.entry === undefined ? [] : [manifest.entry]),
    ...(manifest.scripts ?? []).map((script) => script.file),
    ...(manifest.skills ?? []).map((skill) => `skills/${skill.name}/SKILL.md`)
  ];
  for (const file of required) {
    if (!files.has(safeArchivePath(file))) throw new Error('CONNECTOR_MANIFEST_FILE_MISSING');
  }
}

function safeArchivePath(value: string): string {
  if (
    value.length === 0 ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/u.test(value)
  )
    throw new Error('CONNECTOR_ARCHIVE_PATH_INVALID');
  const parts = value.split('/');
  if (
    parts.some(
      (part) =>
        part.length === 0 ||
        part === '.' ||
        part === '..' ||
        part.includes(':') ||
        /[. ]$/u.test(part) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part)
    )
  )
    throw new Error('CONNECTOR_ARCHIVE_PATH_INVALID');
  return parts.join('/');
}

function safeSegment(value: string): string {
  if (!/^[A-Za-z0-9._+-]+$/u.test(value) || value === '.' || value === '..')
    throw new Error('CONNECTOR_ID_INVALID');
  return value;
}

function versionKey(packageId: string, version: string): string {
  return `${packageId}\0${version}`;
}
