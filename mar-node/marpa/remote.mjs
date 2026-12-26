import { parseScpEndpoint, hasScpPattern } from '@myagentroam/marctl/src/scp-endpoint.mjs';
import { request } from 'node:http';
import { EventEmitter } from 'node:events';
import {
  parseArgs,
  resolveNodeId,
  withCommandSignals
} from '@myagentroam/marctl/src/command-args.mjs';
import { runTerminalSession } from '@myagentroam/marctl/src/terminal.mjs';
import { runScp } from '@myagentroam/marctl/src/scp.mjs';
import { createTranslator } from '@myagentroam/marctl/src/i18n/index.mjs';
import { readTerminalRecords, writeTerminalRecord } from '@myagentroam/protocol/terminal-stream';

// The sandbox only sees the byte pipe for the terminal it just created, never its relay ticket.
class RunEndpoint extends EventEmitter {
  readyState = 1;
  constructor(req, res) {
    super();
    this.req = req;
    this.res = res;
  }
  activate() {
    void (async () => {
      try {
        for await (const frame of readTerminalRecords(this.res)) this.emit('message', frame, true);
      } catch (error) {
        if (this.readyState === 1) this.emit('error', error);
      } finally {
        this.close();
      }
    })();
  }
  send(frame, done) {
    this.req.write(writeTerminalRecord(frame), done);
  }
  close() {
    if (this.readyState === 1) {
      this.readyState = 3;
      this.req.destroy();
      this.emit('close');
    }
  }
}
export async function remote(argv, call, socketPath) {
  const translate = createTranslator();
  const args = parseArgs(argv, translate);
  // The personal assistant sandbox ships the single-file worker only.
  if (
    args.recursive ||
    args.additionalSources ||
    args.noStdin ||
    args.connectionTimeoutMs ||
    args.forward ||
    args.help ||
    args.version
  )
    throw new Error('Unsupported marpa option.');
  if (args.command === 'scp')
    for (const value of [args.source, args.destination]) {
      const endpoint = parseScpEndpoint(value);
      if (
        endpoint.host &&
        (!/^(?:\/|[a-z]:[\\/])/iu.test(endpoint.path) || hasScpPattern(endpoint.path))
      )
        throw new Error('Use an absolute Node file path.');
    }
  const endpoints = new Map();
  return withCommandSignals(async (signal) => {
    const client = {
      createTerminal(target) {
        return new Promise((resolve, reject) => {
          const req = request(
            { socketPath, path: '/terminal', method: 'POST', signal, agent: false },
            async (res) => {
              const id = res.headers['x-terminal-id'];
              if (res.statusCode !== 200 || !id) {
                let response = '';
                try {
                  for await (const chunk of res) response += chunk;
                } catch {
                  /* The rejected request may already be closed. */
                }
                req.destroy();
                reject({ response: response || undefined });
                return;
              }
              endpoints.set(id, new RunEndpoint(req, res));
              resolve(id);
            }
          );
          req.on('error', reject);
          req.write(writeTerminalRecord(Buffer.from(JSON.stringify(target))));
        });
      },
      openTerminalEndpoint({ terminalId }) {
        const endpoint = endpoints.get(terminalId);
        queueMicrotask(() => endpoint.activate());
        return endpoint;
      },
      async deleteTerminal({ terminalId }) {
        endpoints.get(terminalId)?.close();
        endpoints.delete(terminalId);
      }
    };
    const resolveHost = async (reference) => {
      const { nodes, truncated } = JSON.parse(
        await call({ argv: ['nodes', '--query', reference] })
      );
      if (truncated) throw new Error('Node directory is incomplete.');
      // A visible but restricted ID must not fall through to another node's name.
      const listNodes = async () => nodes.map((n) => ({ id: n.id, displayName: n.name }));
      const id = await resolveNodeId({ listNodes }, reference, translate);
      if (!nodes.find((n) => n.id === id)?.canUseNode)
        throw new Error('Node use is not authorized.');
      return id;
    };
    if (args.command === 'scp')
      return runScp({
        ...args,
        client,
        resolveNode: async (reference) => ({ id: await resolveHost(reference) }),
        translate,
        signal
      });
    return runTerminalSession({
      client,
      nodeId: await resolveHost(args.nodeId),
      command: args.remoteCommand,
      signal,
      translate
    });
  });
}
