import { WorkSubscriptions } from './work-subscriptions.js';
import { pauseConversationTasks } from './conversation-automation-store.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { withMysqlTransaction } from './mysql-reference-store.js';
import {
  asSafeNumber,
  deleteDirectoryRow,
  type SourceCleanup,
  lockDirectory,
  lockProject,
  lockTombstone,
  readLockedItem,
  requireNextVersion,
  type ConversationDirectoryChange,
  type Conversation,
  type DirectoryMutation,
  type IntentRow
} from './conversation-directory-store-common.js';

// The create response and the durable outbox must assign the same title, exactly once.
async function forkTitle(
  connection: PoolConnection,
  userId: number,
  nodeId: string,
  sourceId: string
) {
  const source = await lockDirectory(connection, userId, nodeId, sourceId);
  const base = (source?.item.title ?? 'New conversation').replace(/ \(Copy \d+\)$/u, '');
  const [rows] = await connection.execute<(RowDataPacket & { title: string })[]>(
    `SELECT title FROM conversation_directory WHERE user_id=? AND node_id=? AND title LIKE '% (Copy %)'`,
    [userId, nodeId]
  );
  const taken = new Set(rows.map((row) => row.title));
  for (let n = 1; ; n++) {
    const suffix = ` (Copy ${n})`;
    const title = base.slice(0, 160 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '') + suffix;
    if (!taken.has(title)) return title;
  }
}

/** Applies the ordered Node change stream and retains minimal deletion version tombstones. */
export class ConversationChangeStore {
  constructor(
    private readonly pool: Pool,
    private readonly cleanup?: SourceCleanup
  ) {}

  async applyNodeChange(
    nodeId: string,
    change: ConversationDirectoryChange,
    now: number
  ): Promise<DirectoryMutation> {
    return withMysqlTransaction(this.pool, async (connection) => {
      const userId = change.userId;
      // Serialize the response and outbox on the existing intent before either locks
      // the missing directory key: two gap locks would block the winning INSERT.
      let intent: IntentRow | undefined;
      // A retired owner cannot accept a replay from an offline Node. Do not recreate directory rows.
      const [owner] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM users WHERE id=? FOR ${change.kind === 'created' && change.forkSourceId ? 'UPDATE' : 'SHARE'}`,
        [userId]
      );
      if (!owner.length)
        return {
          changed: false,
          item: null,
          userId,
          nodeId,
          conversationId: change.conversationId,
          directoryVersion: change.version
        };
      let projectId: string | null = null;
      if (change.kind === 'created' && change.version === 1) {
        const [intents] = await connection.execute<IntentRow[]>(
          `SELECT template_id,project_id,conversation_id FROM conversation_create_intents
           WHERE user_id=? AND node_id=? AND client_request_id=? FOR UPDATE`,
          [userId, nodeId, change.clientRequestId]
        );
        intent = intents[0];
        if (intent?.conversation_id === change.conversationId) {
          // Deletion removes the binding atomically. Read the committed item without
          // taking the directory lock in the opposite order to deletion.
          const item = await readLockedItem(connection, userId, nodeId, change.conversationId);
          return {
            changed: false,
            item,
            userId,
            nodeId,
            conversationId: change.conversationId,
            directoryVersion: item.directoryVersion
          };
        }
        if (intent?.conversation_id === null && intent.template_id === change.templateId) {
          // Project moves and deletion also acquire the project before directory rows.
          if (
            intent.project_id !== null &&
            (await lockProject(connection, userId, intent.project_id, 'SHARE')) !== null
          )
            projectId = intent.project_id;
        }
      }
      const current = await lockDirectory(connection, userId, nodeId, change.conversationId);
      const tombstone = await lockTombstone(connection, userId, nodeId, change.conversationId);
      if (tombstone !== null) {
        const sourceVersion = asSafeNumber(tombstone.source_version);
        if (change.version <= sourceVersion)
          return {
            changed: false,
            item: null,
            userId,
            nodeId,
            conversationId: change.conversationId,
            directoryVersion: asSafeNumber(tombstone.directory_version)
          };
        requireNextVersion(sourceVersion, change.version);
        await connection.execute(
          `UPDATE conversation_directory_tombstones SET source_version=?
           WHERE user_id=? AND node_id=? AND conversation_id=?`,
          [change.version, userId, nodeId, change.conversationId]
        );
        return {
          changed: false,
          item: null,
          userId,
          nodeId,
          conversationId: change.conversationId,
          directoryVersion: asSafeNumber(tombstone.directory_version)
        };
      }

      if (current === null) {
        if (change.kind !== 'created' || change.version !== 1)
          throw new Error(
            change.version > 1 ? 'CONVERSATION_CHANGE_VERSION_GAP' : 'CONVERSATION_NOT_FOUND'
          );
        if (intent === undefined || intent.template_id !== change.templateId)
          throw new Error('CONVERSATION_NOT_AUTHORIZED');
        if (intent.conversation_id !== null) throw new Error('CONVERSATION_CREATE_INTENT_CONFLICT');
        const title = change.forkSourceId
          ? await forkTitle(connection, userId, nodeId, change.forkSourceId)
          : undefined;
        await connection.execute(
          `INSERT INTO conversation_directory
           (user_id,node_id,conversation_id,template_id,template_name,title,title_source,title_final,
            pinned_at,created_at,last_activity_at,updated_at,project_id,source_version,directory_version)
           VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?, ?,1,1)`,
          [
            userId,
            nodeId,
            change.conversationId,
            change.templateId,
            change.templateName,
            title ?? 'New conversation',
            title ? 'AUTO' : 'DEFAULT',
            title ? 1 : 0,
            change.createdAt,
            change.createdAt,
            now,
            projectId
          ]
        );
        await connection.execute(
          `UPDATE conversation_create_intents SET conversation_id=?,pending_attempts=0
           WHERE user_id=? AND node_id=? AND client_request_id=?`,
          [change.conversationId, userId, nodeId, change.clientRequestId]
        );
        const item = await readLockedItem(connection, userId, nodeId, change.conversationId);
        return {
          changed: true,
          item,
          userId,
          nodeId,
          conversationId: change.conversationId,
          directoryVersion: 1
        };
      }

      if (change.version <= current.sourceVersion)
        return {
          changed: false,
          item: current.item,
          userId,
          nodeId,
          conversationId: change.conversationId,
          directoryVersion: current.directoryVersion
        };
      requireNextVersion(current.sourceVersion, change.version);

      if (change.kind === 'created') throw new Error('CONVERSATION_CREATE_INTENT_CONFLICT');
      if (change.kind !== 'template' && change.templateId !== current.item.templateId)
        throw new Error('CONVERSATION_TEMPLATE_CONFLICT');

      if (change.kind === 'deleted') {
        const directoryVersion = current.directoryVersion + 1;
        await deleteDirectoryRow(
          connection,
          {
            userId,
            nodeId,
            conversationId: change.conversationId,
            sourceVersion: change.version,
            directoryVersion
          },
          this.cleanup
        );
        return {
          changed: true,
          item: null,
          userId,
          nodeId,
          conversationId: change.conversationId,
          directoryVersion
        };
      }

      let title = current.item.title;
      let titleSource = current.item.titleSource;
      let titleFinal = current.titleFinal;
      let templateId = current.item.templateId;
      let templateName = current.item.templateName;
      let lastActivityAt = current.item.lastActivityAt;
      if (change.kind === 'title') {
        if (titleSource !== 'CUSTOM' && !titleFinal) {
          title = change.title;
          titleSource = 'AUTO';
          titleFinal = change.final;
        }
      } else if (change.kind === 'activity') {
        lastActivityAt = Math.max(lastActivityAt, change.lastActivityAt);
      } else if (change.kind === 'template') {
        if (change.previousTemplateId !== templateId)
          throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
        await pauseConversationTasks(
          connection,
          { userId, nodeId, conversationId: change.conversationId },
          false
        );
        templateId = change.templateId;
        templateName = change.templateName;
      }
      if (templateId !== current.item.templateId && current.item.agentCollaboration)
        await WorkSubscriptions.retireSource(connection, userId, nodeId, change.conversationId);
      const directoryVersion = current.directoryVersion + 1;
      await connection.execute(
        `UPDATE conversation_directory SET template_id=?,template_name=?,title=?,title_source=?,
         title_final=?,last_activity_at=?,updated_at=?,source_version=?,directory_version=?,
         collaboration_revision=IF(?,NULL,collaboration_revision)
         WHERE user_id=? AND node_id=? AND conversation_id=?`,
        [
          templateId,
          templateName,
          title,
          titleSource,
          titleFinal ? 1 : 0,
          lastActivityAt,
          now,
          change.version,
          directoryVersion,
          templateId !== current.item.templateId,
          userId,
          nodeId,
          change.conversationId
        ]
      );
      const item: Conversation = {
        ...current.item,
        ...(templateId !== current.item.templateId ? { agentCollaboration: false } : {}),
        templateId,
        templateName,
        title,
        titleSource,
        lastActivityAt,
        updatedAt: now,
        directoryVersion
      };
      return {
        changed: true,
        item,
        userId,
        nodeId,
        conversationId: change.conversationId,
        directoryVersion
      };
    });
  }
}
