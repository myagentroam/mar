import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// @ts-expect-error The production Server owns this runtime-only WebSocket client dependency.
import { WebSocket as RelayWebSocket } from '../../../ee/server/node_modules/ws/wrapper.mjs';
import { openNodeRelayPath } from '../../../packages/protocol/src/node-relay-path.js';
import { sendFileUploadBody } from '../../../packages/web-core/src/service/workspace-upload-stream.js';
import {
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Page
} from '@playwright/test';
import {
  type ConversationFileProjection,
  type ConversationFiles,
  type ConversationSnapshot
} from '../../../packages/protocol/src/index.js';
import './conversation-flow-fixture.js';
import { isolatedRunnerEnvironment } from '../../support/isolate-runner-environment.js';
export interface AuthenticatedContext {
  readonly context: APIRequestContext;
  readonly csrfToken: string;
  readonly cookie: string;
}
export interface NodeProcess {
  readonly child: ChildProcess;
  readonly output: () => string;
}

interface ConversationImageSeed {
  readonly runId: string;
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly mime: string;
}

interface ConversationDiskSession {
  readonly homeDirectory: string;
  readonly sessionId: string;
}
export interface WorkbenchWatchClient {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly connectionId: string;
}
export function startNodeConnector(
  configPath: string,
  conversationImageSeed?: ConversationImageSeed
): NodeProcess {
  const source = `
    import { NodeConnector } from './mar-node/src/connector.ts';
    import { unavailableCapabilities } from './mar-node/src/capabilities.ts';
    const conversationImageSeed = process.argv[2] === undefined
      ? undefined
      : JSON.parse(process.argv[2]);
    const connector = new NodeConnector({
      configPath: process.argv[1],
      capabilities: {
        ...unavailableCapabilities(),
        platform: 'linux',
        architecture: 'x64',
        marAgent: { available: true },
      },
      conversationHostingProbe: async () => ({ available: true, version: '0.11.1' }),
      reconnect: false
    });
    process.on('message',message=>{if(message==='sync-connectors')void connector.connectorSync.syncNow();});
    await connector.start();
    if (conversationImageSeed !== undefined) {
      const [image] = connector.runAttachmentService.registerNativeImages(
        conversationImageSeed.runId,
        [conversationImageSeed.root],
        [{
          name: conversationImageSeed.name,
          mime: conversationImageSeed.mime,
          localPath: conversationImageSeed.path
        }]
      );
      if (typeof image?.imageRef !== 'string') throw new Error('HOSTED_IMAGE_REF_MISSING');
      console.log('HOSTED_IMAGE_REF=' + image.imageRef);
    }
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await connector.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
  `;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      source,
      configPath,
      ...(conversationImageSeed === undefined ? [] : [JSON.stringify(conversationImageSeed)])
    ],
    {
      cwd: process.cwd(),
      env: isolatedRunnerEnvironment(join(dirname(configPath), 'runner-home'), {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH:
          process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME!, '.cache', 'ms-playwright')
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    }
  );
  let output = '';
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  return { child, output: () => output };
}
export async function stopNodeConnector(node: NodeProcess): Promise<void> {
  if (node.child.exitCode !== null) return;
  node.child.kill('SIGTERM');
  const exited = once(node.child, 'exit');
  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      node.child.kill('SIGKILL');
      reject(new Error(`HOSTED_NODE_STOP_TIMEOUT\n${node.output().slice(-4_000)}`));
    }, 10_000);
    timer.unref();
  });
  await Promise.race([exited, timeout]);
}
export function clearConversationIndex(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
    timeout: 5_000
  });
  try {
    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name='conversation_files'").get()
    ).toBeUndefined();
    // Remove conversation metadata only. Files must remain recoverable from the directories.
    database.exec(`
      BEGIN IMMEDIATE;
      DELETE FROM hosted_conversation_messages;
      DELETE FROM hosted_conversations;
      COMMIT;
    `);
  } finally {
    database.close();
  }
}
export async function login(
  baseURL: string,
  username: string,
  currentPassword: string,
  password: string
): Promise<AuthenticatedContext> {
  const bootstrap = await playwrightRequest.newContext({ baseURL });
  const loginResponse = await bootstrap.post('/api/auth/login', {
    data: { username, password: currentPassword }
  });
  const loginBody = await expectJson<{ csrfToken: string }>(loginResponse, 200);
  const loginCookie = responseCookie(loginResponse);
  await bootstrap.dispose();
  const passwordContext = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { cookie: loginCookie }
  });
  const changed = await passwordContext.post('/api/auth/change-password', {
    headers: { 'x-csrf-token': loginBody.csrfToken },
    data: { currentPassword, password }
  });
  const changedBody = await expectJson<{ csrfToken: string }>(changed, 200);
  const changedCookie = responseCookie(changed);
  await passwordContext.dispose();
  const context = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { cookie: changedCookie }
  });
  return { context, csrfToken: changedBody.csrfToken, cookie: changedCookie };
}
export async function openWorkbenchWatch(
  browser: Browser,
  baseURL: string,
  cookie: string
): Promise<WorkbenchWatchClient> {
  const separator = cookie.indexOf('=');
  if (separator <= 0) throw new Error('SESSION_COOKIE_INVALID');
  const context = await browser.newContext({ baseURL });
  await context.addCookies([
    {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseURL
    }
  ]);
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'script' ? route.abort() : route.continue()
  );
  await page.goto('/console');
  await page.evaluate(() => {
    const state = globalThis as typeof globalThis & {
      __marConversationWatchFrames?: unknown[];
      __marConversationWatchSocket?: WebSocket;
    };
    state.__marConversationWatchFrames = [];
    const endpoint = new URL('/api/workbench/live', window.location.origin);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(endpoint);
    state.__marConversationWatchSocket = socket;
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'resume' })));
    socket.addEventListener('message', (event) => {
      try {
        state.__marConversationWatchFrames!.push(JSON.parse(String(event.data)) as unknown);
      } catch {
        // The diagnostic client only records valid JSON Workbench frames.
      }
    });
    socket.addEventListener('close', (event) =>
      state.__marConversationWatchFrames!.push({
        type: 'socket.closed',
        code: event.code,
        reason: event.reason
      })
    );
    socket.addEventListener('error', () =>
      state.__marConversationWatchFrames!.push({ type: 'socket.error' })
    );
  });
  let ready: Record<string, unknown>;
  try {
    ready = await waitForWatchFrame(
      page,
      (frame) =>
        frame.type === 'workbench.ready' &&
        typeof frame.workbenchConnectionId === 'string' &&
        frame.resumed === false
    );
  } catch (error) {
    throw new Error(`HOSTED_WORKBENCH_READY_TIMEOUT\n${JSON.stringify(await watchFrames(page))}`, {
      cause: error
    });
  }
  return {
    context,
    page,
    connectionId: ready.workbenchConnectionId as string
  };
}
export async function closeWorkbenchWatch(client: WorkbenchWatchClient | undefined): Promise<void> {
  if (client === undefined) return;
  await client.page
    .evaluate(() => {
      const state = globalThis as typeof globalThis & {
        __marConversationWatchSocket?: WebSocket;
      };
      state.__marConversationWatchSocket?.close(1000, 'TEST_COMPLETE');
    })
    .catch(() => undefined);
  await client.context.close();
}
export async function startConversationWatch(
  actor: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  workbenchConnectionId: string,
  watchId: string
): Promise<void> {
  await writeJson(actor, 'POST', `/api/nodes/${nodeId}/conversations/${conversationId}/watch`, {
    mode: 'initial',
    workbenchConnectionId,
    watchId
  });
}
export async function waitForWatchFrame(
  page: Page,
  predicate: (frame: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  let selected: Record<string, unknown> | undefined;
  await expect
    .poll(
      async () => {
        const frames = await watchFrames(page);
        selected = frames.find((frame): frame is Record<string, unknown> => {
          const parsed = record(frame);
          return parsed !== undefined && predicate(parsed);
        });
        return selected !== undefined;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (selected === undefined) throw new Error('HOSTED_WORKBENCH_WATCH_FRAME_MISSING');
  return selected;
}
export async function watchFrames(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const state = globalThis as typeof globalThis & {
      __marConversationWatchFrames?: unknown[];
    };
    return state.__marConversationWatchFrames ?? [];
  });
}
export function conversationWatchPayload(
  frame: Record<string, unknown>,
  conversationId: string
): Record<string, unknown> | undefined {
  if (frame.type !== 'watch.event') return undefined;
  const event = record(frame.event);
  if (event?.type !== 'watch.conversation.event' || event.conversationId !== conversationId)
    return undefined;
  const workbenchEvent = record(event.event);
  if (workbenchEvent?.category !== 'conversation') return undefined;
  return record(workbenchEvent.payload);
}
export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export async function waitForConversationNode(
  context: APIRequestContext,
  expectedNodeId?: string
): Promise<string> {
  let selected: string | undefined;
  // Registration can appear before the first capability report from initialized hosting storage.
  await expect
    .poll(
      async () => {
        const response = await context.get('/api/nodes');
        if (!response.ok()) return undefined;
        const body = (await response.json()) as {
          nodes?: Array<{
            id?: string;
            connected?: boolean;
            capabilities?: { conversationHosting?: { state?: string } };
          }>;
        };
        const node = body.nodes?.find(
          (candidate) =>
            candidate.connected === true &&
            (expectedNodeId === undefined || candidate.id === expectedNodeId)
        );
        if (typeof node?.id !== 'string') return undefined;
        const hosting = node.capabilities?.conversationHosting;
        if (hosting?.state === 'AVAILABLE') selected = node.id;
        return hosting;
      },
      { timeout: 30_000 }
    )
    .toMatchObject({ state: 'AVAILABLE' });
  if (selected === undefined) throw new Error('HOSTED_NODE_NOT_CONNECTED');
  return selected;
}
export async function publishTemplate(
  admin: AuthenticatedContext,
  templateId: string,
  draftRevision: number,
  requestId: string,
  expectedVersion: number
): Promise<string> {
  await writeJson(
    admin,
    'POST',
    `/api/admin/conversation-templates/${templateId}/publish`,
    { templateId, draftRevision, requestId },
    202
  );
  let versionId: string | null = null;
  await expect
    .poll(
      async () => {
        const response = await admin.context.get(
          `/api/admin/conversation-templates/${templateId}/publish-jobs/${requestId}`
        );
        if (!response.ok()) return false;
        const body = (await response.json()) as {
          job?: { status?: string; versionId?: string | null };
        };
        if (body.job?.status !== 'SUCCEEDED' || typeof body.job.versionId !== 'string')
          return false;
        versionId = body.job.versionId;
        return true;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (versionId === null) throw new Error('TEMPLATE_VERSION_NOT_PUBLISHED');
  const detail = await readJson<{
    template: { publishedVersion: number | null };
    versions: Array<{ version: number }>;
  }>(admin.context, `/api/admin/conversation-templates/${templateId}`);
  expect(detail.template.publishedVersion).toBe(expectedVersion);
  expect(detail.versions.map((item) => item.version)).toEqual(
    Array.from({ length: expectedVersion }, (_, index) => expectedVersion - index)
  );
  expect(detail).not.toHaveProperty('publishJobs');
  return versionId;
}
export async function createConversation(
  actor: AuthenticatedContext,
  nodeId: string,
  templateId: string,
  clientRequestId: string,
  projectId?: string
): Promise<{ id: string; activeVersionId: string; title: string; titleSource: string }> {
  const body = await writeJson<{
    conversation: {
      id: string;
      activeVersionId: string;
      title: string;
      titleSource: string;
    };
  }>(
    actor,
    'POST',
    `/api/nodes/${nodeId}/conversations`,
    {
      templateId,
      clientRequestId,
      projectId
    },
    201
  );
  return body.conversation;
}
export async function sendMessage(
  actor: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  modelId: string,
  clientMessageId: string,
  prompt: string,
  reasoningEffort?: string
): Promise<void> {
  await writeJson(actor, 'POST', `/api/nodes/${nodeId}/conversations/${conversationId}/messages`, {
    clientMessageId,
    prompt,
    attachmentIds: [],
    reasoningEffort,
    modelId
  });
}
export async function expectOwnConversation(
  context: APIRequestContext,
  nodeId: string,
  ownConversationId: string,
  otherConversationId: string
): Promise<void> {
  const body = await readJson<{ items: Array<{ id: string }> }>(
    context,
    '/api/conversations?limit=20'
  );
  expect(body.items.map((conversation) => conversation.id)).toContain(ownConversationId);
  expect(body.items.map((conversation) => conversation.id)).not.toContain(otherConversationId);
  const denied = await context.get(`/api/nodes/${nodeId}/conversations/${otherConversationId}`);
  expect(denied.ok()).toBe(false);
}
export async function expectUserDirectories(
  conversationRoot: string,
  conversationIds: readonly string[]
): Promise<ReadonlyMap<string, ConversationDiskSession>> {
  const userDirectories = (
    await readdir(join(conversationRoot, 'users'), { withFileTypes: true })
  ).filter((entry) => entry.isDirectory());
  expect(userDirectories).toHaveLength(2);
  const sessionsByConversation = new Map<string, ConversationDiskSession>();
  const sessionDirectories: string[] = [];
  for (const user of userDirectories) {
    const sessions = (
      await readdir(join(conversationRoot, 'users', user.name, 'sessions'), { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    if (session === undefined) throw new Error('HOSTED_SESSION_DIRECTORY_MISSING');
    sessionDirectories.push(session.name);
    const conversationDirectory = join(
      conversationRoot,
      'users',
      user.name,
      'sessions',
      session.name
    );
    const manifest = JSON.parse(
      await readFile(join(conversationDirectory, 'manifest', 'conversation.json'), 'utf8')
    ) as { readonly id?: unknown; readonly sessionId?: unknown };
    if (typeof manifest.id !== 'string' || typeof manifest.sessionId !== 'string')
      throw new Error('CONVERSATION_MANIFEST_INVALID');
    sessionsByConversation.set(manifest.id, {
      homeDirectory: await realpath(join(conversationDirectory, 'home')),
      sessionId: manifest.sessionId
    });
  }
  expect(
    new Set([...sessionsByConversation.values()].map((entry) => entry.homeDirectory)).size
  ).toBe(2);
  for (const conversationId of conversationIds)
    expect(sessionsByConversation.has(conversationId)).toBe(true);
  expect(
    conversationIds.every((conversationId) =>
      sessionDirectories.every((directory) => !directory.includes(conversationId))
    )
  ).toBe(true);
  return sessionsByConversation;
}
export async function waitForSnapshot(
  context: APIRequestContext,
  nodeId: string,
  conversationId: string,
  predicate: (snapshot: ConversationSnapshot) => boolean
): Promise<ConversationSnapshot> {
  let snapshot: ConversationSnapshot | undefined;
  let lastResponse: { readonly status: number; readonly body: string } | undefined;
  try {
    await expect
      .poll(
        async () => {
          const response = await context.get(
            `/api/nodes/${nodeId}/conversations/${conversationId}`
          );
          const body = await response.text();
          if (!response.ok()) {
            lastResponse = { status: response.status(), body };
            return false;
          }
          snapshot = JSON.parse(body) as ConversationSnapshot;
          // Reply text can arrive before the command's terminal projection. Do not
          // retain an intermediate snapshot and assert its output after a later Watch frame.
          return (
            predicate(snapshot) &&
            !snapshot.turns.some((turn) =>
              turn.items.some(
                (item) => item.kind === 'command_execution' && item.status === 'IN_PROGRESS'
              )
            )
          );
        },
        { timeout: 60_000 }
      )
      .toBe(true);
  } catch (error) {
    throw new Error(
      `HOSTED_SNAPSHOT_TIMEOUT\n${JSON.stringify({ snapshot, lastResponse }, undefined, 2)}`,
      { cause: error }
    );
  }
  if (snapshot === undefined) throw new Error('HOSTED_SNAPSHOT_MISSING');
  return snapshot;
}
export async function waitForConversationFile(
  context: APIRequestContext,
  nodeId: string,
  conversationId: string,
  relativePath: string
): Promise<ConversationFileProjection> {
  let selected: ConversationFileProjection | undefined;
  await expect
    .poll(
      async () => {
        const response = await context.get(
          `/api/nodes/${nodeId}/conversations/${conversationId}/files`
        );
        if (!response.ok()) return false;
        const body = (await response.json()) as ConversationFiles;
        selected = body.files.find(
          (file) => file.category === 'FILE' && file.relativePath === relativePath
        );
        return selected !== undefined;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (selected === undefined) throw new Error('CONVERSATION_OUTPUT_FILE_MISSING');
  return selected;
}
export async function expectTemplateMemberUploads(
  baseURL: string,
  member: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  otherConversationId: string,
  revokeTemplate: () => Promise<void>
): Promise<void> {
  const endpoint = new URL(`/api/relay/${nodeId}`, baseURL);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const headers = { cookie: member.cookie, origin: new URL(baseURL).origin };
  const withoutContext = new RelayWebSocket(endpoint, { headers });
  const [deniedCode] = await once(withoutContext, 'close');
  expect(deniedCode).toBe(1008);

  endpoint.searchParams.set('conversationId', otherConversationId);
  const foreignContext = new RelayWebSocket(endpoint, { headers });
  expect((await once(foreignContext, 'close'))[0]).toBe(1008);

  endpoint.searchParams.set('conversationId', conversationId);
  const socket = new RelayWebSocket(endpoint, { headers });
  socket.binaryType = 'arraybuffer';
  const signal = AbortSignal.timeout(20_000);
  const relay = await openNodeRelayPath({
    carrier: {
      send: (bytes) =>
        new Promise((resolve, reject) =>
          socket.send(bytes, (error?: Error) => (error ? reject(error) : resolve()))
        ),
      close: () => socket.close(),
      onMessage: (receive) => socket.on('message', receive),
      onClose: (receive) => socket.once('close', receive)
    },
    maxStreams: 4,
    signal
  });
  try {
    const base = `/api/nodes/${nodeId}/conversations/${conversationId}`;
    const bytes = Uint8Array.from({ length: 400_017 }, (_, index) => (index * 97) % 251);
    const file = new File([bytes], 'relay-body.bin', { type: 'application/octet-stream' });
    const post = (path: string, data: object) =>
      member.context.post(path, {
        headers: { 'x-csrf-token': member.csrfToken },
        data
      });
    const create = await post(`${base}/uploads`, {
      name: file.name,
      mimeType: file.type,
      size: file.size,
      clientRequestId: 'hosted-relay-body'
    });
    expect(create.ok()).toBe(true);
    const {
      upload: { uploadId }
    } = (await create.json()) as { upload: { uploadId: string } };
    const target = `${base}/uploads/${uploadId}`;
    const response = await post(`${target}/stream-ticket`, {});
    expect(response.ok()).toBe(true);
    const { ticket } = (await response.json()) as { ticket: string };
    await expect(relay.openStream({ kind: 'terminal', grant: ticket }, signal)).rejects.toThrow(
      'RESOURCE_DENIED'
    );
    await expect(relay.openStream({ kind: 'file-upload', grant: ticket }, signal)).rejects.toThrow(
      'RESOURCE_DENIED'
    );
    const uploadStream = await relay.openStream(
      { kind: 'conversation-file-upload', grant: ticket },
      signal
    );
    if (uploadStream === undefined) throw new Error('Expected Hosted upload stream');
    await sendFileUploadBody(uploadStream, file, signal);
    await expect(
      relay.openStream({ kind: 'conversation-file-upload', grant: ticket }, signal)
    ).rejects.toThrow('RESOURCE_DENIED');
    const complete = await post(`${target}/complete`, {});
    expect(complete.ok()).toBe(true);
    const { upload } = (await complete.json()) as {
      upload: { receivedBytes: number; file: ConversationFileProjection };
    };
    expect(upload.receivedBytes).toBe(file.size);
    const matches = await member.context.get(`${base}/files?view=search&query=relay-body`);
    expect(await matches.json()).toMatchObject({
      files: [],
      matches: { entries: [{ path: upload.file.relativePath, kind: 'FILE' }] }
    });
    expect(
      (await member.context.get(`${base}/files?view=search&query=relay-body&path=sub`)).status()
    ).toBe(400);
    const legacy = await member.context.get(
      `${base}/files/${upload.file.id}?offset=0&limit=${file.size}`
    );
    expect(legacy.status()).toBe(404);
    expect((await member.context.get(`${base}/files/${upload.file.id}/content`)).status()).toBe(
      415
    );
    const projection = await readJson<ConversationFileProjection>(
      member.context,
      `${base}/files/${upload.file.id}/metadata`
    );
    expect(projection).toMatchObject({ id: upload.file.id, size: file.size });
    const readTicket = await post(`${base}/files/${upload.file.id}/stream-ticket`, {
      range: { offset: 3, length: file.size - 5 }
    });
    const { ticket: downloadGrant } = await expectJson<{ ticket: string }>(readTicket, 200);
    await expect(
      relay.openStream({ kind: 'conversation-file-upload', grant: downloadGrant }, signal)
    ).rejects.toThrow('RESOURCE_DENIED');
    const download = await relay.openStream(
      { kind: 'conversation-file-download', grant: downloadGrant },
      signal
    );
    if (download === undefined) throw new Error('Expected Hosted download stream');
    const downloaded: Uint8Array[] = [];
    for await (const chunk of download) downloaded.push(chunk);
    await download.endWrite();
    expect(Buffer.concat(downloaded)).toEqual(Buffer.from(bytes.subarray(3, -2)));

    // The same member can read the logical path without a file-list grant or a file ID.
    const path = '/workspace/files/' + upload.file.relativePath;
    const linked = await readJson<ConversationFileProjection>(
      member.context,
      `${base}/files/metadata?path=${encodeURIComponent(path)}`
    );
    expect(linked.logicalPath).toBe(path);
    expect(linked.deleteRevision).toBeUndefined();
    const linkTicket = await post(`${base}/files/stream-ticket`, {
      path,
      range: { offset: 7, length: 121 }
    });
    const { ticket: linkedGrant } = await expectJson<{ ticket: string }>(linkTicket, 200);
    const linkedStream = await relay.openStream(
      { kind: 'conversation-file-download', grant: linkedGrant },
      signal
    );
    if (!linkedStream) throw new Error('Expected linked file stream');
    const linkedBytes: Uint8Array[] = [];
    for await (const chunk of linkedStream) linkedBytes.push(chunk);
    await linkedStream.endWrite();
    expect(Buffer.concat(linkedBytes)).toEqual(Buffer.from(bytes.subarray(7, 128)));

    // Use the same name and request id as the durable upload. Only the purpose differs.
    for (const attachment of [file, new File([bytes], 'clip.mp4', { type: 'video/mp4' })]) {
      const temporary = await expectJson<{ upload: { uploadId: string } }>(
        await post(`${base}/uploads`, {
          purpose: 'MESSAGE_ATTACHMENT',
          name: attachment.name,
          mimeType: attachment.type,
          size: attachment.size,
          clientRequestId: attachment === file ? 'hosted-relay-body' : 'hosted-video'
        }),
        200
      );
      const attachmentTarget = `${base}/uploads/${temporary.upload.uploadId}`;
      const temporaryGrant = await expectJson<{ ticket: string }>(
        await post(`${attachmentTarget}/stream-ticket`, {}),
        200
      );
      const attachmentStream = await relay.openStream(
        { kind: 'conversation-file-upload', grant: temporaryGrant.ticket },
        signal
      );
      if (!attachmentStream) throw new Error('Expected attachment stream');
      await sendFileUploadBody(attachmentStream, attachment, signal);
      const receipt = await expectJson<{ upload: { file: ConversationFileProjection } }>(
        await post(`${attachmentTarget}/complete`, {}),
        200
      );
      expect(receipt.upload.file.category).toBe('ATTACHMENT');
      const metadata = '/files/' + receipt.upload.file.id + '/metadata';
      expect(await readJson(member.context, base + metadata)).toMatchObject({
        id: receipt.upload.file.id,
        category: 'ATTACHMENT'
      });
      expect(
        (
          await member.context.get(
            '/api/nodes/' + nodeId + '/conversations/' + otherConversationId + metadata
          )
        ).ok()
      ).toBe(false);
      if (attachment === file) {
        const { id } = receipt.upload.file;
        const grant = await expectJson<{ ticket: string }>(
          await post(`${base}/files/${id}/stream-ticket`, {
            range: { offset: 0, length: 32 }
          }),
          200
        );
        const stream = await relay.openStream(
          { kind: 'conversation-file-download', grant: grant.ticket },
          signal
        );
        if (!stream) throw new Error('Expected attachment download');
        const chunks: Uint8Array[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        await stream.endWrite();
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes.subarray(0, 32)));
      } else {
        const content = await member.context.get(
          base + '/files/' + receipt.upload.file.id + '/content',
          { headers: { Range: 'bytes=0-31' } }
        );
        expect(content.status()).toBe(206);
        expect(await content.body()).toEqual(Buffer.from(bytes.subarray(0, 32)));
      }
      const listed = await readJson<ConversationFiles>(member.context, `${base}/files`);
      expect(listed.files.map((item) => item.id)).toContain(upload.file.id);
      expect(listed.files.map((item) => item.id)).not.toContain(receipt.upload.file.id);
    }
    const pendingUpload = await post(`${base}/uploads`, {
      name: 'revoked.bin',
      mimeType: file.type,
      size: file.size,
      clientRequestId: 'hosted-relay-revoked'
    });
    expect(pendingUpload.ok(), await pendingUpload.text()).toBe(true);
    const pending = (await pendingUpload.json()) as { upload: { uploadId: string } };
    const pendingTarget = `${base}/uploads/${pending.upload.uploadId}`;
    const pendingTicket = await post(`${pendingTarget}/stream-ticket`, {});
    expect(pendingTicket.ok()).toBe(true);
    const grant = ((await pendingTicket.json()) as { ticket: string }).ticket;
    const stream = await relay.openStream({ kind: 'conversation-file-upload', grant }, signal);
    if (stream === undefined) throw new Error('Expected Hosted upload stream');
    const acks = stream[Symbol.asyncIterator]();
    expect((await acks.next()).done).toBe(false);
    await revokeTemplate();
    await expect(acks.next()).rejects.toThrow('RESOURCE_DENIED');
    expect(relay.closed).toBe(false);
    expect((await post(`${pendingTarget}/complete`, {})).ok()).toBe(false);
  } finally {
    relay.close();
  }
}
export async function readJson<T>(context: APIRequestContext, url: string): Promise<T> {
  return expectJson<T>(await context.get(url), 200);
}
export async function writeJson<T = unknown>(
  actor: AuthenticatedContext,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  data: unknown,
  expectedStatus = 200
): Promise<T> {
  const response = await actor.context.fetch(url, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  return expectJson<T>(response, expectedStatus);
}
export async function writeNoContent(
  actor: AuthenticatedContext,
  method: 'POST' | 'DELETE',
  url: string,
  data: unknown
): Promise<void> {
  const response = await actor.context.fetch(url, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  expect(response.status(), await response.text()).toBe(204);
}
export async function expectJson<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

function responseCookie(response: APIResponse): string {
  const value = response.headers()['set-cookie']?.split(';', 1)[0];
  if (value === undefined || value.length === 0) throw new Error('SESSION_COOKIE_REQUIRED');
  return value;
}
