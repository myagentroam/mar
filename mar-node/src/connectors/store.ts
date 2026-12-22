import { HOST_CATALOG_SKILL_MAX_BYTES } from '@myagentroam/agent/host';
import { CORE_SCHEMA, dump, load } from 'js-yaml';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  connectorArchiveSchema,
  connectorManifestSchema,
  connectorPackageSchema,
  type ConnectorManifest,
  type ConnectorPackage
} from '@myagentroam/protocol';

const INSTALL_RECORD = '.connector-install.json';
const ACTIVE_VERSIONS = 'active.json';
const activeLabelSchema = connectorPackageSchema.pick({ version: true, contentHash: true });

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

/** Owns immutable installs and pins by archive digest. A version label can be republished. */
export class ConnectorStore {
  private readonly versions = new Map<string, StoredConnectorVersion>();
  private readonly references = new Map<string, number>();
  private readonly pendingRemoval = new Map<string, string>();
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
        try {
          await this.loadInstall(packageId, safeSegment(versionName));
        } catch {
          // An unreadable install must not block startup. Catalog lookup retries it on demand.
        }
      }
    }
    this.initialized = true;
  }

  /** A scan can miss a package or its parent. Probe only the requested digest before downloading. */
  async findInstalled(pkg: ConnectorPackage): Promise<StoredConnectorVersion | undefined> {
    const cached = this.get(pkg.contentHash);
    if (cached) return cached;
    const installed = await this.probeInstall(pkg);
    return installed === 'incomplete' ? undefined : installed;
  }

  private async probeInstall(
    pkg: ConnectorPackage
  ): Promise<StoredConnectorVersion | 'incomplete' | undefined> {
    const packageId = safeSegment(pkg.id);
    const version = installName(pkg);
    const directory = path.join(this.root, packageId, version);
    if (!(await installDirectoryExists(directory))) return undefined;
    return (await this.loadInstall(packageId, version)) ?? 'incomplete';
  }

  private async loadInstall(
    packageId: string,
    version: string
  ): Promise<StoredConnectorVersion | undefined> {
    const directory = path.join(this.root, packageId, version);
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
        (version !== safeSegment(record.package.version) && version !== installName(record.package))
      )
        throw new Error('CONNECTOR_INSTALL_RECORD_INVALID');
      for (const file of requiredFiles(manifest)) {
        if (!(await stat(path.join(directory, file))).isFile())
          throw new Error('CONNECTOR_MANIFEST_FILE_MISSING');
      }
      const stored = {
        package: record.package,
        manifest,
        directory,
        installedAt: record.installedAt
      };
      return this.register(stored);
    } catch (error) {
      // Propagate transient I/O to the sync loop: neither download nor replace an unreadable install.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') throw error;
      return undefined;
    }
  }

  /** A retained directory may belong to a pending run or a rolled-back release. */
  async readActive(): Promise<ConnectorPackage[] | undefined> {
    this.assertInitialized();
    const active: ConnectorPackage[] = [];
    try {
      const index = JSON.parse(await readFile(path.join(this.root, ACTIVE_VERSIONS), 'utf8'));
      for (const [id, entry] of Object.entries(index)) {
        // Older indexes only stored the hash. In that case the manifest supplies the label.
        if (typeof entry === 'string') {
          const stored = this.get(entry);
          if (stored?.package.id === id) active.push(stored.package);
          continue;
        }
        const label = activeLabelSchema.safeParse(entry);
        if (!label.success) continue;
        const stored = this.get(label.data.contentHash);
        if (stored?.package.id === id)
          active.push({ ...stored.package, version: label.data.version });
      }
    } catch (error) {
      // A missing index has no dependencies. An unreadable one may still be recoverable.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    return active;
  }

  async writeActive(packages: Iterable<ConnectorPackage>): Promise<void> {
    const index = Object.fromEntries(
      Array.from(packages, ({ id, version, contentHash }) => [id, { version, contentHash }])
    );
    const temporary = path.join(this.root, `.active-${randomUUID()}`);
    try {
      await openWriteExclusive(temporary, JSON.stringify(index));
      await rename(temporary, path.join(this.root, ACTIVE_VERSIONS));
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  get(contentHash: string): StoredConnectorVersion | undefined {
    this.assertInitialized();
    return this.versions.get(contentHash);
  }

  /** A stale startup cache must not select a package after an unsuccessful replacement. */
  async invalidateActive(): Promise<void> {
    await rm(path.join(this.root, ACTIVE_VERSIONS), { force: true });
  }

  acquire(pkg: ConnectorPackage): ConnectorVersionReference {
    const key = pkg.contentHash;
    this.assertInitialized();
    const stored = this.versions.get(key);
    if (stored?.package.id !== pkg.id) throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
    this.references.set(key, (this.references.get(key) ?? 0) + 1);
    let released = false;
    return {
      ...stored,
      package: pkg,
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
    const key = descriptor.contentHash;
    const existing = this.versions.get(key);
    if (existing) return existing;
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
      manifest.configVersion !== descriptor.configVersion ||
      manifest.runtimeApiVersion !== descriptor.runtimeApiVersion
    )
      throw new Error('CONNECTOR_MANIFEST_MISMATCH');
    for (const file of requiredFiles(manifest)) {
      if (!files.has(file)) throw new Error('CONNECTOR_MANIFEST_FILE_MISSING');
    }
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
    const target = path.join(packageDirectory, installName(descriptor));
    await mkdir(packageDirectory, { recursive: true, mode: 0o700 });
    const temporary = path.join(packageDirectory, `.install-${randomUUID()}`);
    await mkdir(temporary, { mode: 0o700 });
    try {
      for (const [relativePath, content] of files) {
        const destination = path.join(temporary, ...relativePath.split('/'));
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        const handle = await open(destination, 'wx', 0o600);
        try {
          await handle.writeFile(content);
        } finally {
          await handle.close();
        }
      }
      const installedAt = Date.now();
      // The immutable install records the manifest version. Distribution labels live in the active index.
      const pkg = { ...descriptor, version: manifest.version };
      const record: ConnectorInstallRecord = { apiVersion: 1, package: pkg, installedAt };
      await openWriteExclusive(path.join(temporary, INSTALL_RECORD), JSON.stringify(record));
      // A download can outlive a storage fault. Never delete based on a pre-download observation.
      const current = await this.probeInstall(descriptor);
      if (current === 'incomplete') await rm(target, { recursive: true, force: true });
      else if (current) {
        await rm(temporary, { recursive: true, force: true });
        return current;
      }
      await rename(temporary, target);
      const stored = { package: pkg, manifest, directory: target, installedAt };
      return this.register(stored);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      const concurrent = this.versions.get(key);
      if (concurrent) return concurrent;
      throw error;
    }
  }

  private register(stored: StoredConnectorVersion): StoredConnectorVersion {
    const key = stored.package.contentHash;
    this.pendingRemoval.delete(key);
    this.versions.set(key, stored);
    return stored;
  }

  async remove(key: string): Promise<boolean> {
    this.assertInitialized();
    if (this.references.has(key)) return false;
    const directory = this.versions.get(key)?.directory ?? this.pendingRemoval.get(key);
    if (!directory) return false;
    // Recursive removal can fail after deleting required files. Only the path is safe to retry.
    this.versions.delete(key);
    this.pendingRemoval.set(key, directory);
    // Invalidate the install before removing even unlisted dependencies. If this fails, stop here.
    if (await installDirectoryExists(directory)) {
      await rm(path.join(directory, INSTALL_RECORD), { force: true });
      await rm(directory, { recursive: true, force: true });
    }
    this.pendingRemoval.delete(key);
    return true;
  }

  /** The single sync loop owns installs and cleanup. Releases only drop their pins. */
  async removeExpired(retain: ReadonlySet<string>): Promise<number> {
    this.assertInitialized();
    let failures = 0;
    for (const key of [...this.pendingRemoval.keys(), ...this.versions.keys()]) {
      if (retain.has(key)) continue;
      try {
        await this.remove(key);
      } catch {
        failures++;
      }
    }
    return failures;
  }

  list(): readonly StoredConnectorVersion[] {
    this.assertInitialized();
    return [...this.versions.values()];
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new Error('CONNECTOR_STORE_NOT_INITIALIZED');
  }
}

// The prefix keeps new directories distinct from legacy version names (max 64 chars).
function installName(pkg: ConnectorPackage): string {
  return 'sha256-' + safeSegment(pkg.contentHash);
}

async function installDirectoryExists(directory: string): Promise<boolean> {
  try {
    // Match the startup scan: neither directory may redirect reads, replacement or cleanup.
    if (
      !(await lstat(path.dirname(directory))).isDirectory() ||
      !(await lstat(directory)).isDirectory()
    )
      throw new Error('CONNECTOR_INSTALL_RECORD_INVALID');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return true;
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

function requiredFiles(manifest: ConnectorManifest): string[] {
  return [
    ...(manifest.setup ? ['SKILL.md'] : []),
    ...(manifest.entry === undefined ? [] : [manifest.entry]),
    ...(manifest.scripts ?? []).map((script) => script.file),
    ...(manifest.skills ?? []).map((skill) => `skills/${skill.name}/SKILL.md`)
  ].map(safeArchivePath);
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
