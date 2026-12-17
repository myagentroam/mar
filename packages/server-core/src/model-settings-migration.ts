import { createHash } from 'node:crypto';
import type { MysqlMigrationConnection } from './mysql-migration-contracts.js';
const RETIRE_THIRD_GC_MODE_SQL = `UPDATE system_settings settings
JOIN mar_agent_models model ON settings.setting_key=CONCAT('mar_agent_model_config:',model.id)
SET settings.setting_value=JSON_SET(settings.setting_value,'$.contextGcMode','auto')
WHERE JSON_UNQUOTE(JSON_EXTRACT(settings.setting_value,'$.contextGcMode'))='with_thought'`;

/** Fold the retired spelling into Automatic without changing other model settings. */
export const MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION = {
  version: 48,
  name: 'model_context_gc_automatic',
  checksum: createHash('sha256').update(RETIRE_THIRD_GC_MODE_SQL).digest('hex'),
  async up(connection: MysqlMigrationConnection): Promise<void> {
    await connection.execute(RETIRE_THIRD_GC_MODE_SQL);
  }
};
