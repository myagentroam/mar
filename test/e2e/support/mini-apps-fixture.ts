import { randomUUID } from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { playwrightAdminPassword } from '../../support/initial-admin-password.js';

// Scope account recovery to the fixture so even a failed journey releases the login.
export const test = base.extend<{
  owner: { password: string; origin: string; headers: () => Promise<Record<string, string>> };
}>({
  owner: async ({ page, baseURL }, use) => {
    const request = page.request;
    const origin = new URL(baseURL!).origin;

    const password = randomUUID() + 'aA1!';
    const initial = playwrightAdminPassword();
    const login = await request.post('/api/auth/login', {
      data: { username: 'admin', password: initial }
    });
    expect(login.ok()).toBe(true);
    const changed = await request.post('/api/auth/change-password', {
      headers: { origin, 'x-csrf-token': (await login.json()).csrfToken },
      data: { currentPassword: initial, password }
    });
    expect(changed.ok()).toBe(true);
    async function headers() {
      const csrf = await request.post('/api/auth/csrf', { headers: { origin } });
      return { origin, 'x-csrf-token': (await csrf.json()).csrfToken };
    }
    try {
      await use({ password, origin, headers });
    } finally {
      const restored = await request.post('/api/auth/change-password', {
        headers: await headers(),
        data: { currentPassword: password, password: initial }
      });
      expect(restored.ok()).toBe(true);
    }
  }
});
