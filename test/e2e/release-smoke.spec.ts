import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { smokeTestTitles } from '../../scripts/test-e2e-policy.mjs';
import { responseJson } from './support/release-smoke-fixture.js';
import { startWorkspaceRun, test } from './support/release-artifact-test.js';

test(smokeTestTitles[0]!, async ({ page, smoke }) => {
  await test.step('Serve the production Console and enforce authentication', async () => {
    // A ready listener is not proof that the production health contract holds.
    expect(await responseJson(await page.request.get('/health'))).toEqual({ status: 'ok' });
    expect((await page.request.get('/api/auth/me')).status()).toBe(401);
    const manifest = await responseJson<{ start_url: string }>(
      await page.request.get('/manifest.webmanifest')
    );
    expect(manifest.start_url).toBe('/console');
    await page.goto('/console');
    await expect(page.getByRole('textbox', { name: '账户' })).toBeVisible();
    const license = await responseJson<{ state: string }>(await smoke.api.get('/api/license'));
    expect(license.state).toBe('COMMUNITY');
    await smoke.activateLicense();
    expect(await responseJson(await smoke.api.get('/api/license'))).toMatchObject({
      state: 'ENTERPRISE_VALID'
    });
    await page.getByRole('textbox', { name: '账户' }).fill('admin');
    await page.getByLabel('密码', { exact: true }).fill(smoke.password);
    await page.getByRole('button', { name: '进入控制台', exact: true }).click();
    await expect(page.getByTestId('workbench-brand')).toBeVisible();
    const { version } = JSON.parse(await readFile('mar-web-console/package.json', 'utf8')) as {
      version: string;
    };
    expect(await responseJson(await page.request.get('/web-version.json'))).toMatchObject({
      version
    });
  });
  await test.step('Connect a compiled Node and complete one Workspace turn', async () => {
    await startWorkspaceRun(smoke, await smoke.connectNode());
    expect(smoke.modelRequests.length).toBeGreaterThanOrEqual(1);
  });
});
