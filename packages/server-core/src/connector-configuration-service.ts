import { lockMysqlUsers } from './mysql-reference-store.js';
import {
  connectorManifestSchema,
  connectorSceneSchema,
  connectorPackageSchema,
  modelSocks5UrlSchema,
  type ConnectorPackage
} from '@myagentroam/protocol';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import type {
  ConnectorCreate as ConnectorCreateInput,
  ConnectorConnectionDetails,
  ConnectorField,
  ConnectorInstance,
  ConnectorManifest,
  ConnectorOverride,
  ConnectorOverrideInput,
  ConnectorPatch as ConnectorPatchInput,
  ConnectorScene,
  ConnectorTarget,
  ConnectorTemplate,
  ResourceOwnership
} from '@myagentroam/protocol';
import type { NetworkProxyResolver } from './network-proxy-service.js';

export type ConnectorCredentialType = NonNullable<ConnectorManifest['credentials']>[string]['type'];
export type ConnectorOverrideMode = ConnectorOverride['mode'];
export type ConnectorOverrideSource = ConnectorOverride['source'];

export interface ConnectorBindingSelection {
  readonly name: string;
  readonly type: ConnectorCredentialType;
  readonly credentialId?: string;
}

interface NetworkProxyBinding {
  readonly networkProxyId: string;
}
type StoredConnectorValue = string | boolean | NetworkProxyBinding;
type StoredConnectorConfig = Record<string, StoredConnectorValue>;

export interface ConnectorSelection {
  readonly displayName?: string;
  readonly sourceId?: string;
  readonly descriptor?: ConnectorPackage;
  readonly packageId: string;
  readonly version: string;
  readonly configVersion: number;
  readonly instanceId: string;
  readonly bindingRevision: number;
  readonly config: Readonly<Record<string, string | boolean>>;
  readonly bindings: readonly ConnectorBindingSelection[];
}

export interface ConnectorExecutionScope extends ConnectorTarget {
  readonly userId: number;
  readonly scene: ConnectorScene;
  readonly conversationId?: string;
  readonly templateId?: string;
}

export interface ConnectorAccessPolicy {
  /** SQL relation of authorized (instance_id, workspace_id) pairs for one Node parameter.
   * A null workspace_id denotes Node-wide access. Keep grants and overrides in one snapshot. */
  distributionTargets(): Promise<string>;
  /** Strict ancestors of already authorized organization owners, from one tree snapshot. */
  organizationAncestors(ids: readonly number[]): Promise<ReadonlyMap<number, ReadonlySet<number>>>;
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
  readonly networkProxies?: Pick<NetworkProxyResolver, 'resolve' | 'describe' | 'assertBinding'>;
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

interface StoredConnector extends Omit<ConnectorInstance, 'config'> {
  readonly upload?: {
    sourceId: string;
    manifest: ConnectorManifest;
    descriptor: ConnectorPackage;
  };
  readonly name: string;
  readonly config: StoredConnectorConfig;
  readonly bindingRevision: number;
  readonly createdBy: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface OverrideWrite {
  readonly connection: PoolConnection;
  readonly admitted: StoredConnector;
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
    return this.#publicInstance(await this.#managedInstance(actorUserId, instanceId));
  }

  async connectionDetails(
    actorUserId: number,
    instanceId: string
  ): Promise<ConnectorConnectionDetails> {
    const item = await this.#managedInstance(actorUserId, instanceId);
    const manifest = this.#requiredManifest(item);
    const fields = activeFields(manifest, item.config);
    const proxies: Record<string, string> = {};
    const networkProxies: NonNullable<ConnectorConnectionDetails['networkProxies']> = {};
    // Names and aliases are package-defined. Only the active schema and binding together
    // authorize projecting a proxy; never expose the rest of the stored configuration.
    for (const { type, field } of Object.values(manifest.credentials ?? {})) {
      if (type !== 'SOCKS5_URL' || !fields.has(field)) continue;
      const definition = fieldFor(manifest, field, item.config);
      if (!definition?.writeOnly || definition.format !== 'socks5-url') continue;
      const value = item.config[field];
      if (value === undefined) continue;
      if (isNetworkProxyBinding(value)) {
        if (!this.options.networkProxies) throw new Error('NETWORK_PROXY_INVALID');
        networkProxies[field] = await this.options.networkProxies.describe(
          actorUserId,
          value.networkProxyId
        );
        continue;
      }
      const proxy = modelSocks5UrlSchema.safeParse(value);
      if (!proxy.success) throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
      proxies[field] = proxy.data;
    }
    return {
      revision: item.revision,
      proxies,
      ...(Object.keys(networkProxies).length ? { networkProxies } : {})
    };
  }

  async #managedInstance(actorUserId: number, instanceId: string): Promise<StoredConnector> {
    const instance = await this.#byId(instanceId);
    if (
      !instance ||
      !(await this.options.access.canManageInstance(actorUserId, instanceId, instance.ownership))
    )
      throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');
    return instance;
  }

  async create(
    actorUserId: number,
    input: ConnectorCreateInput & { readonly ownership: ResourceOwnership }
  ): Promise<ConnectorInstance> {
    const manifest = this.#manifest(input.packageId, input.configVersion);
    const ownership = parseOwnership(input.ownership);
    await this.options.access.assertOwnershipSelection(actorUserId, ownership);
    const config = validateConfig(manifest, input.config, undefined, input.networkProxyIds);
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
      await this.#assertNetworkProxyBindings(
        actorUserId,
        ownership,
        input.networkProxyIds,
        connection
      );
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
      if (current.upload && input.expectedVersion !== manifest.version)
        throw new Error('CONNECTOR_REVISION_CONFLICT');
      const config =
        input.config === undefined && !current.upload && input.networkProxyIds === undefined
          ? current.config
          : validateConfig(manifest, input.config ?? {}, current.config, input.networkProxyIds);
      await this.#assertNetworkProxyBindings(
        actorUserId,
        current.ownership,
        input.networkProxyIds,
        connection
      );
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
    const { visible, shadowed } = await this.#sources(actorUserId, target, 'overrides');
    return visible.map(({ item, override, nodeOverride }) =>
      this.#overrideProjection(item, target, override, nodeOverride, shadowed.has(item.id))
    );
  }

  async putOverride(
    actorUserId: number,
    instanceId: string,
    target: ConnectorTarget,
    input: ConnectorOverrideInput
  ): Promise<ConnectorOverride> {
    // The owner hint determines lock order only. Do not establish a repeatable-read snapshot
    // before waiting for the target lock: a preceding write may change a competing source.
    const snapshot = await this.#byId(instanceId);
    if (!snapshot) throw new Error('CONNECTOR_TARGET_FORBIDDEN');
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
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
      const latest = await this.#readOverride(instanceId, target, connection);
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
      // Read our own write before releasing the lock. The receipt must describe this revision,
      // including competition from other authorized owners, not a later writer's override.
      const { visible, shadowed } = await this.#sources(actorUserId, target, 'overrides', {
        connection,
        admitted: locked
      });
      const row = visible.find(({ item }) => item.id === instanceId);
      if (!row) throw new Error('CONNECTOR_TEMPLATE_UNAVAILABLE');
      const receipt = this.#overrideProjection(
        locked,
        target,
        row.override,
        row.nodeOverride,
        shadowed.has(instanceId)
      );
      await connection.commit();
      return receipt;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // Resolve the same authorized sources for the settings projection and execution. A personal
  // image default can affect a shared target without granting a personal override row there.
  async #sources(
    userId: number,
    target: ConnectorTarget | undefined,
    purpose: 'overrides' | 'execution',
    write?: OverrideWrite
  ) {
    const visible: Array<{
      item: StoredConnector;
      override: StoredOverride | null;
      nodeOverride: StoredOverride | null;
    }> = [];
    const candidates: Array<{ item: StoredConnector; specificity: number }> = [];
    let personalTarget = write?.admitted.ownership.ownerType === 'PERSONAL' ? true : undefined;
    for (const stored of await this.#storedForUser(
      userId,
      purpose === 'execution',
      target,
      write
    )) {
      const admitted = write?.admitted.id === stored.id;
      const item = admitted ? write.admitted : stored;
      if (purpose === 'execution' && !item.enabled) continue;
      const manifest = this.#findManifest(item);
      if (!manifest) continue;
      if (!admitted && !(await this.options.access.canUseInstance(userId, item.id, item.ownership)))
        continue;
      const personal = item.ownership.ownerType === 'PERSONAL';
      // Ownership can change after an explicit setting was saved. Old personal switches
      // never apply to someone else's target, even when the actor can still use it.
      const defaultsOnly =
        personal &&
        (target === undefined ||
          !(personalTarget ??= await this.options.access.isPersonalTarget(userId, target)));
      // Uploaded code and resources belong on the owner's own targets, even for Skill-only ZIPs.
      if (defaultsOnly && (item.upload || manifest.scripts?.length)) continue;
      const workspaceOverride = defaultsOnly ? null : stored.workspaceOverride;
      const nodeOverride = defaultsOnly ? null : stored.nodeOverride;
      if (purpose === 'overrides' && !defaultsOnly)
        visible.push({
          item,
          override: target?.workspaceId ? workspaceOverride : nodeOverride,
          nodeOverride
        });
      if (!item.enabled) continue;
      const chosen = resolveRequestedEnabled(
        item.defaultEnabled,
        workspaceOverride,
        nodeOverride,
        !!target?.workspaceId
      );
      if (chosen.effectiveEnabled) candidates.push({ item, specificity: chosen.specificity });
    }
    return { visible, ...(await resolveSources(candidates, this.options.access)) };
  }

  async selectForExecution(scope: ConnectorExecutionScope): Promise<ConnectorSelection[]> {
    const { winners } = await this.#sources(scope.userId, scope, 'execution');
    const selected: ConnectorSelection[] = [];
    for (const item of winners) {
      const packageId = item.packageId;
      const manifest = this.#requiredManifest(item);
      // A built-in that retired its entire form has no runtime parameters or bindings.
      // Ignore previously saved values without copying secrets to another package.
      if (
        (manifest.configSchema || item.upload) &&
        !hasUsableRuntimeConfiguration(manifest, item.config)
      )
        continue;
      const codexCredentialId = this.#codexCredentialId(manifest, item.config);
      if (
        codexCredentialId !== undefined &&
        !(await this.#codexUsable(scope.userId, codexCredentialId))
      )
        continue;
      const fields = activeFields(manifest, item.config);
      const config: Record<string, string | boolean> = {};
      for (const [key, value] of Object.entries(item.config))
        if (
          fields.has(key) &&
          !fieldFor(manifest, key, item.config)?.writeOnly &&
          !Object.values(manifest.credentials ?? {}).some(
            (binding) => binding.field === key && binding.type !== 'CODEX_OAUTH'
          ) &&
          (typeof value === 'string' || typeof value === 'boolean')
        )
          config[key] = value;
      selected.push({
        displayName: manifest.name,
        ...(item.upload ? { descriptor: item.upload.descriptor } : {}),
        packageId,
        ...(item.upload ? { sourceId: item.upload.sourceId } : {}),
        version: manifest.version,
        configVersion: manifest.configVersion,
        instanceId: item.id,
        bindingRevision: item.bindingRevision,
        config,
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
    if (item.upload && manifest.version !== input.packageVersion)
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const binding = manifest.credentials?.[input.name];
    if (
      !binding ||
      binding.type !== input.type ||
      !activeFields(manifest, item.config).has(binding.field)
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const value = item.config[binding.field];
    if (isNetworkProxyBinding(value)) {
      if (input.type !== 'SOCKS5_URL') throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
      const resolver = this.options.networkProxies;
      if (!resolver) throw new Error('NETWORK_PROXY_INVALID');
      const resolved = modelSocks5UrlSchema.safeParse(
        await resolver.resolve(input.userId, value.networkProxyId)
      );
      if (!resolved.success) throw new Error('NETWORK_PROXY_INVALID');
      return { type: input.type, value: resolved.data };
    }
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
    if (
      item.ownership.ownerType === 'PERSONAL' &&
      (item.upload || manifest.scripts?.length) &&
      !(await this.options.access.isPersonalTarget(input.userId, input))
    )
      throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    return item;
  }

  #bindings(
    manifest: ConnectorManifest,
    config: Readonly<StoredConnectorConfig>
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
      if (
        typeof config[binding.field] === 'string' ||
        (binding.type === 'SOCKS5_URL' && isNetworkProxyBinding(config[binding.field]))
      )
        result.push({ name, type: binding.type });
    }
    return result;
  }

  #overrideProjection(
    item: StoredConnector,
    target: ConnectorTarget,
    override: StoredOverride | null,
    nodeOverride: StoredOverride | null,
    shadowed: boolean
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
    const notDistributed = item.upload && (!item.enabled || !requested.effectiveEnabled);
    return {
      name: this.#requiredManifest(item).name,
      ...(item.upload ? { custom: true, sourceId: item.upload.sourceId } : {}),
      instanceId: item.id,
      packageId: item.packageId,
      ownership: item.ownership,
      enabled: item.enabled,
      mode: requested.mode,
      effectiveEnabled: requested.effectiveEnabled,
      source: requested.source,
      ...(shadowed ? { shadowed: true as const } : {}),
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
    connection: PoolConnection
  ): Promise<StoredOverride | null> {
    const sql = target.workspaceId
      ? 'SELECT mode,revision FROM connector_workspace_overrides WHERE instance_id=? AND node_id=? AND workspace_id=? FOR UPDATE'
      : 'SELECT mode,revision FROM connector_node_overrides WHERE instance_id=? AND node_id=? FOR UPDATE';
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
  async #storedForUser(
    userId: number,
    enabledOnly = false,
    target?: ConnectorTarget,
    write?: OverrideWrite
  ) {
    // Each target/instance pair is unique. Read both levels with the configuration in one
    // statement; instance authorization still runs separately for every candidate.
    const [rows] = await (write?.connection ?? this.database.raw).execute<RowDataPacket[]>(
      `SELECT m.id,m.name,m.owner_type,m.owner_user_id,m.owner_organization_id,m.package_id,m.config_version,m.config,
        m.enabled,m.default_enabled,m.revision,m.binding_revision,m.created_by,m.created_at,m.updated_at,
        u.manifest,u.descriptor,u.source_id
        ${target ? ',n.mode AS node_mode,n.revision AS node_revision' : ''}
        ${target?.workspaceId ? ',w.mode AS workspace_mode,w.revision AS workspace_revision' : ''}
       FROM mar_agent_image_models m LEFT JOIN connector_uploads u ON u.instance_id=m.id
       ${target ? 'LEFT JOIN connector_node_overrides n ON n.instance_id=m.id AND n.node_id=?' : ''}
       ${target?.workspaceId ? 'LEFT JOIN connector_workspace_overrides w ON w.instance_id=m.id AND w.node_id=? AND w.workspace_id=?' : ''}
       WHERE ${enabledOnly ? 'm.enabled=1 AND ' : ''}(m.owner_user_id=? OR m.owner_type='ORGANIZATION')
       ${write ? (write.admitted.upload ? 'AND u.source_id=?' : 'AND m.package_id=?') : ''}`,
      [
        ...(target ? [target.nodeId] : []),
        ...(target?.workspaceId ? [target.nodeId, target.workspaceId] : []),
        userId,
        ...(write ? [write.admitted.upload?.sourceId ?? write.admitted.packageId] : [])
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
        enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at, u.manifest,u.descriptor,u.source_id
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
    const config: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(item.config))
      if (
        fields.has(key) &&
        !fieldFor(manifest, key, item.config)?.writeOnly &&
        !Object.values(manifest.credentials ?? {}).some(
          (binding) => binding.field === key && binding.type !== 'CODEX_OAUTH'
        ) &&
        (typeof value === 'string' || typeof value === 'boolean')
      )
        config[key] = value;
    const configured = Object.fromEntries(
      Object.entries(manifest.credentials ?? {}).map(([name, binding]) => [
        name,
        fields.has(binding.field) && hasCredentialValue(item.config[binding.field])
      ])
    );
    // Custom scripts can use an arbitrary binding name; form controls are keyed by field.
    if (item.upload)
      for (const binding of Object.values(manifest.credentials ?? {})) {
        configured[binding.field] = hasCredentialValue(item.config[binding.field]);
      }
    return {
      ...(item.upload ? { pendingConfiguration: item.revision === 1 } : {}),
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
    config: Readonly<StoredConnectorConfig>
  ): string | undefined {
    for (const binding of Object.values(manifest.credentials ?? {}))
      if (binding.type === 'CODEX_OAUTH' && typeof config[binding.field] === 'string')
        return config[binding.field] as string;
    return undefined;
  }

  async #assertNetworkProxyBindings(
    userId: number,
    ownership: ResourceOwnership,
    networkProxyIds: Readonly<Record<string, string | null>> | undefined,
    connection: PoolConnection
  ): Promise<void> {
    const ids = [
      ...new Set(
        Object.values(networkProxyIds ?? {})
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
      )
    ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (ids.length && !this.options.networkProxies) throw new Error('NETWORK_PROXY_INVALID');
    for (const id of ids)
      await this.options.networkProxies!.assertBinding(userId, id, ownership, connection);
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
    config: Readonly<StoredConnectorConfig>,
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
    ...(manifest.description ? { description: manifest.description } : {}),
    version: manifest.version,
    configVersion: manifest.configVersion,
    ...(manifest.configSchema ? { configSchema: manifest.configSchema } : {}),
    scenes: [...connectorSceneSchema.options],
    capabilities: [
      ...(manifest.setup || manifest.skills?.length ? ['SKILL' as const] : []),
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
  if (!isStoredConfig(config)) throw new Error('CONNECTOR_CONFIG_STORED_INVALID');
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
            descriptor: connectorPackageSchema.parse(row['descriptor'])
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
  previous?: Readonly<StoredConnectorConfig>,
  networkProxyIds?: Readonly<Record<string, string | null>>
): StoredConnectorConfig {
  const schema = manifest.configSchema;
  if (!schema) {
    if (Object.keys(input).length || Object.keys(networkProxyIds ?? {}).length)
      throw new Error('CONNECTOR_CONFIG_INVALID');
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
  for (const [field, networkProxyId] of Object.entries(networkProxyIds ?? {})) {
    const definition = branch.properties[field];
    if (!definition || !isNetworkProxyField(manifest, field, definition))
      throw new Error('CONNECTOR_CONFIG_INVALID');
    if (networkProxyId !== null) {
      if (typeof networkProxyId !== 'string') throw new Error('CONNECTOR_CONFIG_INVALID');
      const normalizedId = networkProxyId.trim();
      if (!normalizedId || normalizedId.length > 128) throw new Error('CONNECTOR_CONFIG_INVALID');
    }
    const inlineValue = input[field];
    if (
      inlineValue !== undefined &&
      inlineValue !== null &&
      !(typeof inlineValue === 'string' && inlineValue.trim() === '')
    )
      throw new Error('CONNECTOR_CONFIG_INVALID');
  }
  const config: StoredConnectorConfig = {};
  for (const [key, field] of Object.entries(branch.properties)) {
    const hasNetworkProxyEdit = Object.hasOwn(networkProxyIds ?? {}, key);
    const requestedNetworkProxyId = networkProxyIds?.[key];
    const previousValue = previous?.[key];
    let networkProxyId: string | undefined;
    if (typeof requestedNetworkProxyId === 'string') {
      networkProxyId = requestedNetworkProxyId.trim();
    } else if (
      !hasNetworkProxyEdit &&
      preserve &&
      !Object.hasOwn(input, key) &&
      isNetworkProxyBinding(previousValue)
    ) {
      networkProxyId = previousValue.networkProxyId;
    }
    if (networkProxyId !== undefined) {
      if (!isNetworkProxyField(manifest, key, field)) throw new Error('CONNECTOR_CONFIG_INVALID');
      config[key] = { networkProxyId };
      continue;
    }

    let value: string | boolean | undefined;
    if (hasNetworkProxyEdit) value = undefined;
    else if (Object.hasOwn(input, key)) value = input[key] === null ? undefined : input[key];
    else if (preserve)
      value =
        typeof previousValue === 'string' || typeof previousValue === 'boolean'
          ? previousValue
          : undefined;
    else value = field.default;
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
        (field.format === 'socks5-url' && !modelSocks5UrlSchema.safeParse(value).success)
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
  config: Readonly<StoredConnectorConfig>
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
  config: Readonly<StoredConnectorConfig>
): boolean {
  // A stale or incomplete persisted row is editable, but never eligible for execution.
  try {
    const input: Record<string, string | boolean> = {};
    const networkProxyIds: Record<string, string> = {};
    for (const [key, value] of Object.entries(config)) {
      if (isNetworkProxyBinding(value)) networkProxyIds[key] = value.networkProxyId;
      else if (typeof value === 'string' || typeof value === 'boolean') input[key] = value;
      else throw new Error('CONNECTOR_CONFIG_INVALID');
    }
    validateConfig(manifest, input, undefined, networkProxyIds);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECTOR_CONFIG_INVALID') return false;
    throw error;
  }
}
function fieldFor(
  manifest: ConnectorManifest,
  key: string,
  config?: Readonly<StoredConnectorConfig>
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
function isStoredConfig(value: unknown): value is StoredConnectorConfig {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (item) => typeof item === 'string' || typeof item === 'boolean' || isNetworkProxyBinding(item)
    )
  );
}
function sameConfig(
  left: Readonly<StoredConnectorConfig>,
  right: Readonly<StoredConnectorConfig>
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        left[key] !== undefined &&
        right[key] !== undefined &&
        sameStoredValue(left[key], right[key])
    )
  );
}
function isNetworkProxyBinding(value: unknown): value is NetworkProxyBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).length === 1 &&
    typeof entry['networkProxyId'] === 'string' &&
    entry['networkProxyId'].trim().length > 0 &&
    entry['networkProxyId'].trim() === entry['networkProxyId'] &&
    entry['networkProxyId'].length <= 128
  );
}
function isNetworkProxyField(
  manifest: ConnectorManifest,
  field: string,
  definition: ConnectorField
): boolean {
  return (
    definition.type === 'string' &&
    definition.writeOnly === true &&
    definition.format === 'socks5-url' &&
    Object.values(manifest.credentials ?? {}).some(
      (binding) => binding.type === 'SOCKS5_URL' && binding.field === field
    )
  );
}
function hasCredentialValue(value: StoredConnectorValue | undefined): boolean {
  return (
    (typeof value === 'string' && value !== '') ||
    (isNetworkProxyBinding(value) && value.networkProxyId !== '')
  );
}
function sameStoredValue(left: StoredConnectorValue, right: StoredConnectorValue): boolean {
  if (isNetworkProxyBinding(left) || isNetworkProxyBinding(right))
    return (
      isNetworkProxyBinding(left) &&
      isNetworkProxyBinding(right) &&
      left.networkProxyId === right.networkProxyId
    );
  return left === right;
}
function sameFields(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((field) => right.has(field));
}
// Resolve only eligible sources, before reading credentials. Lower-ranked instances must never
// become fallback providers. Uploaded manifests share a logical source, not an artifact identity.
async function resolveSources(
  candidates: readonly { item: StoredConnector; specificity: number }[],
  access: ConnectorAccessPolicy
) {
  const groups = Map.groupBy(candidates, ({ item }) =>
    item.upload ? `upload:${item.upload.sourceId}` : item.packageId
  );
  const finalists: StoredConnector[][] = [];
  const ids = new Set<number>();
  for (const group of groups.values()) {
    const highest = Math.max(...group.map((candidate) => candidate.specificity));
    const layer = group
      .filter((candidate) => candidate.specificity === highest)
      .map((candidate) => candidate.item);
    const personal = layer.filter((item) => item.ownership.ownerType === 'PERSONAL');
    finalists.push(personal.length ? personal : layer);
    if (!personal.length && layer.length > 1) {
      for (const { ownership } of layer)
        if (ownership.ownerType === 'ORGANIZATION') ids.add(ownership.ownerOrganizationId);
    }
  }
  const ancestry = ids.size ? await access.organizationAncestors([...ids]) : undefined;
  const winners: StoredConnector[] = [];
  const shadowed = new Set(candidates.map(({ item }) => item.id));
  for (const layer of finalists) {
    const ancestors = new Set<number>();
    if (ancestry && layer.length > 1)
      for (const { ownership } of layer) {
        if (ownership.ownerType === 'ORGANIZATION')
          for (const id of ancestry.get(ownership.ownerOrganizationId) ?? []) ancestors.add(id);
      }
    // Eliminate ancestors first: mixing pairwise ancestry and ID comparisons would make
    // the winner depend on SQL row order when a third organization is on another branch.
    let winner: StoredConnector | undefined;
    for (const item of layer) {
      const owner = item.ownership;
      if (owner.ownerType === 'ORGANIZATION' && ancestors.has(owner.ownerOrganizationId)) continue;
      if (!winner || compareSourceIds(item, winner) < 0) winner = item;
    }
    if (winner) {
      shadowed.delete(winner.id);
      winners.push(winner);
    }
  }
  return { winners, shadowed };
}
function compareSourceIds(a: StoredConnector, b: StoredConnector): number {
  if (a.ownership.ownerType === 'ORGANIZATION' && b.ownership.ownerType === 'ORGANIZATION') {
    const byOwner = a.ownership.ownerOrganizationId - b.ownership.ownerOrganizationId;
    if (byOwner !== 0) return byOwner;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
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
function isDuplicate(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY';
}
