import { WorkSubscriptions } from './work-subscriptions.js';
import { directoryGrant } from './collaboration-grant.js';
import { removeMemorySource } from './memory/memory-store.js';
import { QUICK_OPEN_SCORE, type ConversationDirectoryItem } from '@myagentroam/protocol';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { withMysqlTransaction } from './mysql-reference-store.js';
import {
  DIRECTORY_COLUMNS,
  asSafeNumber,
  deleteDirectoryRow,
  type SourceCleanup,
  lockDirectory,
  lockProject,
  lockTombstone,
  nullableSafeNumber,
  toDirectoryItem,
  type DirectoryRow,
  type ConversationDirectoryCursorKey,
  type ConversationDirectoryFilter,
  type Conversation,
  type ConversationDirectoryPatch,
  type ConversationLocation,
  type LockedDirectory,
  type DirectoryMutation
} from './conversation-directory-store-common.js';

interface DirectoryLocationRow extends DirectoryRow {
  joined_project_id: string | null;
  joined_project_name: string | null;
  joined_project_pinned_at: number | string | null;
  joined_project_created_at: number | string | null;
}

const DIRECTORY_LOCATION_COLUMNS = DIRECTORY_COLUMNS.split(',')
  .map((column) => `d.${column.trim()}`)
  .join(',');

/** Owns directory reads and user metadata writes; all reads are scoped by user ID in SQL. */
export class ConversationEntryStore {
  constructor(
    private readonly pool: Pool,
    private readonly cleanup?: SourceCleanup
  ) {}

  // MySQL decides membership using the directory collation. Only literal case-insensitive
  // matches earn the exact/prefix bonus; accent-equivalent hits keep substring relevance.
  private async rankedTitleBatch(
    userId: number,
    query: string,
    after: ConversationDirectoryCursorKey | undefined,
    limit: number
  ): Promise<ConversationDirectoryItem[]> {
    // INSTR can miss accent-equivalent substrings even under utf8mb4_0900_ai_ci.
    const pattern = '%' + query.replace(/[!%_]/gu, '!$&') + '%';
    const [rows] = await this.pool.execute<
      (DirectoryRow & { score: NonNullable<ConversationDirectoryItem['score']> })[]
    >(
      `SELECT ${DIRECTORY_COLUMNS}, CASE
          WHEN CAST(LOWER(title) AS BINARY) = CAST(LOWER(?) AS BINARY) THEN ${QUICK_OPEN_SCORE.exact}
          WHEN INSTR(CAST(LOWER(title) AS BINARY), LOWER(?)) = 1 THEN ${QUICK_OPEN_SCORE.prefix}
          ELSE ${QUICK_OPEN_SCORE.substring} END AS score
       FROM conversation_directory WHERE user_id=? AND title LIKE ? ESCAPE '!'
       ${after ? 'HAVING (score,last_activity_at,node_id,conversation_id) < (?,?,?,?)' : ''}
       ORDER BY score DESC,last_activity_at DESC,node_id DESC,conversation_id DESC LIMIT ?`,
      [
        query,
        query,
        userId,
        pattern,
        // Directory cursors are bound to the same ranked scope and query.
        ...(after ? [after.score!, after.sortAt, after.nodeId, after.conversationId] : []),
        String(limit)
      ]
    );
    return rows.map((row) => ({ ...toDirectoryItem(row), score: row.score }));
  }

  async listDirectoryBatch(
    userId: number,
    filter: ConversationDirectoryFilter,
    after: ConversationDirectoryCursorKey | undefined,
    limit: number
  ): Promise<ConversationDirectoryItem[]> {
    if (filter.scope === 'quick-open')
      return this.rankedTitleBatch(userId, filter.query!, after, limit);
    const conditions = ['user_id=?'];
    const values: (number | string)[] = [userId];
    if (filter.query !== undefined) {
      // Match literal substrings before the keyset limit.
      conditions.push('INSTR(title,?) > 0');
      values.push(filter.query);
    }
    if (filter.scope === 'ungrouped') conditions.push('project_id IS NULL');
    if (filter.scope === 'project') {
      conditions.push('project_id=?');
      values.push(filter.projectId!);
    }
    const byActivity = filter.scope === 'activity';
    if (byActivity && after) {
      conditions.push('(last_activity_at,node_id,conversation_id) < (?,?,?)');
      values.push(after.sortAt, after.nodeId, after.conversationId);
    } else if (after !== undefined) {
      conditions.push(`(
        (pinned_at IS NULL) > ? OR
        ((pinned_at IS NULL) = ? AND (
          (CASE WHEN pinned_at IS NULL THEN last_activity_at ELSE pinned_at END) < ? OR
          ((CASE WHEN pinned_at IS NULL THEN last_activity_at ELSE pinned_at END) = ? AND (
            node_id < ? OR (node_id = ? AND conversation_id < ?)
          ))
        ))
      )`);
      const rank = after.pinned ? 0 : 1;
      values.push(
        rank,
        rank,
        after.sortAt,
        after.sortAt,
        after.nodeId,
        after.nodeId,
        after.conversationId
      );
    }
    values.push(String(limit));
    const [rows] = await this.pool.execute<DirectoryRow[]>(
      `SELECT ${DIRECTORY_COLUMNS} FROM conversation_directory
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${byActivity ? 'last_activity_at DESC' : '(pinned_at IS NULL) ASC, (CASE WHEN pinned_at IS NULL THEN last_activity_at ELSE pinned_at END) DESC'},
         node_id DESC,conversation_id DESC
       LIMIT ?`,
      values
    );
    return rows.map(toDirectoryItem);
  }

  async readBaseline(userId: number, nodeId: string, conversationId: string) {
    const [rows] = await this.pool.execute<DirectoryRow[]>(
      'SELECT template_id,source_version FROM conversation_directory WHERE user_id=? AND node_id=? AND conversation_id=?',
      [userId, nodeId, conversationId]
    );
    const row = rows[0];
    return row && { templateId: row.template_id, sourceVersion: asSafeNumber(row.source_version) };
  }

  async getDirectoryItem(
    userId: number,
    nodeId: string,
    conversationId: string,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<Conversation | null> {
    const executor = connection ?? this.pool;
    const [rows] = await executor.execute<DirectoryRow[]>(
      `SELECT ${DIRECTORY_COLUMNS} FROM conversation_directory
       WHERE user_id=? AND node_id=? AND conversation_id=?`,
      [userId, nodeId, conversationId]
    );
    return rows[0] === undefined ? null : toDirectoryItem(rows[0]);
  }

  async getDirectoryLocation(
    userId: number,
    nodeId: string,
    conversationId: string
  ): Promise<ConversationLocation | null> {
    const [rows] = await this.pool.execute<DirectoryLocationRow[]>(
      `SELECT ${DIRECTORY_LOCATION_COLUMNS},p.id AS joined_project_id,
         p.name AS joined_project_name,p.pinned_at AS joined_project_pinned_at,
         p.created_at AS joined_project_created_at
       FROM conversation_directory d
       LEFT JOIN conversation_projects p ON p.owner_user_id=d.user_id AND p.id=d.project_id
       WHERE d.user_id=? AND d.node_id=? AND d.conversation_id=?`,
      [userId, nodeId, conversationId]
    );
    const row = rows[0];
    if (row === undefined) return null;
    const project =
      row.joined_project_id === null
        ? null
        : {
            id: row.joined_project_id,
            name: row.joined_project_name!,
            pinnedAt: nullableSafeNumber(row.joined_project_pinned_at),
            createdAt: asSafeNumber(row.joined_project_created_at!)
          };
    return { conversation: toDirectoryItem(row), project };
  }

  async updateConversation(
    userId: number,
    nodeId: string,
    conversationId: string,
    patch: ConversationDirectoryPatch,
    now: number,
    expectedTemplateId: string
  ): Promise<DirectoryMutation> {
    return withMysqlTransaction(this.pool, async (connection) => {
      if (patch.projectId !== undefined && patch.projectId !== null) {
        const project = await lockProject(connection, userId, patch.projectId, 'SHARE');
        if (project === null) throw new Error('CONVERSATION_PROJECT_NOT_FOUND');
      }
      const current = await lockDirectory(connection, userId, nodeId, conversationId);
      if (current === null) throw new Error('CONVERSATION_NOT_FOUND');
      if (current.item.templateId !== expectedTemplateId)
        throw new Error('CONVERSATION_NOT_AUTHORIZED');
      if (patch.agentCollaboration) {
        // Binding changes lock this same entry first. Never leave a dormant grant on a PA.
        const [bound] = await connection.execute<DirectoryRow[]>(
          'SELECT user_id FROM personal_agents WHERE user_id=? AND node_id=? AND conversation_id=? FOR UPDATE',
          [userId, nodeId, conversationId]
        );
        if (bound.length) throw new Error('PERSONAL_AGENT_REVISION_CONFLICT');
      }
      return updateLockedConversation(connection, userId, current, patch, now);
    });
  }

  async removeConversation(
    userId: number,
    nodeId: string,
    conversationId: string
  ): Promise<DirectoryMutation> {
    return withMysqlTransaction(this.pool, async (connection) => {
      const current = await lockDirectory(connection, userId, nodeId, conversationId);
      if (current === null) {
        const tombstone = await lockTombstone(connection, userId, nodeId, conversationId);
        if (tombstone !== null)
          return {
            changed: false,
            item: null,
            userId,
            nodeId,
            conversationId,
            directoryVersion: asSafeNumber(tombstone.directory_version)
          };
        throw new Error('CONVERSATION_NOT_FOUND');
      }
      const directoryVersion = current.directoryVersion + 1;
      await deleteDirectoryRow(
        connection,
        {
          userId,
          nodeId,
          conversationId,
          sourceVersion: current.sourceVersion,
          directoryVersion
        },
        this.cleanup
      );
      return {
        changed: true,
        item: null,
        userId,
        nodeId,
        conversationId,
        directoryVersion
      };
    });
  }
}

/** Apply metadata to a locked entry after the caller has locked any destination project. */
export async function updateLockedConversation(
  connection: PoolConnection,
  userId: number,
  current: LockedDirectory,
  patch: ConversationDirectoryPatch,
  now: number
): Promise<DirectoryMutation> {
  const { nodeId, id: conversationId } = current.item;
  let title = current.item.title;
  let titleSource = current.item.titleSource;
  let titleFinal = current.titleFinal;
  let pinnedAt = current.item.pinnedAt;
  let projectId = current.item.projectId;
  if (patch.title !== undefined) {
    title = patch.title;
    titleSource = 'CUSTOM';
    titleFinal = true;
  }
  if (patch.pinned !== undefined) pinnedAt = patch.pinned ? (pinnedAt ?? now) : null;
  if (patch.projectId !== undefined) projectId = patch.projectId;
  const agentCollaboration = patch.agentCollaboration ?? current.item.agentCollaboration ?? false;
  const grantChanged = agentCollaboration !== current.item.agentCollaboration;
  const changed =
    grantChanged ||
    title !== current.item.title ||
    titleSource !== current.item.titleSource ||
    titleFinal !== current.titleFinal ||
    pinnedAt !== current.item.pinnedAt ||
    projectId !== current.item.projectId;
  const directoryVersion = changed ? current.directoryVersion + 1 : current.directoryVersion;
  if (changed)
    await connection.execute(
      `UPDATE conversation_directory
           SET title=?,title_source=?,title_final=?,pinned_at=?,project_id=?,updated_at=?,directory_version=?,
             collaboration_revision=IF(?, ?, collaboration_revision)
           WHERE user_id=? AND node_id=? AND conversation_id=?`,
      [
        title,
        titleSource,
        titleFinal ? 1 : 0,
        pinnedAt,
        projectId,
        now,
        directoryVersion,
        grantChanged,
        // Keep ordinary grants disjoint from the existing PA counter on the positive integer wire.
        agentCollaboration ? directoryGrant(directoryVersion) : null,
        userId,
        nodeId,
        conversationId
      ]
    );
  if (grantChanged && !agentCollaboration)
    await WorkSubscriptions.retireSource(connection, userId, nodeId, conversationId);
  if (projectId !== current.item.projectId)
    await removeMemorySource(connection, { userId, nodeId, conversationId });
  const item: Conversation = {
    id: current.item.id,
    agentCollaboration,
    nodeId,
    templateId: current.item.templateId,
    templateName: current.item.templateName,
    title,
    titleSource,
    pinnedAt,
    createdAt: current.item.createdAt,
    lastActivityAt: current.item.lastActivityAt,
    updatedAt: changed ? now : current.item.updatedAt,
    activity: { status: 'IDLE', version: 0, updatedAt: 0 },
    projectId,
    directoryVersion
  };
  return { changed, item, userId, nodeId, conversationId, directoryVersion };
}
