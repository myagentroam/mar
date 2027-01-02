import type { Pool, RowDataPacket } from 'mysql2/promise';
import { DEFAULT_NODE_UPGRADE_REGISTRY, normalizeNodeUpgradeRegistry } from '@myagentroam/protocol';
import type { SystemSettingExtension } from './system-settings-routes.js';

/** The deployment setting owns persistence. Replace the lookup cache only after a committed write. */
export class NodeUpgradeRegistry implements SystemSettingExtension {
  readonly key = 'node-upgrade-registry';
  readonly field = 'nodeUpgradeRegistry';
  // Serialize the database write and cache update together: pool replies can arrive out of order.
  private pending = Promise.resolve();

  constructor(
    private readonly database: { readonly raw: Pool },
    private readonly changed: (registry: string) => void,
    private readonly now: () => number = Date.now
  ) {}
  async read() {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT setting_value FROM system_settings WHERE setting_key=?',
      [this.key]
    );
    if (!rows.length) return DEFAULT_NODE_UPGRADE_REGISTRY;
    const raw = rows[0]!.setting_value;
    return this.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
  }
  private parse(body: unknown) {
    const registry =
      body && typeof body === 'object' && 'registry' in body && Object.keys(body).length === 1
        ? normalizeNodeUpgradeRegistry(body.registry)
        : undefined;
    if (!registry) throw new Error('SYSTEM_SETTING_INPUT_INVALID');
    return registry;
  }
  async write(_userId: number, body: unknown) {
    const registry = this.parse(body);
    const write = this.pending.then(async () => {
      await this.database.raw.execute(
        'INSERT INTO system_settings(setting_key,setting_value,updated_at) VALUES(?,?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)',
        [this.key, JSON.stringify({ registry }), this.now()]
      );
      this.changed(registry);
    });
    this.pending = write.catch(() => undefined);
    return write;
  }
}
