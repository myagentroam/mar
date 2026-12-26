import { expect, test, type Page } from '@playwright/test';
import {
  conversationSnapshotSchema,
  type ConversationSnapshot
} from '../../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './conversation-directory-fixture.js';
import { encodeUploadOffset } from '../../../packages/protocol/src/file-upload-stream.js';
import { NodeStreamMux } from '../../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../../packages/protocol/src/node-stream-wire.js';
import { startCustomThemeFixture } from './custom-theme-vite.js';
test.beforeEach(async ({ page }) => {
  await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
});

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;

export async function expectHostedReadRing(ring: ReturnType<Page['locator']>, sizeRem = 0.875) {
  await expect(ring).toBeVisible();
  const [width, height] = await ring.evaluate((element) => {
    const { width, height } = getComputedStyle(element);
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return [parseFloat(width) / rem, parseFloat(height) / rem];
  });
  expect(width).toBeCloseTo(sizeRem);
  expect(height).toBeCloseTo(sizeRem);
}
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/conversation-entry.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

export const template = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'First template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 1
};

export const alternate = { ...template, id: 'template-2', name: 'Second template' };
const entryModel = (id: string) => ({
  id,
  name: id === 'model-1' ? 'Model One' : 'Model Two',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  modelId: id,
  contextWindowTokens: 100000,
  maxOutputTokens: 8192,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  titleGeneration: false,
  codeMode: false,
  conversationModel: true,
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true,
  sortOrder: 0
});

export const models = [entryModel('model-1'), entryModel('model-2')] as const;

export async function openEntry(
  page: Page,
  templateName = template.name,
  theme = 'dark',
  availableModels = models
) {
  const state = { failCatalog: false, modelAvailable: true, alternateAvailable: false };
  const creations: Array<{
    templateId: string;
    modelId: string;
    clientRequestId: string;
    secretDraftId: string;
  }> = [];
  let catalogReads = 0;
  let modelReads = 0;
  await page.route('**/api/conversation-templates', async (route) => {
    catalogReads += 1;
    await route.fulfill({
      status: state.failCatalog ? 503 : 200,
      json: state.failCatalog
        ? { error: 'CATALOG_UNAVAILABLE' }
        : {
            templates: state.alternateAvailable
              ? [{ ...template, name: templateName }, alternate]
              : [{ ...template, name: templateName }]
          }
    });
  });
  await page.route('**/conversation-templates/*/model-options', async (route) => {
    modelReads += 1;
    await route.fulfill({
      json: {
        models: state.modelAvailable ? availableModels : [availableModels[0]],
        defaultModelId: 'model-1'
      }
    });
  });
  await page.route('**/api/nodes/node-1/conversations', async (route) => {
    creations.push(route.request().postDataJSON() as (typeof creations)[number]);
    // Unknown create result deliberately stops before Watch/upload/send; no backend is started.
    await route.abort('failed');
  });
  await page.goto(`${fixture.url}conversation-entry.html?theme=${theme}`);
  const modelControl = page.locator('.conversation-model-slot .mar-ui-select__trigger');
  await expect(modelControl).toHaveText(availableModels[0].name + ' High');
  await modelControl.click();
  await page.getByRole('option', { name: availableModels[1].name, exact: true }).click();
  await expect(modelControl).toHaveText(availableModels[1].name + ' High');
  return {
    state,
    creations,
    modelControl,
    catalogReads: () => catalogReads,
    modelReads: () => modelReads
  };
}

export async function refreshCatalog(page: Page, f: Awaited<ReturnType<typeof openEntry>>) {
  const reads = f.catalogReads();
  const modelReads = f.modelReads();
  const trigger = page.locator('.conversation-template-trigger');
  await trigger.click();
  await expect.poll(f.catalogReads).toBe(reads + 1);
  await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
  if (!f.state.failCatalog) await expect.poll(f.modelReads).toBe(modelReads + 1);
  await expect(f.modelControl).not.toHaveAttribute('aria-busy', 'true');
}

export function conversationHistoryTurn(
  sessionId: string,
  message: string
): ConversationSnapshot['turns'][number] {
  return {
    id: 'turn-1',
    sessionId,
    runId: null,
    userItemId: 'user-1',
    status: 'SUCCEEDED',
    model: null,
    effort: null,
    access: null,
    startedAt: 1,
    completedAt: 1,
    items: [
      {
        id: 'user-1',
        sessionId,
        turnId: 'turn-1',
        runId: null,
        parentItemId: null,
        sourceSequence: null,
        revision: 1,
        status: 'COMPLETED',
        startedAt: 1,
        completedAt: 1,
        kind: 'user_message',
        payload: { clientMessageId: null, text: message, delivery: 'ACCEPTED', contexts: [] }
      }
    ]
  };
}

export async function openHostedSend(
  page: Page,
  {
    theme = 'dark',
    paged = false,
    previewFiles,
    historyVersion,
    historyTurns = []
  }: {
    theme?: string;
    paged?: boolean;
    previewFiles?: ConversationSnapshot['files'];
    historyVersion?: string;
    historyTurns?: ConversationSnapshot['turns'];
  } = {}
) {
  const snapshot = conversationSnapshotSchema.parse({
    conversation: {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: template.id,
      templateName: template.name,
      activeVersionId: 'version-1',
      title: 'Existing conversation',
      titleSource: 'CUSTOM' as const,
      pinnedAt: null,
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      projectId: null,
      directoryVersion: 1
    },
    template,
    run: null,
    turns: historyTurns,
    historyVersion,
    ...(paged ? { fileListing: 'paged' } : {}),
    historyNextCursor: null,
    files: previewFiles ?? [],
    models,
    error: null,
    snapshotSequence: 1
  });
  const requests: { prompt: string; clientMessageId: string }[] = [];
  const replies: ((failure: boolean | 'cancelled') => void)[] = [];
  const run = {
    id: 'run-1',
    status: 'RUNNING',
    startedAt: Date.now() - 5_000,
    completedAt: null
  } as const;
  let watchId: string;
  let sequence = 1;
  await page.route('**/api/hosted-template-fixture/current', (route) =>
    route.fulfill({ json: snapshot })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    route.fulfill({ json: makeConversationDirectoryPage([snapshot.conversation]) })
  );
  await page.route('**/conversations/conversation-1/watch', (route) => {
    if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
    watchId = route.request().postDataJSON().watchId;
    return route.fulfill({
      json: {
        accepted: true,
        watchId,
        nodeGeneration: 'fixture-generation',
        expiresAt: Date.now() + 30_000
      }
    });
  });
  await page.route('**/conversations/conversation-1/messages', async (route) => {
    requests.push(route.request().postDataJSON());
    const failure = await new Promise<boolean | 'cancelled'>((resolve) => replies.push(resolve));
    if (failure) {
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code:
              failure === 'cancelled' ? 'CONVERSATION_START_CANCELLED' : 'CONVERSATION_RUN_ACTIVE'
          }
        }
      });
    }
    return route.fulfill({ json: { conversation: snapshot.conversation, run } });
  });

  await page.goto(
    `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-events=1&theme=${theme}`
  );
  const composer = page.locator('form.composer-host');
  const input = composer.locator('textarea');
  const send = composer.locator('.conversation-send-button');
  const working = composer.locator('.composer-working');
  const sending = working.getByText('Sending…', { exact: true });
  const elapsed = composer.locator('.composer-elapsed');
  const prompt = 'Display this only from Hosted Watch.';
  const message = page.locator('.conversation-timeline-scroll').getByText(prompt, { exact: true });

  async function emit(payload: object) {
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
      {
        type: 'watch.conversation.event',
        workbenchConnectionId: 'fixture-connection',
        watchId,
        nodeGeneration: 'fixture-generation',
        nodeId: snapshot.conversation.nodeId,
        conversationId: snapshot.conversation.id,
        event: {
          sequence: ++sequence,
          category: 'conversation',
          payload: { conversationId: snapshot.conversation.id, ...payload }
        }
      }
    );
  }

  async function emitRun(status: 'RUNNING' | 'CANCELLING' | 'SUCCEEDED' = 'RUNNING') {
    const { clientMessageId } = requests.at(-1)!;
    await emit({
      kind: 'run',
      run: { ...run, status, completedAt: status === 'SUCCEEDED' ? Date.now() : null }
    });
    if (status === 'RUNNING')
      await emit({
        kind: 'runtime',
        runtimeEvent: {
          kind: 'ITEM',
          executionId: run.id,
          turnId: 'turn-1',
          sequence: 1,
          createdAt: run.startedAt,
          payload: {
            item: {
              itemId: 'user-1',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: { clientMessageId, text: prompt, contexts: [], delivery: 'ACCEPTED' }
            }
          }
        }
      });
  }
  const emitActivity = (status: 'RUNNING' | 'CANCELLING' | 'IDLE', version: number) =>
    page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
      {
        type: 'conversation.activity',
        nodeId: snapshot.conversation.nodeId,
        conversationId: snapshot.conversation.id,
        activity: { status, version, updatedAt: version }
      }
    );
  return {
    composer,
    input,
    send,
    sending,
    working,
    elapsed,
    prompt,
    message,
    requests,
    emit,
    snapshot,
    run,
    settle(
      turns: ConversationSnapshot['turns'],
      update: Pick<ConversationSnapshot, 'historyVersion' | 'pruned'> = {}
    ) {
      return page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
        {
          type: 'watch.conversation.snapshot',
          workbenchConnectionId: 'fixture-connection',
          watchId,
          nodeGeneration: 'fixture-generation',
          nodeId: snapshot.conversation.nodeId,
          conversationId: snapshot.conversation.id,
          snapshotSequence: 2,
          expiresAt: Date.now() + 30_000,
          payload: { ...snapshot, ...update, turns, snapshotSequence: sequence }
        }
      );
    },
    emitRun,
    emitActivity,
    reply(failure: boolean | 'cancelled' = false) {
      const resolve = replies.shift();
      if (resolve === undefined) throw new Error('No pending Hosted message POST');
      resolve(failure);
    },
    release() {
      for (const resolve of replies.splice(0)) resolve(false);
    }
  };
}

export async function installConversationFileRelay(page: Page) {
  const uploads = new Map<
    string,
    { name: string; size: number; mimeType: string; purpose: string; parts: Buffer[] }
  >();
  const order: string[] = [];
  let carriers = 0;
  let oldRequests = 0;
  await page.route(
    '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-2/content**',
    (route) => {
      oldRequests++;
      return route.abort();
    }
  );
  const rangeReads: Array<{ offset: number; length: number } | undefined> = [];
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads(?:\/|$)/u,
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/preflight')) {
        const { files } = route.request().postDataJSON() as { files: { name: string }[] };
        return route.fulfill({
          json: { files: files.map(({ name }) => ({ name, status: 'READY' })) }
        });
      }
      if (path.endsWith('/uploads')) {
        const { name, size, mimeType, purpose } = route.request().postDataJSON() as {
          purpose: string;
          name: string;
          size: number;
          mimeType: string;
        };
        const uploadId = `upload-${uploads.size + 1}`;
        uploads.set(uploadId, { name, size, mimeType, purpose, parts: [] });
        return route.fulfill({
          json: {
            upload: {
              uploadId,
              conversationId: 'conversation-1',
              name,
              size,
              mimeType,
              receivedBytes: 0,
              status: 'UPLOADING'
            }
          }
        });
      }
      const uploadId = path.split('/').at(-2)!;
      if (path.endsWith('/stream-ticket')) return route.fulfill({ json: { ticket: uploadId } });
      if (path.endsWith('/complete')) {
        order.push(`complete:${uploadId}`);
        const { name, size, mimeType, parts } = uploads.get(uploadId)!;
        const receivedBytes = Buffer.concat(parts).byteLength;
        return route.fulfill({
          json: {
            upload: {
              uploadId,
              conversationId: 'conversation-1',
              name,
              size,
              mimeType,
              receivedBytes,
              status: 'COMPLETED',
              file: {
                id: `file-${uploadId}`,
                deleteRevision: `rev-${uploadId}`,
                conversationId: 'conversation-1',
                category:
                  uploads.get(uploadId)!.purpose === 'MESSAGE_ATTACHMENT' ? 'ATTACHMENT' : 'UPLOAD',
                relativePath: name,
                displayName: name,
                mimeType,
                size,
                source: 'USER',
                createdAt: 2,
                updatedAt: 2
              }
            }
          }
        });
      }
      oldRequests++;
      return route.abort();
    }
  );
  await page.routeWebSocket(/\/api\/relay\/node-1\?conversationId=conversation-1$/u, (socket) => {
    carriers++;
    const mux = new NodeStreamMux({
      maxStreams: 2,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        if (kind === 'conversation-file-download') {
          return async (stream) => {
            const bytes = Buffer.concat(uploads.get('upload-2')!.parts);
            const range = rangeReads[Number(grant)] ?? { offset: 0, length: bytes.byteLength };
            await stream.write(bytes.subarray(range.offset, range.offset + range.length));
            await stream.endWrite();
            for await (const chunk of stream)
              throw new Error(`Unexpected reverse DATA (${chunk.byteLength} bytes)`);
          };
        }
        const target = uploads.get(grant);
        if (kind !== 'conversation-file-upload' || target === undefined) return undefined;
        return async (stream) => {
          let offset = 0;
          await stream.write(encodeUploadOffset(offset));
          for await (const bytes of stream) {
            target.parts.push(Buffer.from(bytes));
            offset += bytes.byteLength;
            await stream.write(encodeUploadOffset(offset));
          }
          order.push(`fin:${grant}`);
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  return { uploads, order, rangeReads, carriers: () => carriers, oldRequests: () => oldRequests };
}
