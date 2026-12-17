import { expect, test } from '@playwright/test';
import mysql from 'mysql2/promise';
import { MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION } from '../../packages/server-core/src/model-settings-migration.js';
import type { MysqlMigrationConnection } from '../../packages/server-core/src/mysql-migration-contracts.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

test('model GC settings fold with_thought into Automatic without changing other settings', async () => {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const target = resolvePlaywrightTestDatabase(`${runId}-model-gc`);
  await createPlaywrightTestDatabase(target);
  const connection = await mysql.createConnection(target.databaseUrl);
  const migration = connection as unknown as MysqlMigrationConnection;
  try {
    await connection.query(
      'CREATE TABLE system_settings (setting_key varchar(191) PRIMARY KEY, setting_value json NOT NULL, updated_at bigint NOT NULL)'
    );
    await connection.query('CREATE TABLE mar_agent_models (id varchar(128) PRIMARY KEY)');
    const models = {
      automatic: [{ contextGcMode: 'auto' }, 'auto'],
      thought: [{ contextGcMode: 'with_thought' }, 'with_thought'],
      current: [{ contextGcMode: 'off' }, 'off']
    } as const;
    for (const [id, [fields]] of Object.entries(models)) {
      await connection.execute('INSERT INTO mar_agent_models VALUES (?)', [id]);
      await connection.execute('INSERT INTO system_settings VALUES (?,?,42)', [
        `mar_agent_model_config:${id}`,
        JSON.stringify({ version: 1, unifiedCompact: true, ...fields })
      ]);
    }
    await connection.execute('INSERT INTO system_settings VALUES (?,?,42)', [
      'unrelated',
      JSON.stringify({ contextGcMode: 'with_thought' })
    ]);
    const read = async () => {
      const [rows] = await connection.execute<mysql.RowDataPacket[]>(
        'SELECT setting_key, setting_value, updated_at FROM system_settings ORDER BY setting_key'
      );
      return Object.fromEntries(
        rows.map(({ setting_key, setting_value, updated_at }) => [
          setting_key,
          {
            value: typeof setting_value === 'string' ? JSON.parse(setting_value) : setting_value,
            updatedAt: Number(updated_at)
          }
        ])
      );
    };
    const after = await read();
    await MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION.up(migration);
    const automatic = {
      ...after,
      'mar_agent_model_config:thought': {
        value: { version: 1, unifiedCompact: true, contextGcMode: 'auto' },
        updatedAt: 42
      }
    };
    expect(await read()).toEqual(automatic);
    await MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION.up(migration);
    expect(await read()).toEqual(automatic);
  } finally {
    await connection.end();
    await dropPlaywrightTestDatabase(target);
  }
});
