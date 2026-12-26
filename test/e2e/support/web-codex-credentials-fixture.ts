import { expect, type Page } from '@playwright/test';
import { json } from './web-console-api.js';

export const credentialId = 'credential-1';

export const modelId = 'model-codex-imported';

export const currentCatalogHash = 'b'.repeat(64);

export const initialAccessTokenExpiresAt = 2_000_000_000_000;

export const refreshedAccessTokenExpiresAt = 2_100_000_000_000;

export function credential(overrides: Record<string, unknown> = {}) {
  return {
    id: credentialId,
    name: 'Team Codex',
    type: 'CODEX_OAUTH',
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    status: 'ACTIVE',
    accessTokenExpiresAt: initialAccessTokenExpiresAt,
    lastRefreshAt: 1_900_000_000_000,
    lastCheckedAt: 1_900_000_000_000,
    accountId: 'account-secret',
    proxy: { configured: false },
    revision: 1,
    ...overrides
  };
}

export function importedModel() {
  return {
    id: modelId,
    name: 'GPT Codex Catalog',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    modelId: 'gpt-codex-catalog',
    contextWindowTokens: 200_000,
    maxOutputTokens: 32_000,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high', 'ultra'],
    hostedWebSearch: true,
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: true,
    enabled: true,
    sortOrder: 0,
    access: 'RESTRICTED',
    credentialType: 'CREDENTIAL_REF',
    credentialConfigured: true,
    lastTestedAt: null,
    lastTestStatus: 'UNVERIFIED',
    lastTestCode: null
  };
}

export function catalog(hash: string, includeContextWindow: boolean) {
  return {
    catalogHash: hash,
    fetchedAt: 1_900_000_000_000,
    models: [
      {
        upstreamModelId: 'gpt-codex-catalog',
        displayName: 'GPT Codex Catalog',
        description: 'Catalog model',
        ...(includeContextWindow ? { contextWindowTokens: 200_000 } : {}),
        reasoningEfforts: ['high', 'ultra'],
        unsupportedReasoningEfforts: ['extreme'],
        inputCapabilities: ['TEXT'],
        hostedWebSearch: true,
        warnings: ['Unsupported reasoning effort: extreme'],
        requiredInputs: includeContextWindow ? [] : ['contextWindowTokens']
      }
    ]
  };
}
interface ManagementShellIdentity {
  readonly userId: number;
  readonly username: string;
  readonly isAdmin: boolean;
  readonly edition: 'COMMUNITY' | 'ENTERPRISE';
  readonly licenseState: 'COMMUNITY' | 'ENTERPRISE_VALID';
  readonly role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER';
  readonly organizationId: number;
  readonly managementWritable: boolean;
}

export async function mockManagementShell(
  page: Page,
  identity: ManagementShellIdentity = {
    userId: 1,
    username: 'admin',
    isAdmin: true,
    edition: 'COMMUNITY',
    licenseState: 'COMMUNITY',
    role: 'ADMIN',
    organizationId: 1,
    managementWritable: true
  }
): Promise<void> {
  let authenticated = false;
  const authenticatedState = {
    authenticated: true,
    mustChangePassword: false,
    ...identity
  };
  await page.unroute('**/api/auth/me');
  await page.unroute('**/api/auth/login');
  await page.route('**/api/auth/me', (route) =>
    json(
      route,
      authenticated ? authenticatedState : { authenticated: false, mustChangePassword: false }
    )
  );
  await page.route('**/api/auth/login', (route) => {
    authenticated = true;
    return json(route, { ...authenticatedState, csrfToken: 'csrf-1' });
  });
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: identity.edition,
      state: identity.licenseState,
      reason: null,
      licenseId: identity.edition === 'ENTERPRISE' ? 'license-1' : null,
      enterpriseName: identity.edition === 'ENTERPRISE' ? 'Scope Enterprise' : null,
      expiresAt: null,
      managementWritable: identity.managementWritable
    })
  );
  await page.route('**/api/license/request-code', (route) =>
    json(route, { requestCode: 'MAR1.t150-e2e.checksum' })
  );
  await page.route('**/api/resources*', (route) => json(route, { nodes: [], workspaces: [] }));
  await page.route('**/api/management/nodes', (route) => json(route, { nodes: [] }));
  await page.route('**/api/environment-secrets**', (route) => json(route, { secrets: [] }));
}

export async function openManagement(
  page: Page,
  english = false,
  canManageModels = true
): Promise<void> {
  await page.goto('/console?view=management&management=mar-agent-models');
  await page
    .getByRole('button', { name: english ? 'Open console' : '进入控制台', exact: true })
    .click();
  const targetTab = page.getByRole('tab', {
    name: english
      ? canManageModels
        ? 'Models'
        : 'OAuth credentials'
      : canManageModels
        ? '模型'
        : 'OAuth 凭据',
    exact: true
  });
  await targetTab.click();
  await expect(targetTab).toHaveAttribute('aria-selected', 'true');
}

export async function chooseNamedCatalogModel(
  page: Page,
  displayName: string,
  options: { fillContextWindow: boolean }
): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'OAuth 模型目录' });
  const row = dialog.locator('.mar-ui-table__row').filter({ hasText: displayName });
  const selection = row.getByRole('checkbox');
  await selection.check();
  await expect(selection).toBeChecked();
  if (options.fillContextWindow) await row.getByRole('spinbutton').fill('200000', { force: true });
}
