import { describe, expect, it, vi } from 'vitest';
import { CredentialCatalogService } from '../../src/credential-catalog-service.js';
import { credentialRecordSchema } from '../../src/credential-document.js';

const credential = credentialRecordSchema.parse({
  id: 'credential',
  name: 'Credential',
  type: 'CODEX_OAUTH',
  ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
  status: 'ACTIVE',
  accessToken: 'access',
  refreshToken: 'refresh',
  accountId: 'account',
  accessTokenExpiresAt: null,
  lastRefreshAt: null,
  lastCheckedAt: null,
  proxy: null,
  revision: 1,
  createdAt: 0,
  updatedAt: 0
});
const response = () => new Response(JSON.stringify({ models: [] }), { status: 200 });

describe('credential catalog coordination', () => {
  it('shares in-flight reads and reloads after settlement', async () => {
    let release!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const read = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(response());
    const accept = vi.fn().mockResolvedValue(true);
    const service = new CredentialCatalogService({
      resolve: async () => credential,
      response: read,
      markReauthentication: async () => true,
      accept,
      now: () => 1
    });
    const left = service.load('credential', { ownership: credential.ownership, proxy: null });
    const right = service.load('credential', { ownership: credential.ownership, proxy: null });
    expect(left).toBe(right);
    release(response());
    expect(await left).toEqual(await right);
    expect(read).toHaveBeenCalledTimes(1);
    await service.load('credential', { ownership: credential.ownership, proxy: null });
    expect(read).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it('does not share catalog results across proxy rotation or rebinding', async () => {
    const read = vi.fn(async () => response());
    const service = new CredentialCatalogService({
      resolve: async () => credential,
      response: read,
      markReauthentication: async () => true,
      accept: async () => true,
      now: () => 1
    });
    const original = {
      ownership: credential.ownership,
      proxy: null,
      networkProxyId: 'first',
      socks5Url: 'socks5://old.test:1080'
    };
    const rotated = { ...original, socks5Url: 'socks5://new.test:1080' };
    const first = service.load(credential.id, original);
    const second = service.load(credential.id, rotated);
    const third = service.load(credential.id, { ...rotated, networkProxyId: 'second' });
    const transferred = service.load(credential.id, {
      ...rotated,
      networkProxyId: 'second',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 9 }
    });
    await Promise.all([first, second, third, transferred]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('discards a stale credential snapshot and resolves a fresh one before returning', async () => {
    const replacement = { ...credential, accessToken: 'replacement', revision: 2 };
    const resolve = vi.fn().mockResolvedValueOnce(credential).mockResolvedValueOnce(replacement);
    const read = vi.fn(async (value: typeof credential) =>
      Response.json({
        models: [
          {
            slug: 'model-' + value.revision,
            display_name: 'Model',
            visibility: 'list',
            supported_in_api: true
          }
        ]
      })
    );
    const accept = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const service = new CredentialCatalogService({
      resolve,
      response: read,
      markReauthentication: async () => true,
      accept,
      now: () => 1
    });
    const result = await service.load('credential', {
      ownership: credential.ownership,
      proxy: null
    });
    expect(result.models.map((model) => model.upstreamModelId)).toEqual(['model-2']);
    expect(read.mock.calls.map(([value]) => value.accessToken)).toEqual(['access', 'replacement']);
    expect(accept).toHaveBeenCalledTimes(2);
  });
});
