import { describe, expect, it } from 'vitest';
import { CHATGPT_ISSUER } from '@myagentroam/protocol';
import { parseCredentialDocument } from '../../src/credential-document.js';
import { CredentialDocumentStore } from '../../src/credential-document-store.js';

function record(id = 'credential-1', name = 'Account') {
  return {
    id,
    name,
    type: 'CODEX_OAUTH',
    status: 'ACTIVE',
    accessToken: 'fixture-access',
    refreshToken: 'fixture-refresh',
    accountId: 'fixture-account',
    accessTokenExpiresAt: null,
    lastRefreshAt: null,
    lastCheckedAt: null,
    proxy: null,
    revision: 4,
    createdAt: 1,
    updatedAt: 2
  };
}

describe('credential document ownership', () => {
  it('locks the current credential document row on the caller transaction connection', async () => {
    const calls: string[] = [];
    const connection = {
      execute: async (sql: string) => {
        calls.push(sql);
        return sql.startsWith('SELECT setting_value')
          ? [[{ setting_value: JSON.stringify({ version: 3, credentials: [] }) }], []]
          : [{ affectedRows: 1 }, []];
      }
    };
    const store = new CredentialDocumentStore({} as never, () => 12);

    const document = await store.lockForUpdate(connection as never);

    expect(document).toEqual({ version: 3, credentials: [] });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('INSERT INTO system_settings');
    expect(calls[1]).toContain('FOR UPDATE');
  });

  it('rejects legacy versions and global owners in normal reads', () => {
    expect(() =>
      parseCredentialDocument({
        version: 2,
        credentials: [{ ...record(), ownership: { ownerType: 'ENTERPRISE' } }]
      })
    ).toThrow('CODEX_CREDENTIAL_STORE_INVALID');
    expect(() =>
      parseCredentialDocument({
        version: 3,
        credentials: [{ ...record(), ownership: { ownerType: 'ENTERPRISE' } }]
      })
    ).toThrow('CODEX_CREDENTIAL_STORE_INVALID');
  });

  it('keeps identical names isolated by current ownership without changing record order or revisions', () => {
    const document = {
      version: 3,
      credentials: [
        { ...record(), ownership: { ownerType: 'PERSONAL', ownerUserId: 1 } },
        { ...record('second'), ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 } }
      ]
    };
    expect(parseCredentialDocument(document)).toEqual(document);
  });

  it('rejects invalid versions, duplicate IDs and normalized name collisions without exposing tokens', () => {
    const ownership = { ownerType: 'PERSONAL', ownerUserId: 1 };
    const first = { ...record(), ownership };
    for (const raw of [
      { version: 1, credentials: [record()] },
      { version: 99, credentials: [] },
      { version: 3, credentials: [{ ...first, extra: 'private-data' }] },
      { version: 3, credentials: [first, { ...first, name: 'Another' }] },
      { version: 3, credentials: [first, { ...first, id: 'second', name: 'account' }] }
    ])
      expect(() => parseCredentialDocument(raw)).toThrow(/^CODEX_CREDENTIAL_STORE_INVALID$/);
  });
});

describe('deployment credential capacity', () => {
  function entries(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...record('account-' + index),
      ownership: { ownerType: 'PERSONAL', ownerUserId: index + 1 },
      ...(index % 3 === 1
        ? {
            type: 'CHATGPT_OAUTH',
            chatgpt: {
              clientId: 'client',
              issuer: CHATGPT_ISSUER,
              subject: 'user',
              idToken: 'fixture',
              scopes: [],
              earliestRefreshAt: null,
              hostId: 'host'
            }
          }
        : index % 3 === 2
          ? { type: 'XAI_OAUTH', xai: { subject: 'user', scopes: [] } }
          : {})
    }));
  }
  it('round-trips 256 mixed accounts and rejects oversized persisted documents', () => {
    const doc = { version: 3, credentials: entries(256) };
    expect(parseCredentialDocument(JSON.stringify(doc))).toEqual(doc);
    expect(() => parseCredentialDocument({ ...doc, credentials: entries(257) })).toThrow(
      'CODEX_CREDENTIAL_STORE_INVALID'
    );
  });
  it('distinguishes write limits from corruption before issuing an update', async () => {
    const store = new CredentialDocumentStore({} as never, () => 1);
    const connection = {
      execute: async () => {
        throw Error('unexpected write');
      }
    };
    const doc = parseCredentialDocument({ version: 3, credentials: entries(1) });
    doc.credentials = Array.from({ length: 257 }, () => doc.credentials[0]!);
    await expect(store.writeLocked(connection as never, doc)).rejects.toThrow(
      'CODEX_CREDENTIAL_LIMIT_REACHED'
    );
    doc.credentials.length = 33;
    doc.credentials[0]!.accessToken = 'a'.repeat(131072);
    await expect(store.writeLocked(connection as never, doc)).rejects.toThrow(
      'CODEX_CREDENTIAL_STORE_LIMIT_REACHED'
    );
  });
});
