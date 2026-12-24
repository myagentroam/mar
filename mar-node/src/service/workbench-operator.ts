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
  reply?: { id: string; resolve: (v: OperatorReply) => void };
};
function unavailable(requestId: string, reason: unknown) {
  const message =
    reason === 'revoked'
      ? 'Access was revoked. Ask the user to check the session title menu before starting a new Run.'
      : reason === 'removed'
        ? 'The session is no longer available. Check the session and its access.'
        : reason === 'replaced'
          ? 'The binding was replaced. Send a new message in the authorized session.'
          : 'The workbench disconnected. Wait for reconnection and inspect the page with describe. If the tab changed, start a new Run.';
  return { requestId, error: { code: 'OPERATOR_UNAVAILABLE', message } };
}
function failure(requestId: string, code: string) {
  return {
    requestId,
    error: { code, message: 'Workbench command did not complete. Reobserve before retrying.' }
  };
}
/** A Run keeps its local socket. Only a new command may use a freshly verified binding. */
export class WorkbenchOperatorControl {
  private channels = new Map<string, Channel>();
  constructor(private send: (frame: NodeEnvelope) => void) {}
  disconnect() {
    for (const c of this.channels.values()) c.life.abort('disconnected');
    this.channels.clear();
  }
  handle(frame: NodeEnvelope) {
    if (frame.type === 'operator.bind') {
      const data = operatorBindingSchema.safeParse(frame.payload);
      if (data.success) {
        const binding = data.data;
        this.channels.set(binding.bindingId, {
          binding,
          life: new AbortController()
        });
      }
      return true;
    }
    if (frame.type === 'operator.stop') {
      const id = (frame.payload as { bindingId?: string } | null)?.bindingId;
      if (id) {
        this.channels
          .get(id)
          ?.life.abort((frame.payload as { reason?: string }).reason ?? 'revoked');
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
    const server = createServer(async (req, res) => {
      const requestId = randomUUID();
      const stop = new AbortController();
      res.once('close', () => stop.abort());
      // Server owns terminal routing. Only a disconnect can resume the same route.
      if (c.life.signal.reason === 'disconnected') c = this.channels.get(c.binding.bindingId) ?? c;
      // Pin this request before reading its body. In-flight commands never migrate.
      const channel = c;
      const signal = AbortSignal.any([life.signal, channel.life.signal, stop.signal]);
      const respond = (v: unknown) => {
        if (!res.destroyed) res.end(JSON.stringify(v));
      };
      // Retired Run sockets can explain why they stopped, never dispatch on a new binding.
      if (channel.life.signal.aborted)
        return respond(unavailable(requestId, channel.life.signal.reason));
      let command: OperatorCommand;
      try {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 400000) throw Error();
        }
        command = operatorCommandSchema.parse(JSON.parse(body));
      } catch {
        return respond(failure(requestId, 'INVALID_ARGUMENT'));
      }
      if (signal.aborted) return respond(unavailable(requestId, channel.life.signal.reason));
      if (channel.reply)
        return respond({
          requestId,
          error: {
            code: 'OPERATOR_BUSY',
            message: 'Another command is pending. Wait for its result before continuing.'
          }
        });
      try {
        respond(await this.call(channel, runId, requestId, command, signal));
      } catch {
        respond(failure(requestId, 'OPERATOR_OUTCOME_UNKNOWN'));
      }
    });
    life.signal.addEventListener(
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
        done(unavailable(requestId, 'disconnected'));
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
