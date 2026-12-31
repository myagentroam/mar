import { clearProjectMemory } from './memory/memory-store.js';
import type { Pool } from 'mysql2/promise';
import { withMysqlTransaction } from './mysql-reference-store.js';
import {
  isDuplicateKey,
  lockProject,
  toProject,
  type ConversationProject,
  type ConversationProjectCursorKey,
  type ConversationProjectPatch,
  type ProjectRow
} from './conversation-directory-store-common.js';

/** Owns project CRUD, project pagination, and atomic project deletion/un-grouping. */
export class ConversationProjectStore {
  constructor(private readonly pool: Pool) {}

  async listProjectsBatch(
    userId: number,
    after: ConversationProjectCursorKey | undefined,
    limit: number
  ): Promise<ConversationProject[]> {
    const values: (number | string)[] = [userId];
    let afterSql = '';
    if (after !== undefined) {
      afterSql = ` AND (
        (pinned_at IS NULL) > ? OR
        ((pinned_at IS NULL) = ? AND (
          (CASE WHEN pinned_at IS NULL THEN created_at ELSE pinned_at END) < ? OR
          ((CASE WHEN pinned_at IS NULL THEN created_at ELSE pinned_at END) = ? AND id < ?)
        ))
      )`;
      values.push(after.pinned ? 0 : 1, after.pinned ? 0 : 1, after.sortAt, after.sortAt, after.id);
    }
    values.push(String(limit));
    const [rows] = await this.pool.execute<ProjectRow[]>(
      `SELECT id,owner_user_id,name,pinned_at,created_at FROM conversation_projects
       WHERE owner_user_id=?${afterSql}
       ORDER BY (pinned_at IS NULL) ASC,
         (CASE WHEN pinned_at IS NULL THEN created_at ELSE pinned_at END) DESC,id DESC
       LIMIT ?`,
      values
    );
    return rows.map(toProject);
  }

  async getProjects(userId: number, ids: readonly string[]): Promise<ConversationProject[]> {
    if (!ids.length) return [];
    const [rows] = await this.pool.execute<ProjectRow[]>(
      `SELECT id,owner_user_id,name,pinned_at,created_at FROM conversation_projects WHERE owner_user_id=? AND id IN (${ids.map(() => '?').join(',')})`,
      [userId, ...ids]
    );
    return rows.map(toProject);
  }

  async getProject(userId: number, projectId: string): Promise<ConversationProject | null> {
    const [rows] = await this.pool.execute<ProjectRow[]>(
      'SELECT id,owner_user_id,name,pinned_at,created_at FROM conversation_projects WHERE owner_user_id=? AND id=?',
      [userId, projectId]
    );
    return rows[0] === undefined ? null : toProject(rows[0]);
  }

  async createProject(
    userId: number,
    project: { readonly id: string; readonly name: string; readonly createdAt: number }
  ): Promise<ConversationProject> {
    try {
      const [result] = await this.pool.execute<import('mysql2/promise').ResultSetHeader>(
        'INSERT INTO conversation_projects (id,owner_user_id,name,pinned_at,created_at) SELECT ?,id,?,NULL,? FROM users WHERE id=? AND enabled=1 FOR SHARE',
        [project.id, project.name, project.createdAt, userId]
      );
      if (!result.affectedRows) throw Error('USER_NOT_FOUND');
    } catch (error) {
      if (isDuplicateKey(error)) throw new Error('CONVERSATION_PROJECT_NAME_CONFLICT');
      throw error;
    }
    return { ...project, pinnedAt: null };
  }

  async updateProject(
    userId: number,
    projectId: string,
    patch: ConversationProjectPatch,
    now: number
  ): Promise<ConversationProject> {
    try {
      return await withMysqlTransaction(this.pool, async (connection) => {
        const project = await lockProject(connection, userId, projectId);
        if (project === null) throw new Error('CONVERSATION_PROJECT_NOT_FOUND');
        const name = patch.name ?? project.name;
        const pinnedAt =
          patch.pinned === undefined
            ? project.pinnedAt
            : patch.pinned
              ? (project.pinnedAt ?? now)
              : null;
        if (name !== project.name || pinnedAt !== project.pinnedAt) {
          await connection.execute(
            'UPDATE conversation_projects SET name=?,pinned_at=? WHERE owner_user_id=? AND id=?',
            [name, pinnedAt, userId, projectId]
          );
        }
        return { ...project, name, pinnedAt };
      });
    } catch (error) {
      if (isDuplicateKey(error)) throw new Error('CONVERSATION_PROJECT_NAME_CONFLICT');
      throw error;
    }
  }

  async deleteProject(userId: number, projectId: string, now: number): Promise<void> {
    await withMysqlTransaction(this.pool, async (connection) => {
      const project = await lockProject(connection, userId, projectId);
      if (project === null) throw new Error('CONVERSATION_PROJECT_NOT_FOUND');
      await clearProjectMemory(connection, userId, projectId);
      await connection.execute(
        `UPDATE conversation_directory
         SET project_id=NULL,directory_version=directory_version+1,updated_at=?
         WHERE user_id=? AND project_id=?`,
        [now, userId, projectId]
      );
      await connection.execute('DELETE FROM conversation_projects WHERE owner_user_id=? AND id=?', [
        userId,
        projectId
      ]);
    });
  }
}
