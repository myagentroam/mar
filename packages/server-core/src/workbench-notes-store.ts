import {
  emptyWorkbenchNotes,
  workbenchNotesSchema,
  type WorkbenchNotes
} from '@myagentroam/protocol';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

/** Owns the account's notes and their atomic revision, independent of Workspace and Node. */
export class WorkbenchNotesStore {
  constructor(private readonly pool: Pick<Pool, 'execute'>) {}

  async read(userId: number): Promise<WorkbenchNotes | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT workbench_notes FROM users WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
      [userId]
    );
    if (!rows[0]) return undefined;
    const value: unknown = rows[0].workbench_notes;
    if (value === null) return emptyWorkbenchNotes;
    return workbenchNotesSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
  }

  async write(userId: number, snapshot: WorkbenchNotes): Promise<WorkbenchNotes | undefined> {
    const next = { ...snapshot, revision: snapshot.revision + 1 };
    // A single conditional update prevents lost writes (including concurrent first edits).
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE users SET workbench_notes=? WHERE id=? AND enabled=TRUE AND must_change_password=FALSE
       AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(workbench_notes, '$.revision')) AS UNSIGNED),0)=?`,
      [JSON.stringify(next), userId, snapshot.revision]
    );
    return result.affectedRows === 1 ? next : undefined;
  }
}
