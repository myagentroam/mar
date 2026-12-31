import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { WorkOrigin } from '@myagentroam/protocol';
// The established wire carries a positive integer. Separate directory generations from
// account-level PA revisions without changing deployed PA receipts or wire consumers.
const directoryBase = 2 ** 52;
export const directoryGrant = (version: number) => directoryBase + version;
export const isDirectoryGrant = (revision: number) => revision >= directoryBase;

// A PA binding implicitly grants collaboration. A normal conversation owns its own epoch.
// Neither path grants target access or changes the global notification recipient.
export const sourceGrant = `FROM conversation_directory d
  LEFT JOIN personal_agents p ON p.user_id=d.user_id AND p.node_id=d.node_id AND p.conversation_id=d.conversation_id`;
export const sourceKey = 'd.user_id=? AND d.node_id=? AND d.conversation_id=?';
export const revisionSql = 'COALESCE(p.revision,d.collaboration_revision)';

// A delayed registration cannot recreate a watch after a revoke/re-enable transaction.
export async function assertGrantCurrent(db: PoolConnection, origin: WorkOrigin) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT d.user_id ${sourceGrant} WHERE ${sourceKey} AND ${revisionSql}=? FOR SHARE`,
    [origin.userId, origin.sourceNode, origin.conversationId, origin.revision]
  );
  if (!rows.length) throw new Error('RESOURCE_ACCESS_DENIED');
}
