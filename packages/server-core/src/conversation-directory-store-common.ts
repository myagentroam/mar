import { WorkSubscriptions } from './work-subscriptions.js';
import { pauseConversationTasks } from './conversation-automation-store.js';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type {
  Conversation,
  ConversationMetadataUpdateInput,
  ConversationProject
} from '@myagentroam/protocol';

export type {
  ConversationDirectoryChange,
  Conversation,
  ConversationLocation,
  ConversationProject
} from '@myagentroam/protocol';

export type ConversationTitleSource = Conversation['titleSource'];
export type ConversationDirectoryPatch = Omit<ConversationMetadataUpdateInput, 'conversationId'>;

export interface ConversationDirectoryFilter {
  readonly query?: string | undefined;
  readonly scope?: 'project' | 'ungrouped' | 'activity' | 'quick-open' | undefined;
  readonly projectId?: string | undefined;
}

export interface ConversationDirectoryCursorKey {
  readonly score?: number | undefined;
  readonly pinned: boolean;
  readonly sortAt: number;
  readonly nodeId: string;
  readonly conversationId: string;
}

export interface ConversationProjectCursorKey {
  readonly pinned: boolean;
  readonly sortAt: number;
  readonly id: string;
}

export interface ConversationProjectPatch {
  readonly name?: string | undefined;
  readonly pinned?: boolean | undefined;
}

export type DirectoryMutation = {
  readonly changed: boolean;
  readonly item: Conversation | null;
  readonly userId: number;
  readonly nodeId: string;
  readonly conversationId: string;
  readonly directoryVersion: number;
};

export type DirectoryRow = RowDataPacket & {
  user_id: number | string;
  node_id: string;
  conversation_id: string;
  template_id: string;
  template_name: string;
  title: string;
  title_source: ConversationTitleSource;
  title_final: number | string;
  collaboration_revision: number | string | null;
  pinned_at: number | string | null;
  created_at: number | string;
  last_activity_at: number | string;
  updated_at: number | string;
  project_id: string | null;
  source_version: number | string;
  directory_version: number | string;
};

export type ProjectRow = RowDataPacket & {
  id: string;
  owner_user_id: number | string;
  name: string;
  pinned_at: number | string | null;
  created_at: number | string;
};

export interface IntentRow extends RowDataPacket {
  template_id: string;
  project_id: string | null;
  conversation_id: string | null;
}

export interface VersionRow extends RowDataPacket {
  source_version: number | string;
  directory_version: number | string;
}

export const DIRECTORY_COLUMNS = `user_id,node_id,conversation_id,template_id,template_name,title,title_source,
  title_final,pinned_at,created_at,last_activity_at,updated_at,project_id,source_version,directory_version,collaboration_revision`;

export interface LockedDirectory {
  readonly item: Conversation;
  readonly sourceVersion: number;
  readonly directoryVersion: number;
  readonly titleFinal: boolean;
}

export async function lockDirectory(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number,
  nodeId: string,
  conversationId: string
): Promise<LockedDirectory | null> {
  const [rows] = await connection.execute<DirectoryRow[]>(
    `SELECT ${DIRECTORY_COLUMNS} FROM conversation_directory
     WHERE user_id=? AND node_id=? AND conversation_id=? FOR UPDATE`,
    [userId, nodeId, conversationId]
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        item: toDirectoryItem(row),
        sourceVersion: asSafeNumber(row.source_version),
        directoryVersion: asSafeNumber(row.directory_version),
        titleFinal: Boolean(asSafeNumber(row.title_final))
      };
}

export async function readLockedItem(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number,
  nodeId: string,
  conversationId: string
): Promise<Conversation> {
  const [rows] = await connection.execute<DirectoryRow[]>(
    `SELECT ${DIRECTORY_COLUMNS} FROM conversation_directory
     WHERE user_id=? AND node_id=? AND conversation_id=?`,
    [userId, nodeId, conversationId]
  );
  if (rows[0] === undefined) throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
  return toDirectoryItem(rows[0]);
}

export async function lockProject(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number,
  projectId: string,
  lock: 'SHARE' | 'UPDATE' = 'UPDATE'
): Promise<ConversationProject | null> {
  const [rows] = await connection.execute<ProjectRow[]>(
    `SELECT id,owner_user_id,name,pinned_at,created_at FROM conversation_projects
     WHERE owner_user_id=? AND id=? FOR ${lock}`,
    [userId, projectId]
  );
  return rows[0] === undefined ? null : toProject(rows[0]);
}

export async function lockTombstone(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number,
  nodeId: string,
  conversationId: string
): Promise<VersionRow | null> {
  const [rows] = await connection.execute<VersionRow[]>(
    `SELECT source_version,directory_version FROM conversation_directory_tombstones
     WHERE user_id=? AND node_id=? AND conversation_id=? FOR UPDATE`,
    [userId, nodeId, conversationId]
  );
  return rows[0] ?? null;
}

export type SourceCleanup = (
  db: Pick<PoolConnection, 'execute'>,
  source: { userId: number; nodeId: string; conversationId: string }
) => Promise<void>;
export async function deleteDirectoryRow(
  connection: Pick<PoolConnection, 'execute'>,
  input: {
    readonly userId: number;
    readonly nodeId: string;
    readonly conversationId: string;
    readonly sourceVersion: number;
    readonly directoryVersion: number;
  },
  cleanup?: SourceCleanup
): Promise<void> {
  const { userId, nodeId, conversationId, sourceVersion, directoryVersion } = input;
  await connection.execute(
    `INSERT INTO conversation_directory_tombstones
     (user_id,node_id,conversation_id,source_version,directory_version) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE source_version=GREATEST(source_version,VALUES(source_version)),
       directory_version=VALUES(directory_version)`,
    [userId, nodeId, conversationId, sourceVersion, directoryVersion]
  );
  await pauseConversationTasks(connection, input, true);
  await connection.execute(
    'UPDATE personal_agents SET revision=revision+1,node_id=NULL,conversation_id=NULL WHERE user_id=? AND node_id=? AND conversation_id=?',
    [userId, nodeId, conversationId]
  );
  await cleanup?.(connection, input);
  await WorkSubscriptions.retireSource(connection, userId, nodeId, conversationId);
  await connection.execute(
    'DELETE FROM conversation_directory WHERE user_id=? AND node_id=? AND conversation_id=?',
    [userId, nodeId, conversationId]
  );
  await connection.execute(
    `DELETE FROM conversation_create_intents
     WHERE user_id=? AND node_id=? AND conversation_id=?`,
    [userId, nodeId, conversationId]
  );
}

export function toDirectoryItem(row: DirectoryRow): Conversation {
  return {
    id: row.conversation_id,
    nodeId: row.node_id,
    templateId: row.template_id,
    templateName: row.template_name,
    title: row.title,
    titleSource: row.title_source,
    agentCollaboration: row.collaboration_revision != null,
    pinnedAt: nullableSafeNumber(row.pinned_at),
    createdAt: asSafeNumber(row.created_at),
    lastActivityAt: asSafeNumber(row.last_activity_at),
    updatedAt: asSafeNumber(row.updated_at),
    activity: { status: 'IDLE', version: 0, updatedAt: 0 },
    projectId: row.project_id,
    directoryVersion: asSafeNumber(row.directory_version)
  };
}

export function toProject(row: ProjectRow): ConversationProject {
  return {
    id: row.id,
    name: row.name,
    pinnedAt: nullableSafeNumber(row.pinned_at),
    createdAt: asSafeNumber(row.created_at)
  };
}

export function asSafeNumber(value: number | string): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
  return number;
}

export function nullableSafeNumber(value: number | string | null): number | null {
  return value === null ? null : asSafeNumber(value);
}

export function requireNextVersion(current: number, received: number): void {
  if (received !== current + 1) throw new Error('CONVERSATION_CHANGE_VERSION_GAP');
}

export function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ER_DUP_ENTRY'
  );
}
