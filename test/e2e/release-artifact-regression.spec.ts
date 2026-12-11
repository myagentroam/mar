import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import type { HostedConversationSnapshot } from '../../packages/protocol/src/index.js';
import {
  decodeTerminalMessage,
  encodeTerminalMessage
} from '../../packages/protocol/src/byte-frame.js';
import {
  readTerminalRecords,
  writeTerminalRecord
} from '../../packages/protocol/src/terminal-stream.js';
// The Server owns the runtime WebSocket dependency used by the relay client.
// @ts-expect-error The dependency exposes no declaration for its ESM wrapper.
import WsClient from '../../ee/server/node_modules/ws/wrapper.mjs';
import { responseJson, terminalOutput } from './support/release-smoke-fixture.js';
import { expectWorkspaceRun, startWorkspaceRun, test } from './support/release-artifact-test.js';
import { templateDraft } from './support/hosted-conversation-flow-fixture.js';
import { testRelayPath } from './support/node-relay-fixture.js';

test('Release Node continues a model session, reads and writes files, and relays a Terminal', async ({
  page,
  smoke,
  baseURL
}) => {
  await smoke.activateLicense();
  const { nodeId, displayName, workspaceId, modelId } = await smoke.connectNode();
  const { sessionPath, runId } = await startWorkspaceRun(smoke, { nodeId, workspaceId, modelId });
  const continuation = await smoke.write<{ run: { id: string } }>(
    `${sessionPath}/messages`,
    {
      nodeId,
      workspaceId,
      clientMessageId: 'release-smoke-followup',
      content: 'Reply again.',
      modelId: modelId
    },
    202
  );
  expect(continuation.run.id).not.toBe(runId);
  await expectWorkspaceRun(smoke, { nodeId, sessionPath }, continuation.run.id);
  await expect.poll(() => smoke.modelRequests.length).toBeGreaterThanOrEqual(2);
  const file = `/api/workspaces/${workspaceId}/files/read?nodeId=${nodeId}&path=smoke.txt`;
  const fileResponse = await smoke.api.get(file);
  expect(fileResponse.status()).toBe(200);
  const original = (await fileResponse.json()).file.content as string;
  expect(original).toBe('release smoke file\n');
  await smoke.write(
    `/api/workspaces/${workspaceId}/files/write`,
    {
      nodeId,
      path: 'smoke.txt',
      content: 'release smoke updated\n',
      expectedRevision: createHash('sha256').update(original).digest('hex')
    },
    200,
    'PUT'
  );
  expect((await (await smoke.api.get(file)).json()).file.content).toBe('release smoke updated\n');
  expect(await readFile(join(smoke.workspace, 'smoke.txt'), 'utf8')).toBe(
    'release smoke updated\n'
  );
  expect((await page.request.get(file)).status()).toBe(401);
  await page.context().addCookies(await smoke.browserCookies());
  await page.goto(`/console?node=${nodeId}&workspace=${workspaceId}`);
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: displayName, exact: true })
    .click();
  await expect(
    page.locator('.workspace-tree').getByRole('button', { name: 'workspace', exact: true })
  ).toBeVisible();

  const opened = await smoke.write<{ terminal: { id: string } }>(
    '/api/terminals',
    { nodeId, workspaceId },
    201
  );
  const terminalId = opened.terminal.id;
  const { ticket } = await smoke.write<{ ticket: string }>(
    `/api/terminals/${terminalId}/attach-ticket`,
    { nodeId, workspaceId },
    201
  );
  const socket = new WsClient(
    `${baseURL!.replace('http', 'ws')}/api/relay/${encodeURIComponent(nodeId)}`,
    [],
    {
      headers: {
        origin: baseURL!,
        cookie: (await smoke.api.storageState()).cookies
          .map((cookie) => `${cookie.name}=${cookie.value}`)
          .join('; ')
      }
    }
  );
  socket.on('error', () => socket.terminate());
  try {
    const relay = await testRelayPath(socket);
    const stream = await relay.openStream(
      { kind: 'terminal', grant: ticket },
      AbortSignal.timeout(10_000)
    );
    if (stream === undefined) throw new Error('NODE_RELAY_UNAVAILABLE');
    const frames: Uint8Array[] = [];
    void (async () => {
      for await (const record of readTerminalRecords(stream)) frames.push(record);
    })().catch(() => stream.close());
    await expect
      .poll(() => frames.some((frame) => decodeTerminalMessage(frame).type === 'attach'))
      .toBe(true);
    // Node is already required on both platforms; keep the marker out of input echo.
    const command = `node -p "'RELEASE_' + 'TERMINAL_OK'"\r`;
    // Input is a binary frame: JSON metadata plus the raw bytes as payload.
    await stream.write(
      writeTerminalRecord(
        encodeTerminalMessage({ type: 'input', terminalId, data: Buffer.from(command, 'utf8') })
      )
    );
    await expect
      .poll(() => terminalOutput(frames))
      .toMatch(/(?:^|[\r\n])RELEASE_TERMINAL_OK[ \t]*[\r\n]/u);
  } finally {
    socket.close();
    await smoke.write(`/api/terminals/${terminalId}`, { nodeId }, 200, 'DELETE');
  }
});

test(
  'Release Node publishes and runs an isolated hosted conversation',
  { tag: '@linux' },
  async ({ smoke, page }) => {
    await smoke.activateLicense();
    const {
      nodeId,
      workspaceId,
      modelId: modelConfigId,
      providerModelId,
      organizationId
    } = await smoke.connectNode({ hosting: true });
    expect(modelConfigId).not.toBe(providerModelId);
    const { nodes } = await responseJson<{
      nodes: {
        id: string;
        capabilities: { conversationHosting: { state: string; reasonCode?: string } };
      }[];
    }>(await smoke.api.get('/api/nodes'));
    expect(
      nodes.find((node) => node.id === nodeId)?.capabilities.conversationHosting
    ).toMatchObject({
      state: 'AVAILABLE'
    });
    const draft = templateDraft(nodeId, workspaceId, modelConfigId);
    const created = await smoke.write<{ template: { id: string }; draft: { revision: number } }>(
      '/api/admin/conversation-templates',
      draft,
      201
    );
    const templateId = created.template.id;
    await smoke.write(
      '/api/resource-grants',
      {
        resourceType: 'TEMPLATE',
        templateId,
        targetType: 'ORGANIZATION',
        targetOrganizationId: organizationId
      },
      201
    );
    const requestId = 'release-smoke-publish';
    await smoke.write(
      `/api/admin/conversation-templates/${templateId}/publish`,
      {
        templateId,
        draftRevision: created.draft.revision,
        requestId
      },
      202
    );
    await expect
      .poll(
        async () =>
          (
            await responseJson<{ job: { status: string } }>(
              await smoke.api.get(
                `/api/admin/conversation-templates/${templateId}/publish-jobs/${requestId}`
              )
            )
          ).job.status,
        { timeout: 30_000 }
      )
      .toBe('SUCCEEDED');
    const result = await smoke.write<{ conversation: { id: string } }>(
      `/api/nodes/${nodeId}/hosted-conversations`,
      { templateId, clientRequestId: 'release-smoke-conversation' },
      201
    );
    const path = `/api/nodes/${nodeId}/hosted-conversations/${result.conversation.id}`;
    await smoke.write(
      `${path}/messages`,
      {
        clientMessageId: 'release-smoke-message',
        prompt: 'release-smoke-tool',
        attachmentIds: [],
        modelId: modelConfigId
      },
      200
    );
    await expect
      .poll(
        async () => {
          const snapshot = await responseJson<HostedConversationSnapshot>(
            await smoke.api.get(path)
          );
          return {
            status: snapshot.turns.at(-1)?.status,
            activeRun: snapshot.run,
            error: snapshot.error,
            replies: snapshot.turns
              .flatMap((turn) => turn.items)
              .filter((item) => item.kind === 'assistant_message')
              .map((item) => item.payload.text)
          };
        },
        {
          timeout: 30_000
        }
      )
      .toEqual({
        status: 'SUCCEEDED',
        activeRun: null,
        error: null,
        replies: ['Hosted conversation']
      });
    const snapshot = await responseJson<HostedConversationSnapshot>(await smoke.api.get(path));
    expect(snapshot.turns.flatMap((turn) => turn.items)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'command_execution',
          status: 'COMPLETED',
          payload: expect.objectContaining({
            exitCode: 0,
            output: expect.objectContaining({
              blocks: expect.arrayContaining([
                expect.objectContaining({
                  channel: 'STDOUT',
                  text: expect.stringContaining('RELEASE_HOSTED_SANDBOX_OK')
                })
              ])
            })
          })
        })
      ])
    );
    expect((await page.request.get(path)).status()).toBe(401);
  }
);
