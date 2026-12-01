import { emitAudit, resourceAuditEvent, type AuditObserver } from './audit.js';
import { lockMysqlUsers } from './mysql-reference-store.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  imageGenerationCatalogSchema,
  imageGenerationUrlSchema,
  resourceOwnershipSchema,
  type CodexCredentialSummary,
  type ImageGenerationModel,
  type ResourceOwnership
} from '@myagentroam/protocol';

type ImageAccess = {
  lockOwnership?(connection: PoolConnection, ownership: ResourceOwnership): Promise<void>;
  cleanupImageModelResources?(connection: PoolConnection, modelId: string): Promise<void>;
  canUseImageModel(
    userId: number,
    modelId: string,
    expectedOwnership: ResourceOwnership
  ): Promise<boolean>;
  canManageImageModel?(
    userId: number,
    modelId: string,
    ownership: ResourceOwnership
  ): Promise<boolean>;
  assertOwnershipSelection?(userId: number, ownership: ResourceOwnership): Promise<void>;
};

/** Owns the image catalog, authorized connection details, and credential updates, not runtime transport. */
export class ImageGenerationConfigurationService {
  constructor(
    private readonly database: { readonly raw: Pool } & Partial<AuditObserver>,
    private readonly credentials: {
      type?(credentialId: string): Promise<CodexCredentialSummary['type']>;
      assertUserInScope(userId: number, credentialId: string): Promise<void>;
      details(actorUserId: number, credentialId: string): Promise<unknown>;
      status(credentialId: string): Promise<'ACTIVE' | 'DEGRADED' | 'REAUTH_REQUIRED'>;
      assertModelCredentialBinding?(
        actorUserId: number,
        credentialId: string,
        modelId?: string,
        ownership?: ResourceOwnership
      ): Promise<void>;
    },
    private readonly now: () => number = Date.now,
    private readonly access?: ImageAccess
  ) {}

  private async stored(connection?: PoolConnection): Promise<ImageGenerationModel[]> {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `SELECT id,name,owner_type,owner_user_id,owner_organization_id,provider,config,
              enabled,sort_order
       FROM mar_agent_image_models ORDER BY ${connection ? 'id FOR UPDATE' : 'sort_order,normalized_name,id'}`
    );
    return parseStoredModels(rows);
  }

  async get(actorUserId?: number): Promise<ImageGenerationModel[]> {
    const models = await this.stored();
    const managed =
      actorUserId === undefined
        ? models
        : (
            await Promise.all(
              models.map(async (model) =>
                (await this.canManage(actorUserId, model)) ? model : null
              )
            )
          ).filter((model): model is ImageGenerationModel => model !== null);
    return managed.map(publicModel);
  }

  async connectionDetails(
    actorUserId: number,
    modelId: string
  ): Promise<{ socks5Url: string | null }> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT id,name,owner_type,owner_user_id,owner_organization_id,provider,config,
              enabled,sort_order
       FROM mar_agent_image_models WHERE id=?`,
      [modelId]
    );
    const [model] = parseStoredModels(rows);
    if (model === undefined || model.id !== modelId) throw new Error('IMAGE_MODEL_NOT_FOUND');
    if (!(await this.canManage(actorUserId, model)))
      throw new Error('IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED');
    // Connection details deliberately exclude the write-only API key and inherited OAuth proxy.
    return {
      socks5Url:
        model.provider === 'OPENAI' && model.config.authType === 'API_KEY'
          ? (model.config.socks5Url ?? null)
          : null
    };
  }

  async update(actorUserId: number, raw: unknown): Promise<ImageGenerationModel[]> {
    const requested = imageGenerationCatalogSchema.parse(raw);
    const previous = await this.stored();
    const managed = new Map<string, ImageGenerationModel>();
    for (const model of previous)
      if (await this.canManage(actorUserId, model)) managed.set(model.id, model);
    for (const model of requested) {
      const existing = previous.find((item) => item.id === model.id);
      if (existing !== undefined && !managed.has(model.id))
        throw new Error('IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED');
      const ownership = await this.ownership(actorUserId, model, existing);
      if (model.provider === 'OPENAI' && model.config.authType === 'CODEX_OAUTH') {
        await this.credentials.assertModelCredentialBinding?.(
          actorUserId,
          model.config.credentialId,
          undefined,
          ownership
        );
        if (!(await this.supportsCodexImages(model.config.credentialId)))
          throw new Error('IMAGE_MODEL_CONFIG_INVALID');
        if (
          existing?.provider !== 'OPENAI' ||
          existing.config.authType !== 'CODEX_OAUTH' ||
          existing.config.credentialId !== model.config.credentialId
        )
          await this.credentials.details(actorUserId, model.config.credentialId);
      } else if (model.provider === 'BYTED_ARK') {
        const unchangedMissingUrl =
          existing?.provider === 'BYTED_ARK' &&
          existing.config.url === undefined &&
          model.config.url === undefined &&
          model.config.modelId === existing.config.modelId &&
          model.config.apiKey === undefined;
        if (!unchangedMissingUrl) imageGenerationUrlSchema.parse(model.config.url);
        model.config.apiKey ??=
          existing?.provider === 'BYTED_ARK' ? existing.config.apiKey : undefined;
        delete model.config.hasApiKey;
        if (!model.config.apiKey) throw new Error('MAR_AGENT_IMAGE_GENERATION_API_KEY_REQUIRED');
      }
      Object.assign(model, { ownership });
    }
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      for (const model of requested) {
        const ownership = model.ownership!;
        await this.access?.lockOwnership?.(connection, ownership);
        if (ownership.ownerType === 'ORGANIZATION' && this.access?.lockOwnership === undefined)
          throw new Error('ORGANIZATION_NOT_FOUND');
      }
      await lockMysqlUsers(connection, [
        actorUserId,
        ...requested.map((model) =>
          model.ownership?.ownerType === 'PERSONAL' ? model.ownership.ownerUserId : null
        )
      ]);
      const locked = new Map((await this.stored(connection)).map((model) => [model.id, model]));
      for (const model of requested) {
        const existing = locked.get(model.id);
        if (
          existing !== undefined &&
          (!managed.has(model.id) ||
            JSON.stringify(existing.ownership) !== JSON.stringify(model.ownership))
        )
          throw new Error('IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED');
        if (model.provider !== 'OPENAI' || model.config.authType !== 'API_KEY') continue;
        const saved =
          existing?.provider === 'OPENAI' && existing.config.authType === 'API_KEY'
            ? existing.config
            : undefined;
        // Omission must preserve the locked values, never an older key or proxy from before the transaction.
        model.config.apiKey ??= saved?.apiKey;
        if (!model.config.apiKey) throw new Error('MAR_AGENT_IMAGE_GENERATION_API_KEY_REQUIRED');
        const proxy =
          model.config.socks5Url === undefined ? saved?.socks5Url : model.config.socks5Url;
        if (proxy) model.config.socks5Url = proxy;
        else delete model.config.socks5Url;
        delete model.config.hasApiKey;
        delete model.config.hasSocks5Url;
      }
      const requestedIds = new Set(requested.map((model) => model.id));
      for (const [id, previousModel] of managed)
        if (!requestedIds.has(id)) {
          const existing = locked.get(id);
          if (existing === undefined) continue;
          if (JSON.stringify(existing.ownership) !== JSON.stringify(previousModel.ownership))
            throw new Error('IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED');
          await this.access?.cleanupImageModelResources?.(connection, id);
          await connection.execute(
            'DELETE FROM user_mar_agent_image_model_orders WHERE image_model_id=?',
            [id]
          );
          await connection.execute('DELETE FROM mar_agent_image_models WHERE id=?', [id]);
        }
      const now = this.now();
      for (const [sortOrder, model] of requested.entries()) {
        const ownership = model.ownership!;
        const values = [
          model.name,
          normalizeName(model.name),
          model.provider,
          JSON.stringify(model.config),
          model.enabled,
          sortOrder
        ];
        if (locked.has(model.id)) {
          await connection.execute(
            `UPDATE mar_agent_image_models SET name=?,normalized_name=?,provider=?,config=?,
               enabled=?,sort_order=?,updated_at=? WHERE id=?`,
            [...values, now, model.id]
          );
        } else {
          // MySQL can consider distinct catalog IDs equal. A creation must never update that row.
          try {
            await connection.execute(
              `INSERT INTO mar_agent_image_models
                 (id,owner_type,owner_user_id,owner_organization_id,name,normalized_name,provider,
                  config,enabled,sort_order,created_by,created_at,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [
                model.id,
                ownership.ownerType,
                ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null,
                ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null,
                ...values,
                actorUserId,
                now,
                now
              ]
            );
          } catch (error) {
            if (
              error &&
              typeof error === 'object' &&
              'code' in error &&
              error.code === 'ER_DUP_ENTRY'
            )
              throw new Error('IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED');
            throw error;
          }
        }
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    const requestedIds = new Set(requested.map((model) => model.id));
    for (const model of requested) {
      const before = managed.get(model.id);
      emitAudit(
        this.database,
        resourceAuditEvent(
          {
            eventType: before ? 'image_model.updated' : 'image_model.created',
            actorUserId,
            targetType: 'IMAGE_MODEL',
            targetId: model.id
          },
          { ...model, ...model.ownership },
          {
            ...(before
              ? {
                  before: { name: before.name, enabled: before.enabled, provider: before.provider }
                }
              : {}),
            after: { name: model.name, enabled: model.enabled, provider: model.provider }
          }
        )
      );
    }
    for (const model of managed.values())
      if (!requestedIds.has(model.id))
        emitAudit(
          this.database,
          resourceAuditEvent(
            {
              eventType: 'image_model.deleted',
              actorUserId,
              targetType: 'IMAGE_MODEL',
              targetId: model.id
            },
            { ...model, ...model.ownership }
          )
        );
    return this.get(actorUserId);
  }

  async forUser(
    userId: number,
    supports: (model: ImageGenerationModel) => boolean = () => true
  ): Promise<ImageGenerationModel | null> {
    for (const model of await this.stored()) {
      if (!model.enabled || !supports(model) || !(await this.canUse(userId, model))) continue;
      if (model.provider === 'BYTED_ARK') {
        if (model.config.apiKey && model.config.url) return model;
        continue;
      }
      if (model.config.authType === 'API_KEY') {
        if (model.config.apiKey) return model;
        continue;
      }
      try {
        if (!(await this.supportsCodexImages(model.config.credentialId))) continue;
        await this.credentials.assertUserInScope(userId, model.config.credentialId);
        if ((await this.credentials.status(model.config.credentialId)) === 'REAUTH_REQUIRED')
          continue;
        return model;
      } catch (error) {
        if (
          error instanceof Error &&
          [
            'CODEX_CREDENTIAL_SCOPE_FORBIDDEN',
            'CODEX_CREDENTIAL_NOT_FOUND',
            'CODEX_CREDENTIAL_REAUTH_REQUIRED'
          ].includes(error.message)
        )
          continue;
        throw error;
      }
    }
    return null;
  }

  private async supportsCodexImages(credentialId: string): Promise<boolean> {
    const type = await this.credentials.type?.(credentialId);
    return type === undefined || type === 'CODEX_OAUTH';
  }

  private async ownership(
    actorUserId: number,
    model: ImageGenerationModel,
    existing?: ImageGenerationModel
  ): Promise<ResourceOwnership> {
    const parsed = resourceOwnershipSchema.safeParse(
      model.ownership ?? existing?.ownership ?? { ownerType: 'PERSONAL', ownerUserId: actorUserId }
    );
    if (!parsed.success) throw new Error('MAR_AGENT_IMAGE_GENERATION_CONFIG_INVALID');
    if (
      existing !== undefined &&
      JSON.stringify(existing.ownership) !== JSON.stringify(parsed.data)
    )
      throw new Error('IMAGE_MODEL_OWNERSHIP_IMMUTABLE');
    if (this.access?.assertOwnershipSelection !== undefined)
      await this.access.assertOwnershipSelection(actorUserId, parsed.data);
    else if (parsed.data.ownerType !== 'PERSONAL' || parsed.data.ownerUserId !== actorUserId)
      throw new Error('PERSONAL_RESOURCE_FORBIDDEN');
    return parsed.data;
  }

  private async canManage(userId: number, model: ImageGenerationModel): Promise<boolean> {
    const ownership = model.ownership;
    if (ownership === undefined) return false;
    // Authorize the owner of this snapshot, not a replacement row that reused the ID.
    if (this.access?.canManageImageModel !== undefined)
      return this.access.canManageImageModel(userId, model.id, ownership);
    return ownership.ownerType === 'PERSONAL' && ownership.ownerUserId === userId;
  }

  private async canUse(userId: number, model: ImageGenerationModel): Promise<boolean> {
    const ownership = model.ownership;
    if (ownership === undefined) return false;
    // Bind the grant check to the same snapshot that carries the runtime credential.
    if (this.access !== undefined) return this.access.canUseImageModel(userId, model.id, ownership);
    return ownership.ownerType === 'PERSONAL' && ownership.ownerUserId === userId;
  }
}

function parseStoredModels(rows: RowDataPacket[]): ImageGenerationModel[] {
  try {
    return imageGenerationCatalogSchema.parse(rows.map(storedModel));
  } catch {
    throw new Error('MAR_AGENT_IMAGE_GENERATION_CONFIG_INVALID');
  }
}

function storedModel(row: RowDataPacket): ImageGenerationModel {
  const ownership: ResourceOwnership =
    row['owner_type'] === 'ORGANIZATION'
      ? { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(row['owner_organization_id']) }
      : { ownerType: 'PERSONAL', ownerUserId: Number(row['owner_user_id']) };
  return {
    id: String(row['id']),
    name: String(row['name']),
    enabled: Boolean(row['enabled']),
    ownership,
    sortOrder: Number(row['sort_order']),
    provider: row['provider'],
    config: jsonValue(row['config'])
  } as ImageGenerationModel;
}
function publicModel(model: ImageGenerationModel): ImageGenerationModel {
  if (model.provider === 'OPENAI') {
    if (model.config.authType === 'CODEX_OAUTH') return model;
    return {
      ...model,
      config: {
        authType: 'API_KEY',
        modelId: model.config.modelId,
        hasApiKey: Boolean(model.config.apiKey),
        hasSocks5Url: Boolean(model.config.socks5Url)
      }
    };
  }
  return {
    ...model,
    config: {
      url: model.config.url,
      modelId: model.config.modelId,
      hasApiKey: Boolean(model.config.apiKey)
    }
  };
}
function jsonValue(value: unknown): unknown {
  if (typeof value === 'string') return JSON.parse(value);
  if (Buffer.isBuffer(value)) return JSON.parse(value.toString('utf8'));
  return value;
}
function normalizeName(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}
