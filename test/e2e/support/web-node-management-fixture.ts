import { type Page } from '@playwright/test';
import { json } from './web-console-api.js';

export async function mockManagementLicense(page: Page): Promise<void> {
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'ENTERPRISE',
      state: 'ENTERPRISE_VALID',
      reason: null,
      licenseId: 'license-1',
      enterpriseName: 'Management fixture',
      expiresAt: null,
      managementWritable: true
    })
  );
}

export async function mockResourcePage(
  page: Page,
  resources: { nodes: unknown[]; workspaces: unknown[] }
): Promise<void> {
  await page.route('**/api/resources*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('page')) return json(route, resources);
    const nodes = params.get('resourceType') === 'NODE' ? resources.nodes : [];
    const workspaces = params.get('resourceType') === 'WORKSPACE' ? resources.workspaces : [];
    return json(route, {
      nodes,
      workspaces,
      page: 1,
      pageSize: 20,
      total: nodes.length + workspaces.length,
      hasMore: false
    });
  });
}
