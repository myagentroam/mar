import { lockMysqlUsers } from './mysql-reference-store.js';
import {
  connectorManifestSchema,
  connectorPackageSchema,
  imageGenerationUrlSchema,
  modelSocks5UrlSchema,
  type ConnectorPackage
} from '@myagentroam/protocol';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import type {
  ConnectorCreate as ConnectorCreateInput,
  ConnectorField,
  ConnectorInstance,
  ConnectorManifest,
  ConnectorOverride,
  ConnectorOverrideInput,
  ConnectorPatch as ConnectorPatchInput,
  ConnectorScene,
  ConnectorTarget,
  ConnectorTemplate,
  ImageGenerationModel,
  ResourceOwnership
} from '@myagentroam/protocol';

export type ConnectorCredentialType = NonNullable<ConnectorManifest['credentials']>[string]['type'];
export type ConnectorOverrideMode = ConnectorOverride['mode'];
export type ConnectorOverrideSource = ConnectorOverride['source'];

export interface ConnectorBindingSelection {
  readonly name: string;
  readonly type: ConnectorCredentialType;
  readonly credentialId?: string;
}

export interface ConnectorSelection {
  readonly descriptor?: ConnectorPackage;
  readonly packageId: string;
  readonly version: string;
  readonly configVersion: number;
  readonly instanceId: string;
  readonly bindingRevision: number;
  readonly config: Readonly<Record<string, string | boolean>>;
  readonly scenes: readonly ConnectorScene[];
  readonly bindings: readonly ConnectorBindingSelection[];
}

export interface ConnectorExecutionScope extends ConnectorTarget {
  readonly userId: number;
  readonly scene: ConnectorScene;
  readonly conversationId?: string;
  readonly templateId?: string;
}

export interface ConnectorAccessPolicy {
  canManageInstance(
    actorUserId: number,
    instanceId: string,
    ownership: ResourceOwnership
  ): Promise<boolean>;
  canUseInstance(
    userId: number,
    instanceId: string,
    ownership: ResourceOwnership
  ): Promise<boolean>;
  assertOwnershipSelection(actorUserId: number, ownership: ResourceOwnership): Promise<void>;
  assertTargetAccess(
    scope: ConnectorExecutionScope,
    instanceId: string,
    ownership: ResourceOwnership
  ): Promise<void>;
  canManageTarget(actorUserId: number, target: ConnectorTarget): Promise<boolean>;
  isPersonalTarget(userId: number, target: ConnectorTarget): Promise<boolean>;
  /** Lock the target and require personal ownership of both levels for personal overrides. */
  lockOverrideTarget(
    connection: PoolConnection,
    actorUserId: number,
    target: ConnectorTarget,
    ownership: ResourceOwnership
  ): Promise<void>;
  lockConnectorCredentialDocument(connection: PoolConnection): Promise<void>;
  assertCodexBinding(
    actorUserId: number,
    credentialId: string,
    ownership: ResourceOwnership,
    connection: PoolConnection,
    instanceId?: string
  ): Promise<void>;
  lockOwnership(connection: PoolConnection, ownership: ResourceOwnership): Promise<void>;
  cleanupInstance(connection: PoolConnection, instanceId: string): Promise<void>;
}

export interface ConnectorConfigurationServiceOptions {
  readonly catalog: readonly ConnectorManifest[] | (() => readonly ConnectorManifest[]);
  readonly access: ConnectorAccessPolicy;
  readonly credentials?: {
    type?(credentialId: string): Promise<string>;
    assertUserInScope?(userId: number, credentialId: string): Promise<void>;
    status?(credentialId: string): Promise<'ACTIVE' | 'DEGRADED' | 'REAUTH_REQUIRED'>;
  };
  readonly packageStatus?: (
    nodeId: string,
    packageId: string,
    descriptor?: ConnectorPackage
  ) => Pick<ConnectorOverride, 'syncStatus' | 'targetVersion' | 'installedVersion'>;
  readonly now?: () => number;
  readonly id?: () => string;
}

interface StoredConnector extends ConnectorInstance {
  readonly upload?: {
    sourceId: string;
    manifest: ConnectorManifest;
    descriptor: ConnectorPackage;
    trusted: boolean;
  };
  readonly name: string;
  readonly bindingRevision: number;
  readonly createdBy: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Owns connector configuration, target overrides, source selection and scoped binding reads. */
export class ConnectorConfigurationService {
  readonly #now: () => number;
  readonly #id: () => string;

  constructor(
    private readonly database: { readonly raw: Pool },
    private readonly options: ConnectorConfigurationServiceOptions
  ) {
    this.#now = options.now ?? Date.now;
    this.#id = options.id ?? randomUUID;
  }

  getCatalog(): ConnectorTemplate[] {
    return this.manifests().map(connectorTemplateFromManifest);
  }

  async getInstances(actorUserId: number): Promise<ConnectorInstance[]> {
    const instances = await this.#storedForUser(actorUserId);
    return (
      await Promise.all(
        instances.map(async (item) =>
          (await this.options.access.canManageInstance(actorUserId, item.id, item.ownership))
            ? this.#publicInstance(item)
            : null
        )
      )
    ).filter((item): item is ConnectorInstance => item !== null);
  }

  async getInstance(actorUserId: number, instanceId: string): Promise<ConnectorInstance> {
    const instance = await this.#byId(instanceId);
    if (
      !instance ||
      !(await this.options.access.canManageInstance(actorUserId, instanceId, instance.ownership))
    )
      throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');
    return this.#publicInstance(instance);
  }

  async create(
    actorUserId: number,
    input: ConnectorCreateInput & { readonly ownership: ResourceOwnership }
  ): Promise<ConnectorInstance> {
    const manifest = this.#manifest(input.packageId, input.configVersion);
    const ownership = parseOwnership(input.ownership);
    await this.options.access.assertOwnershipSelection(actorUserId, ownership);
    const config = validateConfig(manifest, input.config);
    const id = this.#id();
    const now = this.#now();
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      if (this.#codexCredentialId(manifest, config) !== undefined)
        await this.options.access.lockConnectorCredentialDocument(connection);
      await this.options.access.lockOwnership(connection, ownership);
      await lockMysqlUsers(connection, [
        actorUserId,
        ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null
      ]);
      await this.#validateCodex(actorUserId, ownership, manifest, config, connection);
      await connection.execute(
        `INSERT INTO mar_agent_image_models
          (id,owner_type,owner_user_id,owner_organization_id,name,package_id,config_version,config,
           enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          ownership.ownerType,
          ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null,
          ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null,
          manifest.name,
          manifest.id,
          manifest.configVersion,
          JSON.stringify(config),
          input.enabled,
          input.defaultEnabled,
          1,
          1,
          actorUserId,
          now,
          now
        ]
      );
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      if (isDuplicate(error)) throw new Error('CONNECTOR_ALREADY_CONFIGURED');
      throw error;
    } finally {
      connection.release();
    }
    return this.#publicInstance({
      id,
      name: manifest.name,
      packageId: manifest.id,
      configVersion: manifest.configVersion,
      ownership,
      revision: 1,
      bindingRevision: 1,
      enabled: input.enabled,
      defaultEnabled: input.defaultEnabled,
      config,
      configured: {},
      createdBy: actorUserId,
      createdAt: now,
      updatedAt: now
    });
  }

  async update(
    actorUserId: number,
    instanceId: string,
    input: ConnectorPatchInput
  ): Promise<ConnectorInstance> {
    const connection = await this.database.raw.getConnection();
    let updated: StoredConnector;
    try {
      await connection.beginTransaction();
      // ImageGen is the only package allowed to reference the credential document.
      // Read identity only; never merge user input with an unauthorized stored configuration.
      await this.#lockCredentialIfNeeded(connection, instanceId);
      const current = await this.#byId(instanceId, connection, true);
      if (
        !current ||
        !(await this.options.access.canManageInstance(actorUserId, instanceId, current.ownership))
      )
        throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');
      if (input.expectedRevision !== current.revision)
        throw new Error('CONNECTOR_REVISION_CONFLICT');
      const manifest = this.#requiredManifest(current);
      if (input.configVersion !== manifest.configVersion)
        throw new Error('CONNECTOR_CONFIG_INVALID');
      if (current.upload) {
        if (input.expectedVersion !== manifest.version)
          throw new Error('CONNECTOR_REVISION_CONFLICT');
        if (input.defaultEnabled) throw new Error('CONNECTOR_CONFIG_INVALID');
        if (input.trustVersion)
          await connection.execute('UPDATE connector_uploads SET trusted=1 WHERE instance_id=?', [
            instanceId
          ]);
      }
      if (
        manifest.id === 'imagegen' &&
        current.config['provider'] === 'BYTED_ARK' &&
        input.config?.['url'] !== undefined &&
        input.config['url'] !== current.config['url'] &&
        typeof input.config['apiKey'] !== 'string'
      )
        throw new Error('CONNECTOR_CONFIG_INVALID');
      const config =
        input.config === undefined && !current.upload
          ? current.config
          : validateConfig(manifest, input.config ?? {}, current.config);
      await this.#validateCodex(
        actorUserId,
        current.ownership,
        manifest,
        config,
        connection,
        instanceId
      );
      const bindingChanged =
        current.configVersion !== manifest.configVersion || !sameConfig(current.config, config);
      const now = this.#now();
      const enabled = input.enabled ?? current.enabled;
      const defaultEnabled = input.defaultEnabled ?? current.defaultEnabled;
      await connection.execute(
        `UPDATE mar_agent_image_models SET package_id=?,config_version=?,config=?,enabled=?,default_enabled=?,
          revision=revision+1,binding_revision=binding_revision+?,updated_at=? WHERE id=? AND revision=?`,
        [
          manifest.id,
          manifest.configVersion,
          JSON.stringify(config),
          enabled,
          defaultEnabled,
          bindingChanged ? 1 : 0,
          now,
          instanceId,
          current.revision
        ]
      );
      updated = {
        ...current,
        ...(current.upload && input.trustVersion
          ? { upload: { ...current.upload, trusted: true } }
          : {}),
        packageId: manifest.id,
        configVersion: manifest.configVersion,
        config,
        enabled,
        defaultEnabled,
        revision: current.revision + 1,
        bindingRevision: current.bindingRevision + (bindingChanged ? 1 : 0),
        updatedAt: now
      };
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    return this.#publicInstance(updated);
  }

  async delete(actorUserId: number, instanceId: string, expectedRevision: number) {
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      await this.#lockCredentialIfNeeded(connection, instanceId);
      const item = await this.#byId(instanceId, connection, true);
      if (
        !item ||
        !(await this.options.access.canManageInstance(actorUserId, instanceId, item.ownership))
      )
        throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');
      if (expectedRevision !== item.revision) throw new Error('CONNECTOR_REVISION_CONFLICT');
      await this.options.access.cleanupInstance(connection, instanceId);
      if (item.upload)
        await connection.execute('DELETE FROM connector_uploads WHERE instance_id=?', [instanceId]);
      await connection.execute('DELETE FROM mar_agent_image_models WHERE id=? AND revision=?', [
        instanceId,
        expectedRevision
      ]);
      await connection.commit();
      // Audit must not re-read a deleted resource or capture its configuration.
      return {
        ownership: item.ownership,
        name: item.upload?.manifest.name ?? item.name,
        enabled: item.enabled
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async #lockCredentialIfNeeded(connection: PoolConnection, id: string) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      'SELECT package_id FROM mar_agent_image_models WHERE id=?',
      [id]
    );
    if (rows[0]?.['package_id'] === 'imagegen')
      await this.options.access.lockConnectorCredentialDocument(connection);
  }

  async getOverrides(actorUserId: number, target: ConnectorTarget): Promise<ConnectorOverride[]> {
    if (!(await this.options.access.canManageTarget(actorUserId, target))) return [];
    const items = await this.#storedForUser(actorUserId, false, target);
    let personalTarget: boolean | undefined;
    const visible: Array<{
      item: StoredConnector;
      override: StoredOverride | null;
      nodeOverride: StoredOverride | null;
      enabled: boolean;
      specificity: number;
    }> = [];
    for (const item of items) {
      if (!this.#findManifest(item)) continue;
      if (item.ownership.ownerType === 'PERSONAL') {
        personalTarget ??= await this.options.access.isPersonalTarget(actorUserId, target);
        if (!personalTarget) continue;
      }
      if (!(await this.options.access.canUseInstance(actorUserId, item.id, item.ownership)))
        continue;
      const { workspaceOverride, nodeOverride } = item;
      const override = target.workspaceId ? workspaceOverride : nodeOverride;
      const requested = resolveRequestedEnabled(
        item.defaultEnabled,
        workspaceOverride,
        nodeOverride,
        !!target.workspaceId
      );
      visible.push({
        item,
        override,
        nodeOverride,
        enabled: requested.effectiveEnabled && item.enabled,
        specificity: requested.specificity
      });
    }
    const conflicts = conflictingPackageIds(
      visible
        .filter((entry) => entry.enabled)
        .map((entry) => ({
          id: entry.item.id,
          packageId: entry.item.packageId,
          specificity: entry.specificity
        }))
    );
    return visible.map(({ item, override, nodeOverride }) =>
      this.#overrideProjection(item, target, override, nodeOverride, conflicts.has(item.id))
    );
  }

  async putOverride(
    actorUserId: number,
    instanceId: string,
    target: ConnectorTarget,
    input: ConnectorOverrideInput
  ): Promise<ConnectorOverride> {
    const connection = await this.database.raw.getConnection();
    let item: StoredConnector;
    try {
      await connection.beginTransaction();
      const snapshot = await this.#byId(instanceId, connection);
      if (!snapshot) throw new Error('CONNECTOR_TARGET_FORBIDDEN');
      await this.options.access.lockOverrideTarget(
        connection,
        actorUserId,
        target,
        snapshot.ownership
      );
      const locked = await this.#byId(instanceId, connection, true);
      if (
        !locked ||
        !(await this.options.access.canUseInstance(actorUserId, instanceId, locked.ownership)) ||
        !(await this.options.access.canManageTarget(actorUserId, target))
      )
        throw new Error('CONNECTOR_TARGET_FORBIDDEN');
      if (!sameOwnership(snapshot.ownership, locked.ownership))
        throw new Error('CONNECTOR_TARGET_FORBIDDEN');
      if (locked.upload && locked.upload.manifest.version !== input.expectedVersion)
        throw new Error('CONNECTOR_REVISION_CONFLICT');
      item = locked;
      const latest = await this.#readOverride(instanceId, target, connection, true);
      if ((latest?.revision ?? null) !== input.expectedRevision)
        throw new Error('CONNECTOR_REVISION_CONFLICT');
      if (input.mode === 'INHERIT') {
        await connection.execute(
          target.workspaceId
            ? 'DELETE FROM connector_workspace_overrides WHERE instance_id=? AND node_id=? AND workspace_id=?'
            : 'DELETE FROM connector_node_overrides WHERE instance_id=? AND node_id=?',
          target.workspaceId
            ? [instanceId, target.nodeId, target.workspaceId]
            : [instanceId, target.nodeId]
        );
      } else {
        const revision = this.#id();
        if (target.workspaceId) {
          await connection.execute(
            `INSERT INTO connector_workspace_overrides(instance_id,node_id,workspace_id,mode,revision,updated_at)
             VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE mode=VALUES(mode),revision=VALUES(revision),updated_at=VALUES(updated_at)`,
            [instanceId, target.nodeId, target.workspaceId, input.mode, revision, this.#now()]
          );
        } else {
          await connection.execute(
            `INSERT INTO connector_node_overrides(instance_id,node_id,mode,revision,updated_at)
             VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE mode=VALUES(mode),revision=VALUES(revision),updated_at=VALUES(updated_at)`,
            [instanceId, target.nodeId, input.mode, revision, this.#now()]
          );
        }
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    const override = await this.#readOverride(instanceId, target);
    const nodeOverride = target.workspaceId
      ? await this.#readOverride(instanceId, { nodeId: target.nodeId })
      : null;
    return this.#overrideProjection(item, target, override, nodeOverride);
  }

  async selectForExecution(scope: ConnectorExecutionScope): Promise<ConnectorSelection[]> {
    const candidates: Array<{ item: StoredConnector; specificity: number }> = [];
    const target = scope.scene === 'HOSTED' ? undefined : scope;
    let personalTarget: boolean | undefined;
    for (const item of await this.#storedForUser(scope.userId, true, target)) {
      if (!item.enabled) continue;
      if (!(await this.options.access.canUseInstance(scope.userId, item.id, item.ownership)))
        continue;
      const manifest = this.#findManifest(item);
      if (!manifest?.scenes.includes(scope.scene) || item.upload?.trusted === false) continue;
      if (item.ownership.ownerType === 'PERSONAL' && manifest.scripts?.length) {
        personalTarget ??= await this.options.access.isPersonalTarget(scope.userId, scope);
        if (!personalTarget) continue;
      }
      const chosen = resolveRequestedEnabled(
        item.defaultEnabled,
        item.workspaceOverride,
        item.nodeOverride,
        !!target?.workspaceId
      );
      if (!chosen.effectiveEnabled) continue;
      candidates.push({ item, specificity: chosen.specificity });
    }
    const byPackage = new Map<string, typeof candidates>();
    for (const candidate of candidates)
      byPackage.set(candidate.item.packageId, [
        ...(byPackage.get(candidate.item.packageId) ?? []),
        candidate
      ]);
    const selected: ConnectorSelection[] = [];
    for (const [packageId, packageCandidates] of byPackage) {
      const highest = Math.max(...packageCandidates.map((candidate) => candidate.specificity));
      const best = packageCandidates.filter((candidate) => candidate.specificity === highest);
      if (hasSpecificityTie(packageCandidates)) continue; // Same-layer eligible source conflict: fail closed for this package.
      const { item } = best[0]!;
      const manifest = this.#requiredManifest(item);
      if (!hasUsableRuntimeConfiguration(manifest, item.config)) continue;
      const codexCredentialId = this.#codexCredentialId(manifest, item.config);
      if (
        codexCredentialId !== undefined &&
        !(await this.#codexUsable(scope.userId, codexCredentialId))
      )
        continue;
      const fields = activeFields(manifest, item.config);
      const config = Object.fromEntries(
        Object.entries(item.config).filter(
          ([key, value]) =>
            fields.has(key) &&
            !fieldFor(manifest, key, item.config)?.writeOnly &&
            !Object.values(manifest.credentials ?? {}).some(
              (binding) => binding.field === key && binding.type !== 'CODEX_OAUTH'
            ) &&
            (typeof value === 'string' || typeof value === 'boolean')
        )
      );
      selected.push({
        ...(item.upload ? { descriptor: item.upload.descriptor } : {}),
        packageId,
        version: manifest.version,
        configVersion: manifest.configVersion,
        instanceId: item.id,
        bindingRevision: item.bindingRevision,
        config,
        scenes: manifest.scenes,
        bindings: this.#bindings(manifest, item.config)
      });
    }
    return selected;
  }

  async resolveCredentialBinding(
    input: ConnectorExecutionScope & {
      readonly instanceId: string;
      readonly bindingRevision: number;
      readonly name: string;
      readonly type: 'API_KEY' | 'SOCKS5_URL';
      readonly credentialId?: string;
      readonly packageVersion?: string;
    }
  ): Promise<{ type: 'API_KEY' | 'SOCKS5_URL'; value: string }> {
    const item = await this.#authorizedCurrent(input);
    const manifest = this.#requiredManifest(item);
    if (item.upload && (!item.upload.trusted || manifest.version !== input.packageVersion))
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const binding = manifest.credentials?.[input.name];
    if (
      !binding ||
      binding.type !== input.type ||
      !activeFields(manifest, item.config).has(binding.field)
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const value = item.config[binding.field];
    if (typeof value !== 'string' || value.length === 0)
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    return { type: input.type, value };
  }

  async assertCredentialBindingCurrent(
    input: ConnectorExecutionScope & {
      readonly instanceId: string;
      readonly bindingRevision: number;
      readonly name: string;
      readonly type: ConnectorCredentialType;
      readonly credentialId?: string;
    }
  ): Promise<void> {
    const item = await this.#authorizedCurrent(input);
    const binding = this.#requiredManifest(item).credentials?.[input.name];
    if (
      !binding ||
      binding.type !== input.type ||
      !activeFields(this.#requiredManifest(item), item.config).has(binding.field)
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    if (input.type === 'CODEX_OAUTH') {
      const currentId = item.config[binding.field];
      if (typeof currentId !== 'string' || currentId !== input.credentialId)
        throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
      if (!(await this.#codexUsable(input.userId, currentId)))
        throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    }
  }

  /** Compatibility projection for pre-connector Nodes; only this legacy path returns static credentials. */
  async forLegacyExecution(
    scope: ConnectorExecutionScope,
    supportsOpenAiImages: boolean,
    supportsSocks5Proxy = false
  ): Promise<ImageGenerationModel | null> {
    const selected = (await this.selectForExecution(scope)).find(
      (item) => item.packageId === 'imagegen'
    );
    if (!selected) return null;
    const item = await this.#byId(selected.instanceId);
    if (!item || item.bindingRevision !== selected.bindingRevision)
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const config = item.config;
    if (config['provider'] === 'BYTED_ARK') {
      if (
        typeof config['url'] !== 'string' ||
        typeof config['apiKey'] !== 'string' ||
        typeof config['socks5Url'] === 'string'
      )
        return null;
      return legacyImageModel(item, 'BYTED_ARK', config);
    }
    if (config['authType'] === 'API_KEY') {
      if (
        !supportsOpenAiImages ||
        typeof config['apiKey'] !== 'string' ||
        (typeof config['socks5Url'] === 'string' && !supportsSocks5Proxy)
      )
        return null;
      return legacyImageModel(item, 'OPENAI', config);
    }
    if (config['authType'] !== 'CODEX_OAUTH') return null;
    const credentialId = config['credentialId'];
    if (typeof credentialId !== 'string') return null;
    // selectForExecution has already checked current user scope and credential status.
    return legacyImageModel(item, 'OPENAI', config);
  }

  async #authorizedCurrent(
    input: ConnectorExecutionScope & { instanceId: string; bindingRevision: number }
  ): Promise<StoredConnector> {
    const item = await this.#byId(input.instanceId);
    if (
      !item ||
      !item.enabled ||
      item.bindingRevision !== input.bindingRevision ||
      !(await this.options.access.canUseInstance(input.userId, item.id, item.ownership))
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    await this.options.access.assertTargetAccess(input, item.id, item.ownership);
    const manifest = this.#requiredManifest(item);
    if (!manifest.scenes.includes(input.scene)) throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    if (
      item.ownership.ownerType === 'PERSONAL' &&
      manifest.scripts?.length &&
      !(await this.options.access.isPersonalTarget(input.userId, input))
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    return item;
  }

  #bindings(
    manifest: ConnectorManifest,
    config: Readonly<Record<string, string | boolean>>
  ): ConnectorBindingSelection[] {
    const active = activeFields(manifest, config);
    const result: ConnectorBindingSelection[] = [];
    for (const [name, binding] of Object.entries(manifest.credentials ?? {})) {
      if (!active.has(binding.field)) continue;
      if (binding.type === 'CODEX_OAUTH') {
        const credentialId = config[binding.field];
        if (typeof credentialId === 'string')
          result.push({ name, type: binding.type, credentialId });
        continue;
      }
      if (typeof config[binding.field] === 'string') result.push({ name, type: binding.type });
    }
    return result;
  }

  #overrideProjection(
    item: StoredConnector,
    target: ConnectorTarget,
    override: StoredOverride | null,
    nodeOverride: StoredOverride | null = null,
    conflict = false
  ): ConnectorOverride {
    const workspace = target.workspaceId ? override : null;
    const node = target.workspaceId ? nodeOverride : override;
    const requested = resolveRequestedEnabled(
      item.defaultEnabled,
      workspace,
      node,
      !!target.workspaceId
    );
    // A Node might already have this package for another workspace. This row describes this target only.
    const notDistributed =
      item.upload && (!item.enabled || !item.upload.trusted || !requested.effectiveEnabled);
    return {
      ...(item.upload
        ? { custom: true, name: item.upload.manifest.name, sourceId: item.upload.sourceId }
        : {}),
      instanceId: item.id,
      packageId: item.packageId,
      ownership: item.ownership,
      enabled: item.enabled,
      mode: requested.mode,
      effectiveEnabled: requested.effectiveEnabled,
      source: requested.source,
      ...(conflict ? { conflictCode: 'CONNECTOR_SOURCE_CONFLICT' as const } : {}),
      revision: override ? String(override.revision) : null,
      ...(notDistributed
        ? {
            syncStatus: 'NOT_DISTRIBUTED' as const,
            targetVersion: this.#requiredManifest(item).version
          }
        : this.options.packageStatus
          ? this.options.packageStatus(target.nodeId, item.packageId, item.upload?.descriptor)
          : { syncStatus: 'OFFLINE' as const, targetVersion: this.#requiredManifest(item).version })
    };
  }

  async #readOverride(
    instanceId: string,
    target: ConnectorTarget,
    connection: PoolConnection | Pool = this.database.raw,
    lock = false
  ): Promise<StoredOverride | null> {
    const sql = target.workspaceId
      ? `SELECT mode,revision FROM connector_workspace_overrides WHERE instance_id=? AND node_id=? AND workspace_id=?${lock ? ' FOR UPDATE' : ''}`
      : `SELECT mode,revision FROM connector_node_overrides WHERE instance_id=? AND node_id=?${lock ? ' FOR UPDATE' : ''}`;
    const [rows] = await connection.execute<RowDataPacket[]>(
      sql,
      target.workspaceId
        ? [instanceId, target.nodeId, target.workspaceId]
        : [instanceId, target.nodeId]
    );
    const row = rows[0];
    return row ? { mode: row['mode'] as 'ON' | 'OFF', revision: String(row['revision']) } : null;
  }

  // Eliminate unrelated private rows before parsing settings. Organization authorization stays with the access policy.
  async #storedForUser(userId: number, enabledOnly = false, target?: ConnectorTarget) {
    // Each target/instance pair is unique. Read both levels with the configuration in one
    // statement; instance authorization still runs separately for every candidate.
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT m.id,m.name,m.owner_type,m.owner_user_id,m.owner_organization_id,m.package_id,m.config_version,m.config,
        m.enabled,m.default_enabled,m.revision,m.binding_revision,m.created_by,m.created_at,m.updated_at,
        u.manifest,u.descriptor,u.trusted,u.source_id
        ${target ? ',n.mode AS node_mode,n.revision AS node_revision' : ''}
        ${target?.workspaceId ? ',w.mode AS workspace_mode,w.revision AS workspace_revision' : ''}
       FROM mar_agent_image_models m LEFT JOIN connector_uploads u ON u.instance_id=m.id
       ${target ? 'LEFT JOIN connector_node_overrides n ON n.instance_id=m.id AND n.node_id=?' : ''}
       ${target?.workspaceId ? 'LEFT JOIN connector_workspace_overrides w ON w.instance_id=m.id AND w.node_id=? AND w.workspace_id=?' : ''}
       WHERE ${enabledOnly ? 'm.enabled=1 AND ' : ''}(m.owner_user_id=? OR m.owner_type='ORGANIZATION')`,
      [
        ...(target ? [target.nodeId] : []),
        ...(target?.workspaceId ? [target.nodeId, target.workspaceId] : []),
        userId
      ]
    );
    return rows.map((row) => ({
      ...parseStoredConnector(row),
      nodeOverride: joinedOverride(row, 'node'),
      workspaceOverride: joinedOverride(row, 'workspace')
    }));
  }

  async #byId(
    id: string,
    connection: PoolConnection | Pool = this.database.raw,
    lock = false
  ): Promise<StoredConnector | null> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id,name,owner_type,owner_user_id,owner_organization_id,package_id,config_version,config,
        enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at, u.manifest,u.descriptor,u.trusted,u.source_id
       FROM mar_agent_image_models LEFT JOIN connector_uploads u ON u.instance_id=mar_agent_image_models.id WHERE id=?${lock ? ' FOR UPDATE' : ''}`,
      [id]
    );
    return rows[0] ? parseStoredConnector(rows[0]) : null;
  }

  #publicInstance(item: StoredConnector): ConnectorInstance {
    const manifest = this.#findManifest(item);
    if (!manifest)
      return {
        id: item.id,
        packageId: item.packageId,
        configVersion: item.configVersion,
        ownership: item.ownership,
        revision: item.revision,
        enabled: item.enabled,
        defaultEnabled: item.defaultEnabled,
        config: {},
        configured: {},
        unavailable: true
      };
    const fields = activeFields(manifest, item.config);
    const config = Object.fromEntries(
      Object.entries(item.config).filter(
        ([key, value]) =>
          fields.has(key) &&
          !fieldFor(manifest, key, item.config)?.writeOnly &&
          !Object.values(manifest.credentials ?? {}).some(
            (binding) => binding.field === key && binding.type !== 'CODEX_OAUTH'
          ) &&
          (typeof value === 'string' || typeof value === 'boolean')
      )
    );
    const configured = Object.fromEntries(
      Object.entries(manifest.credentials ?? {}).map(([name, binding]) => [
        name,
        fields.has(binding.field) &&
          typeof item.config[binding.field] === 'string' &&
          item.config[binding.field] !== ''
      ])
    );
    // Custom scripts can use an arbitrary binding name; form controls are keyed by field.
    if (item.upload)
      for (const binding of Object.values(manifest.credentials ?? {})) {
        configured[binding.field] =
          typeof item.config[binding.field] === 'string' && item.config[binding.field] !== '';
      }
    return {
      ...(item.upload
        ? { requiresTrust: !item.upload.trusted, pendingConfiguration: item.revision === 1 }
        : {}),
      id: item.id,
      packageId: item.packageId,
      configVersion: item.configVersion,
      ownership: item.ownership,
      revision: item.revision,
      enabled: item.enabled,
      defaultEnabled: item.defaultEnabled,
      config,
      configured
    };
  }

  #findManifest(item: StoredConnector) {
    const manifest = item.upload?.manifest ?? this.manifests().find((m) => m.id === item.packageId);
    return manifest?.configVersion === item.configVersion ? manifest : undefined;
  }
  #requiredManifest(item: StoredConnector) {
    const manifest = this.#findManifest(item);
    if (!manifest) throw new Error('CONNECTOR_TEMPLATE_UNAVAILABLE');
    return manifest;
  }

  #manifest(id: string, configVersion: number): ConnectorManifest {
    const found = this.manifests().find(
      (entry) => entry.id === id && entry.configVersion === configVersion
    );
    if (!found) throw new Error('CONNECTOR_TEMPLATE_UNAVAILABLE');
    return found;
  }

  private manifests(): readonly ConnectorManifest[] {
    return typeof this.options.catalog === 'function'
      ? this.options.catalog()
      : this.options.catalog;
  }

  #codexCredentialId(
    manifest: ConnectorManifest,
    config: Readonly<Record<string, string | boolean>>
  ): string | undefined {
    for (const binding of Object.values(manifest.credentials ?? {}))
      if (binding.type === 'CODEX_OAUTH' && typeof config[binding.field] === 'string')
        return config[binding.field] as string;
    return undefined;
  }

  async #codexUsable(userId: number, credentialId: string): Promise<boolean> {
    const credentials = this.options.credentials;
    if (!credentials?.type || !credentials.assertUserInScope || !credentials.status) return false;
    try {
      if ((await credentials.type(credentialId)) !== 'CODEX_OAUTH') return false;
      await credentials.assertUserInScope(userId, credentialId);
      return (await credentials.status(credentialId)) !== 'REAUTH_REQUIRED';
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'CODEX_CREDENTIAL_SCOPE_FORBIDDEN',
          'CODEX_CREDENTIAL_NOT_FOUND',
          'CODEX_CREDENTIAL_REAUTH_REQUIRED'
        ].includes(error.message)
      )
        return false;
      throw error;
    }
  }

  async #validateCodex(
    actorUserId: number,
    ownership: ResourceOwnership,
    manifest: ConnectorManifest,
    config: Readonly<Record<string, string | boolean>>,
    connection: PoolConnection,
    instanceId?: string
  ): Promise<void> {
    for (const binding of Object.values(manifest.credentials ?? {})) {
      if (binding.type !== 'CODEX_OAUTH') continue;
      const id = config[binding.field];
      if (typeof id !== 'string') continue;
      const credentials = this.options.credentials;
      if (!credentials?.type || (await credentials.type(id)) !== 'CODEX_OAUTH')
        throw new Error('CONNECTOR_CONFIG_INVALID');
      await this.options.access.assertCodexBinding(
        actorUserId,
        id,
        ownership,
        connection,
        instanceId
      );
    }
  }
}

interface StoredOverride {
  readonly mode: 'ON' | 'OFF';
  readonly revision: string;
}

function joinedOverride(row: RowDataPacket, level: 'node' | 'workspace'): StoredOverride | null {
  const mode = row[`${level}_mode`];
  return mode == null ? null : { mode, revision: String(row[`${level}_revision`]) };
}

export function connectorTemplateFromManifest(manifest: ConnectorManifest): ConnectorTemplate {
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    configVersion: manifest.configVersion,
    ...(manifest.configSchema ? { configSchema: manifest.configSchema } : {}),
    scenes: manifest.scenes,
    capabilities: [
      ...(manifest.skills?.length ? ['SKILL' as const] : []),
      ...(manifest.tools?.length ? ['TOOL' as const] : []),
      ...(manifest.scripts?.length ? ['SCRIPT' as const] : [])
    ]
  };
}

function parseStoredConnector(row: RowDataPacket): StoredConnector {
  let config: unknown;
  try {
    config = typeof row['config'] === 'string' ? JSON.parse(row['config']) : row['config'];
  } catch {
    throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
  }
  if (!isConfig(config)) throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
  const ownerType = row['owner_type'];
  const ownership: ResourceOwnership =
    ownerType === 'ORGANIZATION'
      ? { ownerType, ownerOrganizationId: Number(row['owner_organization_id']) }
      : ownerType === 'PERSONAL'
        ? { ownerType, ownerUserId: Number(row['owner_user_id']) }
        : (() => {
            throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
          })();
  const revision = Number(row['revision']);
  const bindingRevision = Number(row['binding_revision']);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !Number.isSafeInteger(bindingRevision) ||
    bindingRevision < 1
  )
    throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
  parseOwnership(ownership);
  return {
    ...(row['manifest']
      ? {
          upload: {
            sourceId: String(row['source_id']),
            manifest: connectorManifestSchema.parse(row['manifest']),
            descriptor: connectorPackageSchema.parse(row['descriptor']),
            trusted: Boolean(row['trusted'])
          }
        }
      : {}),
    id: String(row['id']),
    name: String(row['name']),
    packageId: String(row['package_id']),
    configVersion: Number(row['config_version']),
    ownership,
    revision,
    bindingRevision,
    enabled: Boolean(row['enabled']),
    defaultEnabled: Boolean(row['default_enabled']),
    config,
    configured: {},
    createdBy: Number(row['created_by']),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at'])
  };
}

function validateConfig(
  manifest: ConnectorManifest,
  input: Readonly<Record<string, string | boolean | null>>,
  previous?: Readonly<Record<string, string | boolean>>
): Record<string, string | boolean> {
  const schema = manifest.configSchema;
  if (!schema) {
    if (Object.keys(input).length) throw new Error('CONNECTOR_CONFIG_INVALID');
    return {};
  }
  const branches = schema.oneOf?.length
    ? schema.oneOf
    : [{ properties: schema.properties ?? {}, required: schema.required ?? [] }];
  const candidateBranches = branches.filter((branch) =>
    Object.entries(branch.properties).every(
      ([key, field]) =>
        field.const === undefined ||
        input[key] === field.const ||
        (input[key] === undefined && previous?.[key] === field.const)
    )
  );
  if (candidateBranches.length !== 1) throw new Error('CONNECTOR_CONFIG_INVALID');
  const branch = candidateBranches[0]!;
  const previousBranch =
    previous === undefined
      ? undefined
      : branches.find((candidate) =>
          Object.entries(candidate.properties).every(
            ([key, field]) => field.const === undefined || previous[key] === field.const
          )
        );
  const preserve =
    previous !== undefined &&
    previousBranch === branch &&
    sameFields(activeFields(manifest, previous), new Set(Object.keys(branch.properties)));
  const config: Record<string, string | boolean> = {};
  for (const [key, field] of Object.entries(branch.properties)) {
    const value = Object.hasOwn(input, key)
      ? input[key] === null
        ? undefined
        : input[key]
      : ((preserve ? previous?.[key] : undefined) ?? field.default);
    if (value === undefined) {
      if (branch.required.includes(key)) throw new Error('CONNECTOR_CONFIG_INVALID');
      continue;
    }
    if (field.type === 'string') {
      if (
        typeof value !== 'string' ||
        ((branch.required.includes(key) || field.writeOnly) && !value.trim()) ||
        (field.minLength !== undefined && value.length < field.minLength) ||
        (field.maxLength !== undefined && value.length > field.maxLength) ||
        (field.enum && !field.enum.includes(value)) ||
        (field.const && value !== field.const) ||
        (field.format === 'socks5-url' && !modelSocks5UrlSchema.safeParse(value).success) ||
        (field.format === 'ark-url' && !imageGenerationUrlSchema.safeParse(value).success)
      )
        throw new Error('CONNECTOR_CONFIG_INVALID');
    } else if (typeof value !== 'boolean') throw new Error('CONNECTOR_CONFIG_INVALID');
    config[key] = value;
  }
  if (Object.keys(input).some((key) => !Object.hasOwn(branch.properties, key)))
    throw new Error('CONNECTOR_CONFIG_INVALID');
  if (branch.required.some((key) => config[key] === undefined))
    throw new Error('CONNECTOR_CONFIG_INVALID');
  return config;
}

function activeFields(
  manifest: ConnectorManifest,
  config: Readonly<Record<string, string | boolean>>
): Set<string> {
  const branches = manifest.configSchema?.oneOf;
  if (!branches?.length) return new Set(Object.keys(manifest.configSchema?.properties ?? {}));
  const matches = branches.filter((branch) =>
    Object.entries(branch.properties).every(
      ([key, field]) => field.const === undefined || config[key] === field.const
    )
  );
  return new Set(matches.length === 1 ? Object.keys(matches[0]!.properties) : []);
}
function hasUsableRuntimeConfiguration(
  manifest: ConnectorManifest,
  config: Readonly<Record<string, string | boolean>>
): boolean {
  // A stale or incomplete persisted row is editable, but never eligible for execution.
  try {
    validateConfig(manifest, config);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECTOR_CONFIG_INVALID') return false;
    throw error;
  }
}
function fieldFor(
  manifest: ConnectorManifest,
  key: string,
  config?: Readonly<Record<string, string | boolean>>
): ConnectorField | undefined {
  const branches = manifest.configSchema?.oneOf;
  if (branches?.length && config) {
    const active = branches.filter((branch) =>
      Object.entries(branch.properties).every(
        ([field, value]) => value.const === undefined || config[field] === value.const
      )
    );
    if (active.length === 1) return active[0]!.properties[key];
  }
  return (
    branches?.find((branch) => Object.hasOwn(branch.properties, key))?.properties[key] ??
    manifest.configSchema?.properties?.[key]
  );
}
function parseOwnership(value: ResourceOwnership): ResourceOwnership {
  if (
    value.ownerType === 'PERSONAL' &&
    Number.isSafeInteger(value.ownerUserId) &&
    value.ownerUserId > 0
  )
    return value;
  if (
    value.ownerType === 'ORGANIZATION' &&
    Number.isSafeInteger(value.ownerOrganizationId) &&
    value.ownerOrganizationId > 0
  )
    return value;
  throw new Error('CONNECTOR_CONFIG_INVALID');
}
function sameOwnership(left: ResourceOwnership, right: ResourceOwnership): boolean {
  return (
    left.ownerType === right.ownerType &&
    (left.ownerType === 'PERSONAL'
      ? right.ownerType === 'PERSONAL' && left.ownerUserId === right.ownerUserId
      : right.ownerType === 'ORGANIZATION' &&
        left.ownerOrganizationId === right.ownerOrganizationId)
  );
}
function isConfig(value: unknown): value is Record<string, string | boolean> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string' || typeof item === 'boolean')
  );
}
function sameConfig(
  left: Readonly<Record<string, string | boolean>>,
  right: Readonly<Record<string, string | boolean>>
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
  );
}
function sameFields(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((field) => right.has(field));
}
function hasSpecificityTie<T extends { readonly specificity: number }>(
  items: readonly T[]
): boolean {
  if (items.length < 2) return false;
  const highest = Math.max(...items.map((item) => item.specificity));
  return items.filter((item) => item.specificity === highest).length > 1;
}
function conflictingPackageIds(
  items: readonly {
    readonly id: string;
    readonly packageId: string;
    readonly specificity: number;
  }[]
): Set<string> {
  const groups = new Map<string, typeof items>();
  for (const item of items)
    groups.set(item.packageId, [...(groups.get(item.packageId) ?? []), item]);
  const result = new Set<string>();
  for (const group of groups.values())
    if (hasSpecificityTie(group)) {
      const highest = Math.max(...group.map((item) => item.specificity));
      for (const item of group) if (item.specificity === highest) result.add(item.id);
    }
  return result;
}
function resolveRequestedEnabled(
  defaultEnabled: boolean,
  workspace: StoredOverride | null,
  node: StoredOverride | null,
  workspaceScope: boolean
): {
  mode: 'INHERIT' | 'ON' | 'OFF';
  source: ConnectorOverrideSource;
  effectiveEnabled: boolean;
  specificity: number;
} {
  const targetOverride = workspaceScope ? workspace : node;
  const effectiveOverride = targetOverride ?? (workspaceScope ? node : null);
  const source: ConnectorOverrideSource = targetOverride
    ? workspaceScope
      ? 'WORKSPACE'
      : 'NODE'
    : effectiveOverride
      ? 'NODE'
      : 'DEFAULT';
  const mode = targetOverride?.mode ?? 'INHERIT';
  return {
    mode,
    source,
    effectiveEnabled: effectiveOverride ? effectiveOverride.mode === 'ON' : defaultEnabled,
    specificity: targetOverride ? (workspaceScope ? 3 : 2) : effectiveOverride ? 2 : 1
  };
}
function legacyImageModel(
  item: StoredConnector,
  provider: 'OPENAI' | 'BYTED_ARK',
  values: Readonly<Record<string, string | boolean>>
): ImageGenerationModel {
  const base = { id: item.id, name: item.name, enabled: item.enabled, ownership: item.ownership };
  const modelId = typeof values['modelId'] === 'string' ? values['modelId'] : '';
  if (provider === 'BYTED_ARK') {
    return {
      ...base,
      provider,
      config: { modelId, url: String(values['url']), apiKey: String(values['apiKey']) }
    };
  }
  if (values['authType'] === 'CODEX_OAUTH') {
    return {
      ...base,
      provider,
      config: { authType: 'CODEX_OAUTH', credentialId: String(values['credentialId']), modelId }
    };
  }
  return {
    ...base,
    provider,
    config: {
      authType: 'API_KEY',
      modelId,
      apiKey: typeof values['apiKey'] === 'string' ? values['apiKey'] : undefined,
      ...(typeof values['socks5Url'] === 'string' ? { socks5Url: values['socks5Url'] } : {})
    }
  };
}
function isDuplicate(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY';
}
