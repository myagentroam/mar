import { sandboxCommandDirectory } from './sandbox-command-directory.js';
import { open, chmod } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { nodeLog } from '../operational.js';
/** Owns the Run mount, Unix listener and teardown. Command implementations own their wire format. */
export async function mountCommand(
  root: Parameters<typeof sandboxCommandDirectory>[0],
  name: string,
  destination: string,
  server: Server,
  install: (directory: string, source: string) => Promise<void>
) {
  const mount = await sandboxCommandDirectory(root, name);
  const { directory } = mount;
  const source = join(directory, name);
  let handle: import('node:fs/promises').FileHandle | undefined;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle?.close();
    await mount
      .close()
      .catch(() => nodeLog(name + '.sandbox.cleanup.failed', { code: 'COMMAND_CLEANUP_FAILED' }));
  };
  try {
    await install(directory, source);
    await chmod(source, 0o700);
    // Bind via a directory descriptor to keep long storage roots below the AF_UNIX path limit.
    handle = await open(directory, 'r');
    const socket = '/proc/self/fd/' + handle.fd + '/relay.sock';
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, () => resolve());
    });

    return {
      profile: {
        mount: { source: directory, destination, access: 'READ_ONLY' as const },
        command: { name, source }
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
