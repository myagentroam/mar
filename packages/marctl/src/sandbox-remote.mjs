import { MarctlError } from './errors.mjs';
import { parseScpEndpoint, hasScpPattern } from './scp-endpoint.mjs';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { resolveNodeId, withCommandSignals } from './command-args.mjs';
import { runTerminalSession } from './terminal.mjs';
import { runComputer } from './computer.mjs';
import { runScp } from './scp.mjs';
import { createTranslator } from './i18n/index.mjs';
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
export async function remote(args, call, socketPath) {
  const translate = createTranslator();
  // The conversation sandbox ships the single-file worker only.
  if (args.recursive || args.additionalSources || args.forward || args.help || args.version)
    throw new MarctlError(
      'Unsupported sandbox option. Use ssh HOST [COMMAND ...] or scp [-pq] SOURCE DESTINATION for a single file.'
    );
  if (args.command === 'scp')
    for (const value of [args.source, args.destination]) {
      const endpoint = parseScpEndpoint(value);
      if (
        endpoint.host &&
        (!/^(?:\/|[a-z]:[\\/])/iu.test(endpoint.path) || hasScpPattern(endpoint.path))
      )
        throw new MarctlError('Use an absolute Node file path without wildcards.');
    }
  const endpoints = new Map();
  return withCommandSignals(async (signal) => {
    const client = {
      async openComputer(nodeId) {
        return {
          terminalId: await this.createTerminal({ nodeId, rows: 24, cols: 80 }, '/computer')
        };
      },
      createTerminal(target, path = '/terminal') {
        return new Promise((resolve, reject) => {
          const req = request(
            { socketPath, path, method: 'POST', signal, agent: false },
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
      const { nodes, truncated } = JSON.parse(await call({ action: 'nodes', query: reference }));
      if (truncated) throw new MarctlError('Multiple matching nodes. Use an exact node ID.');
      // A visible but restricted ID must not fall through to another node's name.
      const listNodes = async () => nodes.map((n) => ({ id: n.id, displayName: n.name }));
      const id = await resolveNodeId({ listNodes }, reference, translate);
      if (!nodes.find((n) => n.id === id)?.canUseNode)
        throw new MarctlError('Node use is not authorized.', { code: 'RESOURCE_ACCESS_DENIED' });
      return id;
    };
    if (args.command === 'computer')
      return runComputer({
        client,
        nodeId: await resolveHost(args.nodeId),
        directory: args.directory,
        stdin: process.stdin,
        stdout: process.stdout,
        signal,
        translate
      });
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
      connectionTimeoutMs: args.connectionTimeoutMs,
      stdin: args.noStdin ? Readable.from([]) : process.stdin,
      signal,
      translate
    });
  });
}
