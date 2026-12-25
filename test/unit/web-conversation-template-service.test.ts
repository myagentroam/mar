import { describe, expect, it } from 'vitest';
import { createConversationTemplateService } from '../../ee/web/src/service/conversation-template-service.js';

const summary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Code Review',
  description: 'Review changes.',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 2
} as const;

const grant = {
  id: 'grant-1',
  resourceType: 'TEMPLATE',
  templateId: summary.id,
  targetType: 'ORGANIZATION',
  targetOrganizationId: 7,
  grantScopeOrganizationId: 1,
  createdByUserId: 3,
  createdAt: 1
} as const;

describe('Enterprise conversation template service', () => {
  it('uses the injected request for the shared template catalog', async () => {
    const service = createConversationTemplateService(async (path) => {
      expect(path).toBe('/api/conversation-templates');
      return { templates: [summary] } as never;
    });
    await expect(service.listAvailable()).resolves.toEqual([summary]);
  });

  it('Template authorization reuses TEMPLATE resource-grant routes', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    const service = createConversationTemplateService(async (path, init) => {
      recordRequest(requests, path, init);
      if (init?.method === 'POST') return { id: 'grant-2' } as never;
      return { grants: [grant] } as never;
    });
    await expect(service.listGrants(summary.id)).resolves.toEqual([grant]);
    await expect(
      service.createGrant(summary.id, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: grant.targetOrganizationId
      })
    ).resolves.toBe('grant-2');
    await service.removeGrant(grant.id);

    expect(requests).toHaveLength(3);
    const list = new URL(requests[0]!.path, 'https://console.test');
    expect(list.pathname).toBe('/api/resource-grants');
    expect(requests[0]!.init?.method ?? 'GET').toBe('GET');
    expect([...list.searchParams].sort()).toEqual([
      ['resourceType', 'TEMPLATE'],
      ['templateId', summary.id]
    ]);
    expect(requests[1]).toMatchObject({ path: '/api/resource-grants', init: { method: 'POST' } });
    expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({
      resourceType: 'TEMPLATE',
      templateId: summary.id,
      targetType: 'ORGANIZATION',
      targetOrganizationId: grant.targetOrganizationId
    });
    expect(requests[2]).toEqual({
      path: `/api/resource-grants/${grant.id}`,
      init: { method: 'DELETE' }
    });
  });

  it('rejects malformed grants instead of exposing a partial authorization list', async () => {
    const service = createConversationTemplateService(
      async () => ({ grants: [grant, { id: 'invalid' }] }) as never
    );
    await expect(service.listGrants(summary.id)).rejects.toThrow(
      'CONVERSATION_TEMPLATE_RESPONSE_INVALID'
    );
  });
});

function recordRequest(
  requests: Array<{ path: string; init?: RequestInit }>,
  path: string,
  init?: RequestInit
): void {
  requests.push(init === undefined ? { path } : { path, init });
}
