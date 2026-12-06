import type { Pool, RowDataPacket } from 'mysql2/promise';

/** Deploy-level idle auto-upgrade switch; default off, stored outside Node metadata. */
export const NODE_IDLE_UPGRADE_SETTING_KEY = 'node_idle_upgrade';

export class NodeIdleUpgradeConfiguration {
  constructor(
    private readonly database: { readonly raw: Pool },
    private readonly now: () => number = Date.now
  ) {}

  async read(): Promise<{ readonly enabled: boolean }> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT setting_value FROM system_settings WHERE setting_key=?',
      [NODE_IDLE_UPGRADE_SETTING_KEY]
    );
    return { enabled: decodeEnabled(rows[0]?.['setting_value']) };
  }

  async write(enabled: boolean): Promise<void> {
    await this.database.raw.execute(
      `INSERT INTO system_settings (setting_key,setting_value,updated_at) VALUES (?,?,?)
       ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)`,
      [NODE_IDLE_UPGRADE_SETTING_KEY, JSON.stringify({ enabled }), this.now()]
    );
  }
}

function decodeEnabled(stored: unknown): boolean {
  if (stored === undefined) return false;
  const decoded: unknown = typeof stored === 'string' ? JSON.parse(stored) : stored;
  if (
    decoded === null ||
    typeof decoded !== 'object' ||
    typeof (decoded as { enabled?: unknown }).enabled !== 'boolean'
  )
    throw new Error('SYSTEM_SETTING_INPUT_INVALID');
  return (decoded as { enabled: boolean }).enabled;
}
