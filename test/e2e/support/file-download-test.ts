import { test } from '@playwright/test';

// WebKit's private contexts reject OPFS access. Use a fresh disposable profile for
// downloads without a service worker, without stubbing storage or browser events.
export const downloadTest = test.extend({
  context: async ({ browserName, playwright, context }, use) => {
    if (browserName !== 'webkit') return use(context);
    const profile = await playwright.webkit.launchPersistentContext('');
    try {
      await use(profile);
    } finally {
      await profile.close();
    }
  }
});
