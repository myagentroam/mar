import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Local handoff only: never log a credential or overwrite an earlier deployment's file. */
export async function deliverInitialAdminPassword(
  dataDirectory: string,
  password: string
): Promise<void> {
  await writeFile(join(dataDirectory, 'initial-admin-password'), password + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true
  });
}
