import { safeStorage, type Session } from 'electron';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serverRoot } from './policy.ts';

// Keep operations in user order. A later opt-out must outlive an earlier save.
const pending = new WeakMap<Session, Promise<void>>();

// Both the storage location and the server binding come from the host, never from the page.
export function savedLogin(
  address: string,
  target: Session,
  action: unknown,
  username: unknown,
  password: unknown
) {
  const storage = target.storagePath;
  if (!storage) return;
  const file = join(storage, 'saved-login.bin');
  const previous = pending.get(target) ?? Promise.resolve();
  const operation = previous.then(access);
  // Do not retain a resolved password or let a failed operation block the queue.
  pending.set(
    target,
    operation.then(
      () => undefined,
      () => undefined
    )
  );
  return operation;

  async function access() {
    const server = serverRoot(address).href;
    if (action === 'forget') {
      await rm(file, { force: true });
      await rm(file + '.tmp', { force: true });
      return true;
    }
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return;
    if (
      process.platform === 'linux' &&
      ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
    )
      return;
    if (action === 'fill') {
      try {
        const { result } = await safeStorage.decryptStringAsync(await readFile(file));
        const saved = JSON.parse(result);
        if (
          saved.server === server &&
          typeof saved.username === 'string' &&
          typeof saved.password === 'string'
        )
          return { username: saved.username, password: saved.password };
      } catch {
        /* An unavailable entry must not block manual sign-in. */
      }
      return {};
    }
    if (
      action === 'save' &&
      typeof username === 'string' &&
      username &&
      typeof password === 'string' &&
      password
    ) {
      const bytes = await safeStorage.encryptStringAsync(
        JSON.stringify({ server, username, password })
      );
      await writeFile(file + '.tmp', bytes, { mode: 0o600 });
      await rename(file + '.tmp', file);
      return true;
    }
  }
}
