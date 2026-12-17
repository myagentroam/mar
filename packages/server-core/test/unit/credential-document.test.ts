import { describe, expect, it } from 'vitest';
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
