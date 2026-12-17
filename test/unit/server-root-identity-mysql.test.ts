import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openMysqlDatabase, prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { createEnterpriseServerProduct } from '../../ee/server/src/composition/enterprise-product.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from '../e2e/support/playwright-test-database.js';

describe.skipIf(process.env['MAR_TEST_DATABASE_ADMIN_URL'] === undefined)(
  'Server root identity and removed execution domain',
  () => {
    let database: MysqlServerDatabase;
    let target: ReturnType<typeof resolvePlaywrightTestDatabase> | undefined;
    beforeAll(async () => {
      const runId = process.env['MAR_TEST_RUN_ID'];
      if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
      const candidate = resolvePlaywrightTestDatabase(`${runId}-root-identity`);
      await createPlaywrightTestDatabase(candidate);
      target = candidate;
      database = new MysqlServerDatabase(await openMysqlDatabase({ url: target.databaseUrl }));
      await database.initialize();
    });
    afterEach(async () => {
      await database.raw.execute('DELETE FROM workspaces');
      await database.raw.execute('DELETE FROM node_credentials');
      await database.raw.execute('DELETE FROM nodes');
      await database.raw.execute('DELETE FROM node_registration_tokens');
      await database.raw.query('DROP TABLE IF EXISTS server_managed_nodes');
    });
    afterAll(async () => {
      try {
        await database?.close();
      } finally {
        if (target) await dropPlaywrightTestDatabase(target);
      }
    });

    it('keeps root ADMIN without a License, automatic Nodes or a managed identity table', async () => {
      const admin = await database.getAdmin();
      await prepareMysqlDatabase(database.raw);
      await database.initialize();
      expect(await database.getAdmin()).toEqual(admin);
      expect(await database.listNodes()).toEqual([]);
      const [tables] = await database.raw.execute<RowDataPacket[]>(
        "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='server_managed_nodes'"
      );
      expect(tables).toEqual([]);
      const product = createEnterpriseServerProduct({
        database,
        now: Date.now,
        productUuid: '00000000-0000-0000-0000-309c23637c46'
      });
      expect(await product.capabilities.capability(1)).toMatchObject({
        edition: 'COMMUNITY',
        role: 'ADMIN',
        organizationId: 1
      });
      expect(await product.authorization.isPersonalAdmin(1)).toBe(true);
      expect(
        await product.authorization.authorize(1, 'RESOURCE_USE', {
          ownerType: 'ORGANIZATION',
          organizationId: 1
        })
      ).toMatchObject({ allowed: false, reason: 'ENTERPRISE_LICENSE_REQUIRED' });
    });
  }
);
