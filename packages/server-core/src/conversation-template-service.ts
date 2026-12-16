import {
  managementPageQuery,
  managementText,
  managementSearchPattern,
  managementOrder,
  readManagementPage
} from './management-pagination.js';
import {
  emitAuditAfterCommit,
  resourceAuditEvent,
  emitAudit,
  commitMysqlAudits,
  discardMysqlAudits
} from './audit.js';

import {
  withMysqlTransaction,
  lockMysqlUsers,
  lockMysqlWorkspace
} from './mysql-reference-store.js';
import { randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  conversationTemplateDraftSchema,
  persistedConversationTemplateDraftSchema,
  conversationTemplateSourceInspectionSchema,
  conversationTemplateSummarySchema,
  conversationTemplateVersionSchema,
  type ConversationTemplateDraft,
  type ConversationTemplateModelReference,
  type ConversationTemplateSourceInspection,
  type ConversationTemplateSummary,
  type ConversationTemplateVersion
} from '@myagentroam/protocol';
import type { TemplateStore, TemplateResourcePolicy } from './conversation-contracts.js';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import {
  ConversationTemplatePublisher,
  type PublishConversationTemplateDraft,
  type RefreshConversationTemplatePublish
} from './conversation-template-publisher.js';
import type { ConversationTemplatePublishJob } from '@myagentroam/protocol';

export type ConversationTemplateInspectionMode = 'VALIDATE' | 'DRAFT_TEST';
export type InspectConversationTemplateDraft = (
  draft: ConversationTemplateDraft,
  mode: ConversationTemplateInspectionMode
) => Promise<unknown>;
export interface ConversationTemplateRuntimeContext {
  readonly template: ConversationTemplateSummary;
  readonly nodeId: string;
  readonly workspaceId: string;
}
interface AdminConversationTemplateSummary extends ConversationTemplateSummary {
  readonly draftRevision: number;
  readonly publishedVersion: number | null;
}

const CREATE_DRAFT_KEYS = new Set([
  'nodeId',
  'workspaceId',
  'name',
  'description',
  'icon',
  'allowedModels',
  'defaultModelId',
  'connectorIds',
  'networkMode',
  'quotas'
]);
const UPDATE_DRAFT_KEYS = new Set([...CREATE_DRAFT_KEYS, 'draftRevision']);

export class ConversationTemplateService {
  private readonly publisher: ConversationTemplatePublisher;
  constructor(
    private readonly database: TemplateStore,
    private readonly resources: TemplateResourcePolicy,
    private readonly models: Pick<MarAgentModelService, 'listTemplateOptionsForNode'>,
    private readonly now: () => number = Date.now,
    private readonly id: () => string = randomUUID,
    private readonly connectors?: Pick<
      import('./connector-configuration-service.js').ConnectorConfigurationService,
      'selectForExecution'
    >
  ) {
    this.publisher = new ConversationTemplatePublisher(
      database,
      resources,
      async (actorUserId, templateId, revision) => {
        const row = await this.requireTemplateRow(templateId);
        if (Number(row['draft_revision']) !== revision)
          throw new Error('CONVERSATION_TEMPLATE_REVISION_CONFLICT');
        const draft = draftFromRow(row);
        await this.resources.assertCanUseWorkspace(actorUserId, draft.nodeId, draft.workspaceId);
        await this.resources.assertCanHostConversationTemplate(draft.nodeId);
        return this.normalizeDraft(actorUserId, draft);
      },
      async (templateId) => {
        await this.requireTemplateRow(templateId, true);
      },
      now
    );
  }

  async listForUser(userId: number): Promise<readonly ConversationTemplateSummary[]> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      templateDirectorySql() +
        templateOrderJoin +
        " WHERE template.status='ACTIVE' AND version.status='AVAILABLE' ORDER BY " +
        defaultTemplateOrder +
        ',template.id'
    );
    const visible = await Promise.all(
      rows.map(async (row) => {
        const summary = templateSummary(row);
        return summary.available && (await this.resources.canUseTemplate(userId, summary.id))
          ? summary
          : null;
      })
    );
    return visible.filter((value): value is ConversationTemplateSummary => value !== null);
  }

  async requireForCreate(
    userId: number,
    templateId: string
  ): Promise<ConversationTemplateRuntimeContext> {
    const context = await this.runtimeContext(userId, templateId);
    const { template } = context;
    if (template.status !== 'ACTIVE' || template.currentVersionId === null || !template.available)
      throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
    return context;
  }

  async assertCanUse(userId: number, templateId: string): Promise<ConversationTemplateSummary> {
    return (await this.runtimeContext(userId, templateId)).template;
  }

  async runtimeContext(
    userId: number,
    templateId: string
  ): Promise<ConversationTemplateRuntimeContext> {
    const row = await this.requireTemplateRow(templateId, true);
    if (!(await this.resources.canUseTemplate(userId, templateId)))
      throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    return {
      template: templateSummary(row),
      nodeId: String(row['source_node_id']),
      workspaceId: String(row['source_workspace_id'])
    };
  }

  async listAdmin(): Promise<readonly AdminConversationTemplateSummary[]> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      templateDirectorySql() +
        templateOrderJoin +
        ` WHERE ${adminTemplatePredicate} ORDER BY ` +
        defaultTemplateOrder +
        ',template.id'
    );
    return rows.map(adminTemplateSummary);
  }

  async reorder(raw: unknown): Promise<void> {
    const ids = record(raw) ? raw['templateIds'] : undefined;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some((id) => typeof id !== 'string' || !id) ||
      new Set(ids).size !== ids.length
    )
      throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
    await withMysqlTransaction(this.database.raw, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM conversation_templates WHERE status='ACTIVE' FOR UPDATE"
      );
      const current = new Set(rows.map((row) => String(row['id'])));
      if (ids.length !== current.size || ids.some((id) => !current.has(id)))
        throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
      await connection.execute(
        `INSERT INTO system_settings (setting_key,setting_value,updated_at) VALUES (?,?,?)
         ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)`,
        [templateOrderKey, JSON.stringify(ids), this.now()]
      );
    });
  }

  async listAdminQuery(query: Record<string, unknown>) {
    const paging = managementPageQuery(query);
    const keyword = managementText(query, 'keyword');
    const status = managementText(query, 'status');
    const predicates = [adminTemplatePredicate];
    const params: unknown[] = [];
    if (keyword) {
      predicates.push(
        "(template.name LIKE ? ESCAPE '!' OR template.description LIKE ? ESCAPE '!')"
      );
      params.push(managementSearchPattern(keyword), managementSearchPattern(keyword));
    }
    if (status) {
      if (!['ACTIVE', 'ARCHIVED', 'DELETED'].includes(status))
        throw new Error('MANAGEMENT_QUERY_INVALID');
      predicates.push('template.status=?');
      params.push(status);
    }
    const where = ` WHERE ${predicates.join(' AND ')}`;
    const order = managementOrder(
      query,
      {
        name: 'template.name',
        status: 'template.status',
        updatedAt: 'template.updated_at',
        publishedVersion: 'version.version_number'
      },
      defaultTemplateOrder
    );
    const sql =
      templateDirectorySql() + templateOrderJoin + where + ` ORDER BY ${order},template.id`;
    if (paging === undefined) {
      const [rows] = await this.database.raw.query<RowDataPacket[]>(sql, params);
      return { templates: rows.map(adminTemplateSummary) };
    }
    const from = templateDirectorySql().slice(
      templateDirectorySql().indexOf('FROM conversation_templates')
    );
    const { rows, ...metadata } = await readManagementPage(this.database.raw, paging, {
      countSql: `SELECT COUNT(*) AS total ${from}${where}`,
      rowsSql: sql,
      params
    });
    return { templates: rows.map(adminTemplateSummary), ...metadata };
  }

  async listConnectorOptions(actor: number, nodeId: string, workspaceId: string) {
    await this.resources.assertCanUseWorkspace(actor, nodeId, workspaceId);
    await this.resources.assertCanHostConversationTemplate(nodeId);
    return this.connectorOptions(actor, nodeId, workspaceId);
  }

  private async connectorOptions(userId: number, nodeId: string, workspaceId: string) {
    const available =
      (await this.connectors?.selectForExecution({
        userId,
        nodeId,
        workspaceId,
        scene: 'HOSTED'
      })) ?? [];
    return available.map(({ instanceId, displayName, packageId, sourceId }) => ({
      id: instanceId,
      name: displayName ?? packageId,
      sourceId: sourceId ?? packageId
    }));
  }

  // Use the immutable publication, not an edited draft or another template's grant.
  async publishedConnectorIds(templateId: string, versionId: string) {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT connector_ids FROM conversation_template_publish_jobs WHERE template_id=? AND version_id=? AND status='SUCCEEDED'`,
      [templateId, versionId]
    );
    const ids = rows[0]?.['connector_ids'];
    return ids == null
      ? []
      : conversationTemplateDraftSchema.innerType().shape.connectorIds.parse(jsonValue(ids));
  }

  async listModelOptions(nodeId: string): Promise<readonly ConversationTemplateModelReference[]> {
    await this.resources.assertCanHostConversationTemplate(nodeId);
    return this.models.listTemplateOptionsForNode(nodeId);
  }

  async detail(templateId: string): Promise<{
    readonly template: AdminConversationTemplateSummary;
    readonly draft: ConversationTemplateDraft;
    readonly versions: readonly ConversationTemplateVersion[];
  }> {
    const row = await this.requireTemplateRow(templateId, true);
    const [versionRows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT id,template_id,version_number,status,content_hash,manifest_hash,mcp_config_hash,
              file_count,total_bytes,host_policy_version,published_by_user_id,published_at
       FROM conversation_template_versions WHERE template_id=? ORDER BY version_number DESC`,
      [templateId]
    );
    return {
      template: adminTemplateSummary(row),
      draft: draftFromRow(row),
      versions: versionRows.map(templateVersion)
    };
  }

  async create(
    actorUserId: number,
    raw: unknown,
    inspect: InspectConversationTemplateDraft
  ): Promise<{
    readonly template: ConversationTemplateSummary;
    readonly draft: ConversationTemplateDraft;
  }> {
    const templateId = this.id();
    const createdAt = this.now();
    const candidate = parseDraft(raw, templateId, 1, createdAt, false);
    await this.resources.assertCanUseWorkspace(
      actorUserId,
      candidate.nodeId,
      candidate.workspaceId
    );
    await this.resources.assertCanHostConversationTemplate(candidate.nodeId);
    const draft = await this.normalizeDraft(actorUserId, candidate);
    await requireValidInspection(await inspect(draft, 'VALIDATE'));
    try {
      await withMysqlTransaction(this.database.raw, async (connection) => {
        await lockMysqlUsers(connection, [actorUserId]);
        await this.resources.assertCanManageConversationTemplate(
          actorUserId,
          draft.nodeId,
          draft.workspaceId,
          connection
        );
        const source = await this.lockSourceNode(connection, draft.nodeId);
        await lockMysqlWorkspace(connection, draft.workspaceId, draft.nodeId);
        await connection.execute(
          `INSERT INTO conversation_templates
         (id,source_node_id,source_workspace_id,name,normalized_name,description,icon,status,
          current_version_id,draft_revision,draft_config,created_by_user_id,updated_by_user_id,
          created_at,updated_at,deleted_at)
         VALUES (?,?,?,?,?,?,?,'ACTIVE',NULL,?,?,?, ?,?,?,NULL)`,
          [
            draft.templateId,
            draft.nodeId,
            draft.workspaceId,
            draft.name,
            normalizeName(draft.name),
            draft.description,
            draft.icon ?? null,
            draft.revision,
            JSON.stringify(draft),
            actorUserId,
            actorUserId,
            createdAt,
            createdAt
          ]
        );
        await this.auditWithConnection(
          connection,
          'conversation_template.created',
          actorUserId,
          { ...draft, ...source },
          { revision: draft.revision }
        );
      });
    } catch (error) {
      if (mysqlErrorCode(error) === 'ER_DUP_ENTRY')
        throw new Error('CONVERSATION_TEMPLATE_NAME_CONFLICT');
      throw error;
    }
    return {
      template: conversationTemplateSummarySchema.parse({
        id: draft.templateId,
        nodeId: draft.nodeId,
        name: draft.name,
        description: draft.description,
        ...(draft.icon === undefined ? {} : { icon: draft.icon }),
        status: 'ACTIVE',
        currentVersionId: null,
        available: false,
        createdAt,
        updatedAt: createdAt
      }),
      draft
    };
  }

  async update(
    actorUserId: number,
    templateId: string,
    raw: unknown,
    inspect: InspectConversationTemplateDraft
  ): Promise<{
    readonly template: ConversationTemplateSummary;
    readonly draft: ConversationTemplateDraft;
  }> {
    const row = await this.requireTemplateRow(templateId);
    const expectedRevision = draftRevision(raw);
    if (Number(row['draft_revision']) !== expectedRevision)
      throw new Error('CONVERSATION_TEMPLATE_REVISION_CONFLICT');
    const updatedAt = this.now();
    const candidate = parseDraft(raw, templateId, expectedRevision + 1, updatedAt, true);
    assertImmutableSource(row, candidate);
    await this.resources.assertCanUseWorkspace(
      actorUserId,
      candidate.nodeId,
      candidate.workspaceId
    );
    await this.resources.assertCanHostConversationTemplate(candidate.nodeId);
    const draft = await this.normalizeDraft(actorUserId, candidate);
    await requireValidInspection(await inspect(draft, 'VALIDATE'));
    let result: ResultSetHeader;
    try {
      [result] = await withMysqlTransaction(this.database.raw, async (connection) => {
        await lockMysqlUsers(connection, [actorUserId]);
        await this.resources.assertCanManageConversationTemplate(
          actorUserId,
          draft.nodeId,
          draft.workspaceId,
          connection
        );
        const source = await this.lockSourceNode(connection, draft.nodeId);
        await lockMysqlWorkspace(connection, draft.workspaceId, draft.nodeId);
        const result = await connection.execute<ResultSetHeader>(
          `UPDATE conversation_templates
         SET source_node_id=?,source_workspace_id=?,name=?,normalized_name=?,description=?,icon=?,
             draft_revision=?,draft_config=?,updated_by_user_id=?,updated_at=?
         WHERE id=? AND draft_revision=? AND status<>'DELETED'`,
          [
            draft.nodeId,
            draft.workspaceId,
            draft.name,
            normalizeName(draft.name),
            draft.description,
            draft.icon ?? null,
            draft.revision,
            JSON.stringify(draft),
            actorUserId,
            updatedAt,
            templateId,
            expectedRevision
          ]
        );
        if (result[0].affectedRows === 1)
          await this.auditWithConnection(
            connection,
            'conversation_template.updated',
            actorUserId,
            { ...draft, ...source, name: String(row['name']) },
            { revision: draft.revision, before: { name: row['name'] }, after: { name: draft.name } }
          );
        return result;
      });
    } catch (error) {
      if (mysqlErrorCode(error) === 'ER_DUP_ENTRY')
        throw new Error('CONVERSATION_TEMPLATE_NAME_CONFLICT');
      throw error;
    }
    if (result.affectedRows !== 1) throw new Error('CONVERSATION_TEMPLATE_REVISION_CONFLICT');
    return {
      template: conversationTemplateSummarySchema.parse({
        id: templateId,
        nodeId: draft.nodeId,
        name: draft.name,
        description: draft.description,
        ...(draft.icon === undefined ? {} : { icon: draft.icon }),
        status: row['status'],
        currentVersionId:
          row['current_version_id'] === null ? null : String(row['current_version_id']),
        available: row['status'] === 'ACTIVE' && row['current_version_status'] === 'AVAILABLE',
        createdAt: Number(row['created_at']),
        updatedAt
      }),
      draft
    };
  }

  async testDraft(
    actorUserId: number,
    templateId: string,
    raw: unknown,
    inspect: InspectConversationTemplateDraft
  ): Promise<ConversationTemplateSourceInspection> {
    const row = await this.requireTemplateRow(templateId);
    const expectedRevision = draftRevision(raw);
    if (Number(row['draft_revision']) !== expectedRevision)
      throw new Error('CONVERSATION_TEMPLATE_REVISION_CONFLICT');
    const candidate = parseDraft(raw, templateId, expectedRevision + 1, this.now(), true);
    assertImmutableSource(row, candidate);
    await this.resources.assertCanUseWorkspace(
      actorUserId,
      candidate.nodeId,
      candidate.workspaceId
    );
    await this.resources.assertCanHostConversationTemplate(candidate.nodeId);
    const draft = await this.normalizeDraft(actorUserId, candidate);
    const result = conversationTemplateSourceInspectionSchema.parse(
      await inspect(draft, 'DRAFT_TEST')
    );
    await this.audit('conversation_template.tested', actorUserId, draft, {
      revision: draft.revision,
      valid: result.valid,
      ...(result.code === null ? {} : { code: result.code })
    });
    return result;
  }

  publish(
    actorUserId: number,
    templateId: string,
    raw: unknown,
    dispatch: PublishConversationTemplateDraft
  ): Promise<ConversationTemplatePublishJob> {
    return this.publisher.publish(actorUserId, templateId, raw, dispatch);
  }

  publishStatus(
    actorUserId: number,
    templateId: string,
    jobId: string,
    refresh: RefreshConversationTemplatePublish
  ): Promise<ConversationTemplatePublishJob> {
    return this.publisher.publishStatus(actorUserId, templateId, jobId, refresh);
  }

  async disable(actorUserId: number, templateId: string): Promise<void> {
    const row = await this.requireTemplateRow(templateId);
    const versionId =
      row['current_version_id'] === null ? undefined : String(row['current_version_id']);
    if (versionId === undefined) throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE conversation_template_versions SET status='DISABLED'
         WHERE id=? AND template_id=? AND status='AVAILABLE'`,
        [versionId, templateId]
      );
      if (result.affectedRows !== 1) throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
      await connection.execute('UPDATE conversation_templates SET updated_at=? WHERE id=?', [
        this.now(),
        templateId
      ]);
      await this.auditWithConnection(
        connection,
        'conversation_template.disabled',
        actorUserId,
        row,
        { versionId }
      );
      await connection.commit();
      commitMysqlAudits(connection);
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async archive(actorUserId: number, templateId: string): Promise<void> {
    const row = await this.requireTemplateRow(templateId);
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE conversation_templates SET status='ARCHIVED',updated_at=?
       WHERE id=? AND status<>'DELETED'`,
      [this.now(), templateId]
    );
    if (result.affectedRows !== 1) throw new Error('CONVERSATION_TEMPLATE_NOT_FOUND');
    await this.audit('conversation_template.archived', actorUserId, row);
  }

  async remove(actorUserId: number, templateId: string): Promise<void> {
    const row = await this.requireTemplateRow(templateId);
    const now = this.now();
    const connection = await this.database.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE conversation_templates
         SET status='DELETED',deleted_at=?,updated_at=? WHERE id=? AND status<>'DELETED'`,
        [now, now, templateId]
      );
      if (result.affectedRows !== 1) throw new Error('CONVERSATION_TEMPLATE_NOT_FOUND');
      await connection.execute(
        `UPDATE conversation_template_publish_jobs
         SET status='FAILED',error_code='CONVERSATION_TEMPLATE_NOT_FOUND',
             error_summary='The conversation template was deleted.',updated_at=?
         WHERE template_id=? AND status IN ('QUEUED','RUNNING')`,
        [now, templateId]
      );
      await this.auditWithConnection(connection, 'conversation_template.deleted', actorUserId, row);
      await connection.commit();
      commitMysqlAudits(connection);
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  private async requireTemplateRow(
    templateId: string,
    includeDeleted = false
  ): Promise<RowDataPacket> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `${templateDirectorySql()} WHERE template.id=?${includeDeleted ? '' : " AND template.status<>'DELETED'"}`,
      [templateId]
    );
    const row = rows[0];
    if (row === undefined) throw new Error('CONVERSATION_TEMPLATE_NOT_FOUND');
    return row;
  }

  private async lockSourceNode(connection: PoolConnection, nodeId: string): Promise<RowDataPacket> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      'SELECT id,display_name AS nodeName,owner_type,owner_organization_id FROM nodes WHERE id=? FOR SHARE',
      [nodeId]
    );
    if (rows.length !== 1) throw new Error('NODE_NOT_FOUND');
    return rows[0]!;
  }

  private async audit(
    eventType: string,
    actorUserId: number,
    draftOrRow: ConversationTemplateDraft | RowDataPacket,
    metadata: Record<string, unknown> = {}
  ): Promise<void> {
    const context = templateAuditContext(draftOrRow);
    emitAudit(
      this.database,
      resourceAuditEvent(
        {
          eventType,
          actorUserId,
          targetType: 'TEMPLATE',
          targetId: context.templateId,
          nodeId: context.nodeId,
          workspaceId: context.workspaceId
        },
        { ...draftOrRow },
        metadata
      )
    );
  }

  private async auditWithConnection(
    connection: Pick<PoolConnection, 'execute'>,
    eventType: string,
    actorUserId: number,
    draftOrRow: ConversationTemplateDraft | RowDataPacket,
    metadata: Record<string, unknown> = {}
  ): Promise<void> {
    const context = templateAuditContext(draftOrRow);
    emitAuditAfterCommit(
      this.database,
      connection,
      resourceAuditEvent(
        {
          eventType,
          actorUserId,
          targetType: 'TEMPLATE',
          targetId: context.templateId,
          nodeId: context.nodeId,
          workspaceId: context.workspaceId
        },
        { ...draftOrRow },
        metadata
      )
    );
  }

  private async normalizeDraft(
    actorUserId: number,
    draft: ConversationTemplateDraft
  ): Promise<ConversationTemplateDraft> {
    if (draft.connectorIds.length) {
      const options = await this.connectorOptions(actorUserId, draft.nodeId, draft.workspaceId);
      const visible = new Set(options.map((item) => item.id));
      if (draft.connectorIds.some((id) => !visible.has(id)))
        throw new Error('CONVERSATION_TEMPLATE_CONNECTOR_INVALID');
    }
    const available = new Map(
      (await this.models.listTemplateOptionsForNode(draft.nodeId)).map((model) => [
        model.modelId,
        model
      ])
    );
    const allowedModels = draft.allowedModels.map((model) => {
      const authoritative = available.get(model.modelId);
      if (authoritative === undefined) throw new Error('CONVERSATION_TEMPLATE_MODEL_INVALID');
      return authoritative;
    });
    return {
      ...draft,
      allowedModels
    };
  }
}

// Keep deleted versions addressable by existing conversations, but never list them for management.
const adminTemplatePredicate = "template.status<>'DELETED'";

// One global preference, independent of draft revisions and publication. Join before paging.
const templateOrderKey = 'conversation_template_order';
const templateOrderJoin = ` LEFT JOIN system_settings prefs ON prefs.setting_key='${templateOrderKey}'
  LEFT JOIN JSON_TABLE(COALESCE(prefs.setting_value,JSON_ARRAY()), '$[*]'
    COLUMNS (position_index FOR ORDINALITY, template_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$')) AS priority
    ON priority.template_id=template.id AND template.status='ACTIVE'`;
const defaultTemplateOrder =
  'priority.position_index IS NULL,priority.position_index,template.created_at DESC';

function templateDirectorySql(): string {
  return `SELECT template.id,template.source_node_id,template.source_workspace_id,template.name,
                 template.description,template.icon,template.status,template.current_version_id,
                 template.draft_revision,template.draft_config,template.created_at,template.updated_at,
                 node.owner_type,node.owner_organization_id,node.display_name AS nodeName,workspace.display_name AS workspaceName,
                 version.version_number AS current_version_number,
                 version.status AS current_version_status
          FROM conversation_templates template
          JOIN nodes node ON node.id=template.source_node_id
         LEFT JOIN workspaces workspace ON workspace.node_id=template.source_node_id AND workspace.workspace_id=template.source_workspace_id
          LEFT JOIN conversation_template_versions version ON version.id=template.current_version_id`;
}

function parseDraft(
  raw: unknown,
  templateId: string,
  revision: number,
  updatedAt: number,
  updating: boolean
): ConversationTemplateDraft {
  if (!record(raw)) throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
  const keys = updating ? UPDATE_DRAFT_KEYS : CREATE_DRAFT_KEYS;
  if (Object.keys(raw).some((key) => !keys.has(key)))
    throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
  const candidate = { ...raw };
  delete candidate['draftRevision'];
  const parsed = conversationTemplateDraftSchema.safeParse({
    ...candidate,
    templateId,
    revision,
    updatedAt
  });
  if (!parsed.success) throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
  return parsed.data;
}

function draftRevision(raw: unknown): number {
  if (!record(raw)) throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
  const revision = raw['draftRevision'];
  if (!Number.isSafeInteger(revision) || Number(revision) <= 0)
    throw new Error('CONVERSATION_TEMPLATE_INPUT_INVALID');
  return Number(revision);
}

async function requireValidInspection(raw: unknown): Promise<void> {
  const inspection = conversationTemplateSourceInspectionSchema.parse(raw);
  if (!inspection.valid) throw new Error(inspection.code ?? 'CONVERSATION_TEMPLATE_INPUT_INVALID');
}

function templateSummary(row: RowDataPacket): ConversationTemplateSummary {
  const status = row['status'];
  return conversationTemplateSummarySchema.parse({
    id: String(row['id']),
    nodeId: String(row['source_node_id']),
    name: String(row['name']),
    description: String(row['description']),
    ...(row['icon'] === null || row['icon'] === undefined ? {} : { icon: String(row['icon']) }),
    status,
    currentVersionId:
      row['current_version_id'] === null || row['current_version_id'] === undefined
        ? null
        : String(row['current_version_id']),
    available: status === 'ACTIVE' && row['current_version_status'] === 'AVAILABLE',
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at'])
  });
}

function adminTemplateSummary(row: RowDataPacket): AdminConversationTemplateSummary {
  const summary = templateSummary(row);
  const publishedVersion =
    row['current_version_number'] === null || row['current_version_number'] === undefined
      ? null
      : Number(row['current_version_number']);
  if (
    (summary.currentVersionId === null) !== (publishedVersion === null) ||
    (publishedVersion !== null &&
      (!Number.isSafeInteger(publishedVersion) || publishedVersion <= 0))
  )
    throw new Error('CONVERSATION_TEMPLATE_RESPONSE_INVALID');
  return {
    ...summary,
    draftRevision: Number(row['draft_revision']),
    publishedVersion
  };
}

function draftFromRow(row: RowDataPacket): ConversationTemplateDraft {
  const value = jsonValue(row['draft_config']);
  return persistedConversationTemplateDraftSchema.parse(value);
}

function assertImmutableSource(row: RowDataPacket, draft: ConversationTemplateDraft): void {
  if (
    draft.nodeId !== String(row['source_node_id']) ||
    draft.workspaceId !== String(row['source_workspace_id'])
  )
    throw new Error('CONVERSATION_TEMPLATE_SOURCE_IMMUTABLE');
}

function templateVersion(row: RowDataPacket): ConversationTemplateVersion {
  return conversationTemplateVersionSchema.parse({
    id: String(row['id']),
    templateId: String(row['template_id']),
    version: Number(row['version_number']),
    status: row['status'],
    contentHash: String(row['content_hash']),
    manifestHash: String(row['manifest_hash']),
    mcpConfigHash: String(row['mcp_config_hash']),
    fileCount: Number(row['file_count']),
    totalBytes: Number(row['total_bytes']),
    hostPolicyVersion: Number(row['host_policy_version']),
    publishedByUserId: Number(row['published_by_user_id']),
    publishedAt: Number(row['published_at'])
  });
}

function templateAuditContext(draftOrRow: ConversationTemplateDraft | RowDataPacket): {
  readonly templateId: string;
  readonly nodeId: string;
  readonly workspaceId: string;
} {
  if ('templateId' in draftOrRow)
    return {
      templateId: draftOrRow.templateId,
      nodeId: draftOrRow.nodeId,
      workspaceId: draftOrRow.workspaceId
    };
  return {
    templateId: String(draftOrRow['id']),
    nodeId: String(draftOrRow['source_node_id']),
    workspaceId: String(draftOrRow['source_workspace_id'])
  };
}

function normalizeName(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

function jsonValue(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function mysqlErrorCode(error: unknown): string | undefined {
  return record(error) && typeof error['code'] === 'string' ? error['code'] : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
