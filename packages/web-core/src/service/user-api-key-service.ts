import {
  issuedUserApiKeySchema,
  userApiKeyCreateSchema,
  userApiKeySchema,
  type UserApiKeyCreate
} from '@myagentroam/protocol';

/** Secrets go directly to the open issuance dialog, never to the settings store. */
export function createUserApiKeyService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>
) {
  const root = '/api/user-api-keys';
  return {
    async list() {
      const result = await request<{ keys: unknown }>(root, { cache: 'no-store' });
      return userApiKeySchema.array().parse(result.keys);
    },
    async create(input: UserApiKeyCreate) {
      return issuedUserApiKeySchema.parse(
        await request(root, {
          method: 'POST',
          body: JSON.stringify(userApiKeyCreateSchema.parse(input))
        })
      ).secret;
    },
    async rotate(id: string) {
      return issuedUserApiKeySchema
        .pick({ secret: true })
        .parse(await request(`${root}/${encodeURIComponent(id)}/rotate`, { method: 'POST' }))
        .secret;
    },
    async revoke(id: string) {
      await request(`${root}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
  };
}
