import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Read only after the isolated Server is ready, never at Playwright discovery time. */
export function readInitialAdminPassword(dataDirectory: string): string {
  return readFileSync(join(dataDirectory, 'initial-admin-password'), 'utf8').trim();
}

export function playwrightAdminPassword(): string {
  const id = process.env['MAR_TEST_RUN_ID'];
  if (!id) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  return readInitialAdminPassword(join('test', 'runs', 'playwright-server-' + id));
}
