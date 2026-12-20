import type { DatabaseIdentityReader } from './database-identity.js';

export interface MysqlMigrationConnection extends DatabaseIdentityReader {
  execute(sql: string, values?: (string | number | null)[]): Promise<readonly unknown[]>;
  release(): void;
}

export interface MysqlMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  /** Only an installation baseline owns a frozen, already completed history. */
  readonly releasedHistory?: readonly Pick<MysqlMigration, 'version' | 'name' | 'checksum'>[];
  readonly installationTables?: readonly string[];
  readonly minimumCoreVersion?: number;
  readonly up: (
    connection: MysqlMigrationConnection,
    edition?: MysqlMigrationPlan['edition']
  ) => Promise<void>;
}

// The first migration in each namespace catalog is its immutable installation baseline.
export interface MysqlMigrationPlan {
  readonly edition: 'personal' | 'enterprise';
  readonly core: readonly MysqlMigration[];
  readonly enterprise?: readonly MysqlMigration[];
  readonly validate: (connection: MysqlMigrationConnection) => Promise<void>;
  readonly validateBaseline?: (
    connection: MysqlMigrationConnection,
    coreVersion: number,
    enterpriseVersion?: number
  ) => Promise<void>;
}
