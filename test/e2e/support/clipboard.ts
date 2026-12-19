import type { Browser, BrowserContext, Page } from '@playwright/test';

// Firefox uses its test-profile clipboard preference; these permission names are Chromium-only.
export function clipboardPermissions(browser: Browser | null): string[] {
  return browser?.browserType().name() === 'chromium' ? ['clipboard-read', 'clipboard-write'] : [];
}

export async function grantClipboardPermissions(
  context: BrowserContext,
  options?: { origin?: string }
): Promise<void> {
  const permissions = clipboardPermissions(context.browser());
  if (permissions.length > 0) await context.grantPermissions(permissions, options);
}

// WebKit denies passive reads. Exercise a native paste instead of replacing the writer.
export async function readCopiedText(page: Page): Promise<string> {
  if (page.context().browser()?.browserType().name() !== 'webkit')
    return page.evaluate(() => navigator.clipboard.readText());
  const target = await page.evaluateHandle(() => {
    const field = document.createElement('textarea');
    field.style.position = 'fixed';
    field.style.inset = '0 auto auto 0';
    (document.querySelector('dialog:modal') ?? document.body).append(field);
    return field;
  });
  try {
    await target.press('ControlOrMeta+v');
    return await target.inputValue();
  } finally {
    await target.evaluate((field) => field.remove());
    await target.dispose();
  }
}
