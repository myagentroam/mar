import { sandboxCommandDirectory } from './sandbox-command-directory.js';
import { open, copyFile, chmod } from 'node:fs/promises';
import { relayPersonalTerminal } from './personal-terminal.js';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { AgentError } from '@myagentroam/agent';
import { createMarpa, type Marpa } from '../hosting/marpa.js';
import { safeErrorCode } from '../util/safe-error.js';
import { nodeLog } from '../operational.js';

/** Each admitted Run gets its own read-only command and Unix endpoint, including offline sandboxes. */
export async function acquireSandboxMarpa(
  transientRoot: string | { conversationRoot: string },
  invoke: Marpa,
  serverUrl?: string
) {
  const mount = await sandboxCommandDirectory(transientRoot, 'marpa');
  const { directory } = mount;
  const source = join(directory, 'marpa');
  const execute = createMarpa(invoke);
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      if (req.url === '/terminal') {
        if (!serverUrl) throw new Error('NODE_RELAY_UNAVAILABLE');
        await relayPersonalTerminal(req, res, serverUrl, invoke, controller.signal);
        return;
      }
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
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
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
  // A terminal's chunked request stays open for stdin until the remote process exits.
  server.requestTimeout = 0;
  let handle: import('node:fs/promises').FileHandle | undefined;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle?.close();
    await mount
      .close()
      .catch(() => nodeLog('marpa.sandbox.cleanup.failed', { code: 'MARPA_CLEANUP_FAILED' }));
  };
  try {
    await copyFile(new URL('../../marpa/marpa', import.meta.url), source);
    await copyFile(
      new URL('../../dist/marpa-remote.mjs', import.meta.url),
      join(directory, 'remote.mjs')
    );
    await copyFile(
      new URL(import.meta.resolve('@myagentroam/marctl/src/scp-worker.cjs')),
      join(directory, 'scp-worker.cjs')
    );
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
