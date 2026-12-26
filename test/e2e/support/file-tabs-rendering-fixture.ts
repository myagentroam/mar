import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type Page } from '@playwright/test';

export async function captureScreenshot(page: Page, name: string): Promise<void> {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const directory = resolve(process.cwd(), 'test/runs', runId);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, name), fullPage: true, animations: 'disabled' });
}
