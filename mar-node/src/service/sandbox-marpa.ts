import { mkdtemp, open, rm, copyFile, chmod } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { AgentError } from '@myagentroam/agent';
import { createMarpa, type Marpa } from '../hosting/marpa.js';
import { safeErrorCode } from '../util/safe-error.js';
import { nodeLog } from '../operational.js';

/** Each admitted Run gets its own read-only command and Unix endpoint, including offline sandboxes. */
export async function acquireSandboxMarpa(transientRoot: string, invoke: Marpa) {
  const directory = await mkdtemp(join(transientRoot, 'marpa-'));
  const source = join(directory, 'marpa');
  const execute = createMarpa(invoke);
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024)
          throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Command exceeds the input limit.');
        chunks.push(chunk);
      }
      const result = await execute(JSON.parse(Buffer.concat(chunks).toString()), controller.signal);
      res.end(result + '\n');
    } catch (error) {
      const known = error instanceof AgentError;
      res.writeHead(400).end(
        JSON.stringify(
          known
            ? { error: error.code, message: error.publicMessage, details: error.details }
            : {
                error: safeErrorCode(error, 'MARPA_REQUEST_FAILED'),
                message: 'The command could not be completed.'
              }
        ) + '\n'
      );
    }
  });
  let handle: import('node:fs/promises').FileHandle | undefined;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle?.close();
    await rm(directory, { recursive: true, force: true }).catch(() =>
      nodeLog('marpa.sandbox.cleanup.failed', { code: 'MARPA_CLEANUP_FAILED' })
    );
  };
  try {
    await copyFile(new URL('../../marpa/marpa', import.meta.url), source);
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
        mount: { source: directory, destination: '/mar-pa', access: 'READ_ONLY' as const },
        command: { name: 'marpa', source }
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
