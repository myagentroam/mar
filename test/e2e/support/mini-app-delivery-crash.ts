import { MiniAppAccess } from '../../../packages/server-core/src/mini-apps/mini-app-access.js';
import { DatabaseSync } from 'node:sqlite';
import mysql from 'mysql2/promise';
import { NODE_SCHEMA_V32 } from '../../../mar-node/src/migrations/v032.js';
import { miniAppAdmissionMigration } from '../../../mar-node/src/migrations/v033.js';
import { MiniAppAdmission } from '../../../mar-node/src/hosting/mini-app-admission.js';
import { MiniAppDeliveries } from '../../../packages/server-core/src/mini-apps/mini-app-deliveries.js';

// The parent reopens both stores. Exit without invoking either owner's cleanup.
process.once(
  'message',
  async ({
    databaseUrl,
    file,
    appId,
    stage
  }: {
    databaseUrl: string;
    file: string;
    appId: string;
    stage: string;
  }) => {
    const pool = mysql.createPool(databaseUrl);
    const db = new DatabaseSync(file);
    db.exec(NODE_SCHEMA_V32);
    db.exec(miniAppAdmissionMigration.sql);
    const node = new MiniAppAdmission(db);
    const ledger = new MiniAppDeliveries(
      pool,
      Date.now,
      async (target, input) => {
        if (stage === 'registered') process.exit(71);
        node.admit(target, input.text, Date.now());
        if (stage === 'received') process.exit(71);
        if (stage === 'callback') {
          node.start(target.deliveryId, Date.now());
          await ledger.settle(target, { status: 'success', data: { recorded: true } });
          process.exit(71);
        }
      },
      () => {},
      new MiniAppAccess()
    );
    await ledger.send(
      { userId: 1, appId },
      { requestId: stage, text: 'queue-only body', callback: true }
    );
    if (stage === 'queued') process.exit(71);
    process.exit(1);
  }
);
