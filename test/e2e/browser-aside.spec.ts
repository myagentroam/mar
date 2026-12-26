import {
  currentAdminHeaders,
  resetAdminPassword,
  browserAsideJourney
} from './support/browser-aside-journey.js';
import { playwrightAdminPassword } from '../support/initial-admin-password.js';
import { expect, test } from '@playwright/test';

test.use({
  viewport: { width: 1600, height: 900 },
  launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] }
});

test('Browser Use defaults to enabled and saves the account preference', async ({
  page,
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'The account preference is browser-independent.');
  const password = 'browser-use-test-password-123';
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: playwrightAdminPassword() }
  });
  expect(login.ok()).toBe(true);
  const changed = await page.request.post('/api/auth/change-password', {
    headers: { 'x-csrf-token': (await login.json()).csrfToken },
    data: { currentPassword: playwrightAdminPassword(), password }
  });
  expect(changed.ok()).toBe(true);
  const endpoint = '/api/auth/preferences/browser-use';
  try {
    await page.goto('/console?view=settings');
    const browserSettings = page.getByRole('button', { name: /^(Browser settings|浏览器设置)$/u });
    await browserSettings.click();
    const browserUse = page.getByRole('checkbox', { name: /Browser Use/u });
    await expect(browserUse).toBeChecked();
    await expect(browserUse).toHaveAccessibleDescription(/existing sign-ins|已有的网站登录状态/u);
    await page.route(`**${endpoint}`, (route) => route.fulfill({ status: 500 }), { times: 1 });
    await browserUse.click();
    await expect(
      page.getByRole('alert').filter({
        hasText:
          /Could not save the Browser Use setting for your account|无法保存账号的 Browser Use 设置/u
      })
    ).toBeVisible();
    await expect(browserUse).toBeChecked();
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === endpoint && response.request().method() === 'PUT'
    );
    await browserUse.uncheck();
    expect((await saved).status()).toBe(204);
    await page.reload();
    await browserSettings.click();
    await expect(browserUse).toBeEnabled();
    await expect(browserUse).not.toBeChecked();
    const preference = await page.request.get(endpoint);
    expect(await preference.json()).toEqual({ enabled: false });
  } finally {
    const headers = await currentAdminHeaders(page.request, password);
    try {
      const restored = await page.request.put(endpoint, { headers, data: { enabled: true } });
      expect(restored.status()).toBe(204);
    } finally {
      await resetAdminPassword(page.request, headers, password);
    }
  }
});

test('Workspace HTML site runs relative resources, reloads edits and survives closing the Aside', async ({
  page,
  baseURL
}, testInfo) => {
  await browserAsideJourney(page, baseURL, testInfo, 'html');
});

test('Browser Aside saves to Workspace, changes page zoom, and reattaches without reloading', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(
    browserName !== 'chromium',
    'This journey verifies the Chromium RFB and ICE implementation.'
  );
  await browserAsideJourney(page, baseURL, testInfo, 'interaction');
});

test('Closing the last browser page removes and reopens the outer Aside tab', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'close-last');
});

test('Browser Aside projects real Node Chromium over ICE and Server relay', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(
    browserName !== 'chromium',
    'This journey verifies the Chromium RFB and ICE implementation.'
  );
  // Bound individual actions so a missing event cannot exhaust account cleanup time.
  page.setDefaultTimeout(15_000);
  await browserAsideJourney(page, baseURL, testInfo, 'full');
});

test('Browser Aside finds and paints text in open shadow trees', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'find');
});

for (const path of ['ice', 'relay'] as const) {
  test(`Browser picture and file bodies share one ${path} carrier`, async ({
    page,
    baseURL,
    browserName
  }, testInfo) => {
    test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
    await browserAsideJourney(
      page,
      baseURL,
      testInfo,
      path === 'ice' ? 'files-ice' : 'files-relay'
    );
  });
}

test('Browser Aside uses its content size on the first address and paints the complete page', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'first-address');
});
