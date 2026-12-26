import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import {
  OpenCode,
  isMessageNotFoundError,
  type OpenCodeClient,
  type SessionMessageInfo,
  type ExperimentalMcpAddInput,
  type FormInfo1
} from '@opencode/client';
import { join } from 'node:path';
import { projectMessages, projectEvents } from './native-projection.js';
import { minimalRunnerEnvironment, platformCliInvocation } from '../../operational.js';
import { terminateProcessTree } from '../../process-tree.js';
import type { OpenCodeProviderCatalog } from '../../opencode-runtime.js';

const START_TIMEOUT_MS = 10_000;

export interface OpenCodeServerOptions {
  readonly command?: string;
  readonly startTimeoutMs?: number;
  readonly spawnProcess?: typeof spawn;
}

/** Owns one supervised backend and its startup I/O. Request cancellation is caller-scoped;
 * Stopping cancels startup and joins it along with child termination.
 */
export class OpenCodeServerClient {
  private child: ChildProcess | undefined;
  private client: OpenCodeClient | undefined;
  private starting: Promise<void> | undefined;
  private startingController: AbortController | undefined;
  private environment: Readonly<Record<string, string>> = {};

  constructor(private readonly options: OpenCodeServerOptions = {}) {}

  configureEnvironment(environment: Readonly<Record<string, string>>): void {
    if (this.child !== undefined) throw new Error('OPENCODE_SERVER_ALREADY_STARTED');
    this.environment = { ...environment };
  }

  async start(): Promise<void> {
    if (this.client !== undefined) return;
    if (this.starting !== undefined) return this.starting;
    const controller = new AbortController();
    const starting = this.startServer(controller.signal);
    this.startingController = controller;
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) {
        this.starting = undefined;
        this.startingController = undefined;
      }
    }
  }

  private async startServer(signal: AbortSignal): Promise<void> {
    await Promise.resolve();
    signal.throwIfAborted();
    const port = await availablePort();
    signal.throwIfAborted();
    const password = randomBytes(24).toString('base64url');
    const invocation = platformCliInvocation(this.options.command ?? 'opencode', [
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port)
    ]);
    const spawnProcess = this.options.spawnProcess ?? spawn;
    const child = spawnProcess(invocation.command, invocation.args, {
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        ...minimalRunnerEnvironment(),
        ...this.environment,
        OPENCODE_SERVER_USERNAME: 'opencode',
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_DISABLE_AUTOUPDATE: 'true'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const client = OpenCode.make({
      baseUrl: `http://127.0.0.1:${port}`,
      headers: { authorization }
    });
    try {
      await waitUntilHealthy(
        `http://127.0.0.1:${port}/api/info`,
        authorization,
        child,
        this.options.startTimeoutMs ?? START_TIMEOUT_MS,
        signal
      );
      signal.throwIfAborted();
      this.client = client;
    } catch (error) {
      await this.stopChild(child);
      throw error;
    }
  }

  async providers(directory: string): Promise<OpenCodeProviderCatalog> {
    const client = await this.requireClient();
    const location = { directory };
    const configs = await client.config.get({ location });
    const files = new Set(
      ['opencode.json', 'opencode.jsonc'].map((name) =>
        join(directory, '.config', 'opencode', name)
      )
    );
    const configured = new Set<string>();
    for (const doc of configs)
      if (doc.type === 'document' && doc.path && files.has(doc.path))
        for (const [provider, config] of Object.entries(doc.info.providers ?? {}))
          for (const id of Object.keys(config.models ?? {})) configured.add(provider + '/' + id);
    if (!configured.size) return { all: [], connected: [] };
    // The V2 catalog is populated asynchronously after location initialization.
    const list = () => client.model.list({ location, types: ['chat'] });
    let models = await list();
    for (const delay of [100, 250, 500, 1000, 2000]) {
      if (models.data.some((m) => configured.has(m.providerID + '/' + m.id))) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      models = await list();
    }
    // Do not cache an uninitialized catalog as a successful empty profile.
    if (!models.data.length) throw new Error('OPENCODE_MODEL_CATALOG_UNAVAILABLE');
    const all = models.data
      .filter((m) => m.enabled && configured.has(m.providerID + '/' + m.id))
      .map((m) => ({
        id: m.providerID,
        source: 'config' as const,
        models: {
          [m.id]: {
            id: m.id,
            name: m.name,
            limit: m.limit,
            variants: Object.fromEntries(m.variants.map((v) => [v.id, {}]))
          }
        }
      }));
    return { all, connected: all.map((p) => p.id) };
  }
  async configureMcp(directory: string, mcp: unknown) {
    if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return;
    const client = await this.requireClient();
    for (const [server, config] of Object.entries(mcp))
      await client.experimental.mcp.add({
        location: { directory },
        server,
        config: config as ExperimentalMcpAddInput['config']
      });
  }
  async sessions(
    directory: string,
    limit = 100,
    signal?: AbortSignal
  ): Promise<readonly unknown[]> {
    signal?.throwIfAborted();
    const client = await this.requireClient();
    signal?.throwIfAborted();
    try {
      const { data } = await client.session.list({ directory, limit }, signal ? { signal } : {});
      return data.map((s) => ({
        id: s.id,
        parentID: s.parentID,
        time: s.time,
        directory: s.location.directory,
        title: s.title ?? ''
      }));
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }
  async session(_directory: string, sessionID: string) {
    const s = await (await this.requireClient()).session.get({ sessionID });
    return { ...s, directory: s.location.directory, title: s.title ?? '' };
  }
  async sessionStatus(_directory: string, sessionID: string, signal?: AbortSignal) {
    const client = await this.requireClient();
    const active = await client.session.active(signal ? { signal } : {});
    return { type: active[sessionID]?.type === 'running' ? 'busy' : 'idle' };
  }
  async createSession(directory: string, title?: string) {
    return (await this.requireClient()).session.create({ location: { directory }, title });
  }
  async forkSession(_directory: string, sessionID: string, boundary: string) {
    const match = /^(before|tip):(.+)$/.exec(boundary);
    if (!match) throw new Error('SESSION_REWIND_TARGET_INVALID');
    const kind = match[1],
      messageID = match[2]!;
    const client = await this.requireClient();
    if (kind === 'before') {
      try {
        await client.session.message.get({ sessionID, messageID });
      } catch (error) {
        throw new Error(
          isMessageNotFoundError(error)
            ? 'SESSION_REWIND_TARGET_INVALID'
            : 'OPENCODE_REQUEST_FAILED'
        );
      }
      return client.session.fork({ sessionID, before: messageID });
    }
    const latest = await client.message.list({ sessionID, order: 'desc', limit: 1 });
    if (latest.data[0]?.id !== messageID) throw new Error('SESSION_REWIND_TARGET_INVALID');
    return client.session.fork({ sessionID });
  }
  async messages(
    directory: string,
    sessionID: string,
    limit = 100,
    recovery?: { readonly since: number; readonly signal: AbortSignal }
  ): Promise<readonly unknown[]> {
    let page = await this.messagePage(directory, sessionID, { limit }, recovery?.signal);
    const messages = [...page.messages];
    const cursors = new Set<string>();
    while (recovery !== undefined && page.nextCursor !== null) {
      if (
        page.messages.some((value) => {
          const created = (value as { info?: { time?: { created?: number } } })?.info?.time
            ?.created;
          return typeof created === 'number' && created < recovery.since;
        })
      )
        break;
      if (cursors.has(page.nextCursor)) throw new Error('OPENCODE_MESSAGE_CURSOR_REPEATED');
      cursors.add(page.nextCursor);
      page = await this.messagePage(
        directory,
        sessionID,
        { limit, before: page.nextCursor },
        recovery.signal
      );
      messages.unshift(...page.messages);
    }
    return messages;
  }

  async messagePage(
    _directory: string,
    sessionID: string,
    input: { readonly limit: number; readonly before?: string },
    signal?: AbortSignal
  ): Promise<{ readonly messages: readonly unknown[]; readonly nextCursor: string | null }> {
    const client = await this.requireClient();
    // V2 caps requests at 200 and the cursor already encodes the sort order.
    // Join native rows first: a user and its assistant can straddle two pages.
    const rows: SessionMessageInfo[] = [];
    let cursor = input.before;
    const seen = new Set<string>();
    const list = (limit: number) =>
      client.message.list(
        { sessionID, limit, ...(cursor === undefined ? { order: 'desc' } : { cursor }) },
        signal ? { signal } : {}
      );
    do {
      if (cursor !== undefined) seen.add(cursor);
      const page = await list(Math.min(200, input.limit - rows.length));
      rows.push(...page.data);
      cursor = page.cursor.next ?? undefined;
      if (cursor !== undefined && seen.has(cursor))
        throw new Error('OPENCODE_MESSAGE_CURSOR_REPEATED');
      if (input.limit <= 200 || !page.data.length) break;
    } while (cursor !== undefined && rows.length < input.limit);
    // Even the last nonempty V2 page can have a cursor. Only mark a bounded
    // history window truncated when there is an actual older row.
    if (input.limit > 200 && cursor !== undefined && !(await list(1)).data.length)
      cursor = undefined;
    return { messages: projectMessages(sessionID, rows.reverse()), nextCursor: cursor ?? null };
  }
  async updateSession(_directory: string, sessionID: string, title: string) {
    return (await this.requireClient()).session.update({ sessionID, title });
  }
  async deleteSession(_directory: string, sessionID: string) {
    return (await this.requireClient()).session.remove({ sessionID });
  }
  async abort(_directory: string, sessionID: string) {
    const result = await (await this.requireClient()).session.interrupt({ sessionID });
    if (!result.interrupted) throw new Error('OPENCODE_NOT_INTERRUPTED');
  }
  async summarize(_directory: string, sessionID: string, _model: string) {
    const client = await this.requireClient();
    // Compact only enqueues work. A successful execution can still contain a failed compaction.
    const { id: messageID } = await client.session.compact({ sessionID });
    await client.session.wait({ sessionID });
    const result = await client.session.message.get({ sessionID, messageID });
    if (result.type !== 'compaction' || result.status !== 'completed')
      throw new Error('OPENCODE_COMPACT_FAILED');
  }
  private readonly requests = new Map<string, string>();
  private readonly forms = new Map<string, FormInfo1>();
  async replyPermission(_directory: string, requestID: string, decision: 'APPROVED' | 'REJECTED') {
    const sessionID = this.requests.get(requestID);
    if (!sessionID) throw new Error('OPENCODE_PERMISSION_UNKNOWN');
    await (
      await this.requireClient()
    ).permission.reply({
      sessionID,
      requestID,
      decision: decision === 'APPROVED' ? 'once' : 'reject'
    });
    this.requests.delete(requestID);
  }
  async replyQuestion(_directory: string, formID: string, answers: readonly (readonly string[])[]) {
    const form = this.forms.get(formID);
    if (!form) throw new Error('OPENCODE_FORM_UNKNOWN');
    const answer = Object.fromEntries(
      form.fields.map((f, i) => {
        const values = (answers[i] ?? []).map(
          (v) => ('options' in f ? f.options?.find((o) => o.label === v)?.value : undefined) ?? v
        );
        return [
          f.key,
          f.type === 'multiselect'
            ? values
            : f.type === 'boolean'
              ? values[0] === 'true'
              : f.type === 'integer' || f.type === 'number'
                ? Number(values[0])
                : (values[0] ?? '')
        ];
      })
    );
    await (
      await this.requireClient()
    ).session.form.reply({ sessionID: form.sessionID, formID, answer });
    this.forms.delete(formID);
  }
  async rejectQuestion(_directory: string, formID: string) {
    const form = this.forms.get(formID);
    if (!form) return;
    await (await this.requireClient()).session.form.cancel({ sessionID: form.sessionID, formID });
    this.forms.delete(formID);
  }
  async prompt(input: {
    readonly directory: string;
    readonly sessionID: string;
    readonly text: string;
    readonly signal?: AbortSignal;
    readonly model: string;
    readonly variant?: string;
    readonly agent?: 'plan' | 'build';
    readonly system?: string;
    readonly attachments?: readonly {
      readonly name: string;
      readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
      readonly dataBase64: string;
    }[];
  }): Promise<unknown> {
    const client = await this.requireClient();
    const separator = input.model.indexOf('/');
    if (separator <= 0 || separator === input.model.length - 1)
      throw new Error('OPENCODE_MODEL_INVALID');
    const { sessionID, signal } = input;
    signal?.throwIfAborted();
    if (input.agent) await client.session.switchAgent({ sessionID, agent: input.agent });
    signal?.throwIfAborted();
    await client.session.switchModel({
      sessionID,
      model: {
        providerID: input.model.slice(0, separator),
        id: input.model.slice(separator + 1),
        ...(input.variant ? { variant: input.variant } : {})
      }
    });
    signal?.throwIfAborted();
    await client.session.instructions.entry.put({
      sessionID,
      key: 'mar',
      value: input.system ?? ''
    });
    signal?.throwIfAborted();
    return client.session.prompt({
      sessionID,
      text: input.text,
      files: input.attachments?.map((a) => ({
        name: a.name,
        uri: `data:${a.mime};base64,${a.dataBase64}`
      }))
    });
  }
  async subscribe(
    directory: string,
    signal: AbortSignal,
    onEvent: (event: unknown) => void,
    onReady?: () => void,
    sessionID?: string
  ): Promise<void> {
    const client = await this.requireClient();
    const connection = new AbortController();
    const timeout = setTimeout(
      () => connection.abort(new Error('OPENCODE_EVENT_CONNECT_TIMEOUT')),
      this.options.startTimeoutMs ?? START_TIMEOUT_MS
    );
    try {
      const stream = client.event.subscribe({
        signal: AbortSignal.any([signal, connection.signal])
      });
      for await (const event of projectEvents(
        stream,
        directory,
        this.requests,
        this.forms,
        sessionID
      )) {
        if (event.type === 'server.connected') {
          clearTimeout(timeout);
          onReady?.();
        }
        onEvent(event);
      }
      connection.signal.throwIfAborted();
    } finally {
      clearTimeout(timeout);
    }
  }

  async stop(): Promise<void> {
    this.startingController?.abort(new Error('OPENCODE_SERVER_STOPPED'));
    const starting = this.starting;
    this.requests.clear();
    this.forms.clear();
    this.client = undefined;
    await this.stopChild(this.child);
    if (starting !== undefined) await Promise.allSettled([starting]);
  }

  private async stopChild(child: ChildProcess | undefined): Promise<void> {
    if (child === undefined || this.child !== child) return;
    this.child = undefined;
    if (child.pid === undefined) {
      child.kill('SIGTERM');
      return;
    }
    try {
      await terminateProcessTree({
        pid: child.pid,
        kill: (signal) => child.kill(signal)
      });
    } catch {
      child.kill('SIGTERM');
    }
  }

  private async requireClient(): Promise<OpenCodeClient> {
    await this.start();
    return this.client!;
  }
}

async function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : undefined;
      server.close((error) => {
        if (error !== undefined) reject(error);
        else if (port === undefined) reject(new Error('OPENCODE_PORT_UNAVAILABLE'));
        else resolve(port);
      });
    });
  });
}

async function waitUntilHealthy(
  url: string,
  authorization: string,
  child: ChildProcess,
  timeoutMs: number,
  signal: AbortSignal
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.exitCode !== null) throw new Error('OPENCODE_SERVER_EXITED');
    try {
      const response = await fetch(url, {
        headers: { authorization },
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.min(1_000, Math.max(1, deadline - Date.now())))
        ])
      });
      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        const info = (await response.json()) as { version?: string };
        if (/^2\.\d+\.\d+$/.test(info.version ?? '')) return;
      }
    } catch {
      signal.throwIfAborted();
      // The child may still be binding its loopback socket.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  signal.throwIfAborted();
  throw new Error('OPENCODE_SERVER_START_TIMEOUT');
}
