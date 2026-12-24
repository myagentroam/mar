import {
  createEnvelope,
  operatorBindingSchema,
  operatorCommandSchema,
  operatorReplySchema,
  type NodeEnvelope,
  type OperatorBinding,
  type OperatorCommand,
  type OperatorReply
} from '@myagentroam/protocol';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mountCommand } from './sandbox-command-server.js';
const bin = new URL('../../mar-workbench/mar-workbench', import.meta.url);
type Channel = {
  binding: OperatorBinding;
  life: AbortController;
  tail: Promise<void>;
  reply?: { id: string; resolve: (v: OperatorReply) => void };
};
function failure(requestId: string, code: string) {
  return {
    requestId,
    error: { code, message: 'Workbench command did not complete. Reobserve before retrying.' }
  };
}
/** A binding is pushed, not discovered by probing each Run. Leases capture its identity once. */
export class WorkbenchOperatorControl {
  private channels = new Map<string, Channel>();
  constructor(private send: (frame: NodeEnvelope) => void) {}
  disconnect() {
    for (const c of this.channels.values()) c.life.abort();
    this.channels.clear();
  }
  handle(frame: NodeEnvelope) {
    if (frame.type === 'operator.bind') {
      const data = operatorBindingSchema.safeParse(frame.payload);
      if (data.success)
        this.channels.set(data.data.bindingId, {
          binding: data.data,
          life: new AbortController(),
          tail: Promise.resolve()
        });
      return true;
    }
    if (frame.type === 'operator.stop') {
      const id = (frame.payload as { bindingId?: string } | null)?.bindingId;
      if (id) {
        this.channels.get(id)?.life.abort();
        this.channels.delete(id);
      }
      return true;
    }
    if (frame.type !== 'operator.result') return false;
    const r = operatorReplySchema.safeParse(frame.payload);
    if (r.success) {
      const reply = this.channels.get(r.data.bindingId)?.reply;
      if (reply?.id === r.data.requestId) reply.resolve(r.data);
    }
    return true;
  }
  private server(c: Channel, runId: string, life: AbortController) {
    const lifetime = AbortSignal.any([life.signal, c.life.signal]);
    const server = createServer(async (req, res) => {
      const requestId = randomUUID();
      const stop = new AbortController();
      res.once('close', () => stop.abort());
      const signal = AbortSignal.any([lifetime, stop.signal]);
      const respond = (v: unknown) => {
        if (!res.destroyed) res.end(JSON.stringify(v));
      };
      try {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 400000) throw Error();
        }
        const command = operatorCommandSchema.parse(JSON.parse(body));
        c.tail = c.tail
          .then(async () => {
            if (signal.aborted) return;
            respond(await this.call(c, runId, requestId, command, signal));
          })
          .catch(() => respond(failure(requestId, 'OPERATOR_OUTCOME_UNKNOWN')));
      } catch {
        respond(failure(requestId, 'INVALID_ARGUMENT'));
      }
    });
    lifetime.addEventListener(
      'abort',
      () => {
        server.closeAllConnections();
        server.close();
      },
      { once: true }
    );
    return server;
  }
  private call(
    c: Channel,
    runId: string,
    requestId: string,
    command: OperatorCommand,
    signal: AbortSignal
  ) {
    const bindingId = c.binding.bindingId;
    return new Promise<unknown>((resolve) => {
      const done = (value: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        delete c.reply;
        resolve(value);
      };
      const abort = () => {
        done(failure(requestId, 'OPERATOR_OUTCOME_UNKNOWN'));
        try {
          this.send(createEnvelope('operator.cancel', { bindingId, requestId }));
        } catch {
          /* Transport is gone. */
        }
      };
      const timer = setTimeout(abort, 45000);
      signal.addEventListener('abort', abort, { once: true });
      c.reply = { id: requestId, resolve: done };
      try {
        this.send(createEnvelope('operator.call', { ...c.binding, requestId, runId, command }));
      } catch {
        done(failure(requestId, 'OPERATOR_UNAVAILABLE'));
      }
    });
  }
  async hosted(
    user: number,
    conversationId: string,
    runId: string,
    root: Parameters<typeof mountCommand>[0]
  ) {
    const c = [...this.channels.values()].find(
      ({ binding: b }) =>
        b.userId === user &&
        'conversationId' in b.target &&
        b.target.conversationId === conversationId
    );
    if (!c) return;
    const life = new AbortController();
    const mount = await mountCommand(
      root,
      'mar-workbench',
      '/mar-workbench',
      this.server(c, runId, life),
      (_, source) => copyFile(bin, source)
    );
    if (c.life.signal.aborted) {
      await mount.close();
      return;
    }
    return {
      profile: mount.profile,
      close: async () => {
        life.abort();
        await mount.close();
      }
    };
  }
  async local(user: number, workspaceId: string, sessionId: string, runId: string, cwd: string) {
    const c = [...this.channels.values()].find(
      ({ binding: b }) =>
        b.userId === user &&
        'sessionId' in b.target &&
        b.target.sessionId === sessionId &&
        b.target.workspaceId === workspaceId
    );
    if (!c) return;
    const life = new AbortController(),
      server = this.server(c, runId, life);
    const directory =
      process.platform === 'win32' ? undefined : await mkdtemp(join(tmpdir(), 'mar-op-'));
    const socket = directory ? join(directory, 'op.sock') : '\\\\.\\pipe\\mar-op-' + randomUUID();
    const close = async () => {
      life.abort();
      server.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    };
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socket, resolve);
      });
      if (c.life.signal.aborted) {
        await close();
        return;
      }
      return {
        environment: {
          MAR_WORKBENCH_ROOT: cwd,
          MAR_WORKBENCH_SOCKET: socket,
          PATH: fileURLToPath(new URL('.', bin))
        },
        close
      };
    } catch (e) {
      await close();
      throw e;
    }
  }
}
