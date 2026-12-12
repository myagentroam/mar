import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  CODEX_CREDENTIAL_SETTING_KEY,
  CODEX_CREDENTIAL_DOCUMENT_VERSION,
  CODEX_MAX_DOCUMENT_BYTES,
  parseCredentialDocument,
  type CredentialTransaction,
  type CredentialDocument,
  type CredentialDocumentAccess
} from './credential-document.js';

/** Owns reads and serialized writes of the credential document. */
export class CredentialDocumentStore implements CredentialDocumentAccess {
  #mutationTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly database: Pick<Pool, 'execute' | 'getConnection'>,
    private readonly now: () => number
  ) {}

  async read(): Promise<CredentialDocument> {
    return this.readUsing(this.database);
  }

  async readWithConnection(
    connection: Pick<PoolConnection, 'execute'>
  ): Promise<CredentialDocument> {
    return this.readUsing(connection);
  }

  private async readUsing(query: Pick<PoolConnection, 'execute'>): Promise<CredentialDocument> {
    const [rows] = await query.execute<RowDataPacket[]>(
      `SELECT setting_value FROM system_settings WHERE setting_key='${CODEX_CREDENTIAL_SETTING_KEY}'`
    );
    const raw = rows[0]?.['setting_value'];
    if (raw === undefined || raw === null)
      return { version: CODEX_CREDENTIAL_DOCUMENT_VERSION, credentials: [] };
    try {
      const parsed =
        typeof raw === 'string'
          ? JSON.parse(raw)
          : Buffer.isBuffer(raw)
            ? JSON.parse(raw.toString('utf8'))
            : raw;
      return parseCredentialDocument(parsed);
    } catch {
      throw new Error('CODEX_CREDENTIAL_STORE_INVALID');
    }
  }

  /** Locks the latest credential document row inside the caller's transaction. */
  async lockForUpdate(connection: Pick<PoolConnection, 'execute'>): Promise<CredentialDocument> {
    await connection.execute(
      `INSERT INTO system_settings (setting_key,setting_value,updated_at)
       VALUES ('${CODEX_CREDENTIAL_SETTING_KEY}',JSON_OBJECT('version',${CODEX_CREDENTIAL_DOCUMENT_VERSION},'credentials',JSON_ARRAY()),?)
       ON DUPLICATE KEY UPDATE setting_key=VALUES(setting_key)`,
      [this.now()]
    );
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT setting_value FROM system_settings WHERE setting_key='${CODEX_CREDENTIAL_SETTING_KEY}' FOR UPDATE`
    );
    const raw = rows[0]?.['setting_value'];
    if (raw === undefined || raw === null) throw new Error('CODEX_CREDENTIAL_STORE_INVALID');
    try {
      const parsed =
        typeof raw === 'string'
          ? JSON.parse(raw)
          : Buffer.isBuffer(raw)
            ? JSON.parse(raw.toString('utf8'))
            : raw;
      return parseCredentialDocument(parsed);
    } catch {
      throw new Error('CODEX_CREDENTIAL_STORE_INVALID');
    }
  }

  async mutate<T>(
    mutate: (document: CredentialDocument, connection: CredentialTransaction) => T | Promise<T>,
    validateCommit?: () => void
  ): Promise<T> {
    const prior = this.#mutationTail;
    let release!: () => void;
    this.#mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      const connection = await this.database.getConnection();
      try {
        await connection.beginTransaction();
        const document = await this.lockForUpdate(connection);
        const result = await mutate(document, connection);
        const serialized = JSON.stringify(parseCredentialDocument(document));
        if (Buffer.byteLength(serialized) > CODEX_MAX_DOCUMENT_BYTES)
          throw new Error('CODEX_CREDENTIAL_STORE_LIMIT_REACHED');
        validateCommit?.();
        await connection.execute(
          `UPDATE system_settings SET setting_value=CAST(? AS JSON),updated_at=?
           WHERE setting_key='${CODEX_CREDENTIAL_SETTING_KEY}'`,
          [serialized, this.now()]
        );
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    } finally {
      release();
    }
  }
}
