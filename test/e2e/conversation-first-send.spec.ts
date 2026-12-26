import { expect, test, type Page } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import { encodeUploadOffset } from '../../packages/protocol/src/file-upload-stream.js';
import { NodeStreamMux } from '../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../packages/protocol/src/node-stream-wire.js';
import {
  emitMockConversationEvent,
  fulfillMockConversationWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';

const template = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'First message template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 1
};
const created = conversationSnapshotSchema.parse({
  conversation: {
    id: 'created',
    nodeId: 'node-1',
    sessionId: 'created-session',
    templateId: 'template-1',
    templateName: template.name,
    activeVersionId: 'version-1',
    title: 'Created draft',
    titleSource: 'AUTO',
    pinnedAt: null,
    status: 'ACTIVE',
    modelId: 'model-1',
    activity: { status: 'IDLE', updatedAt: 1, version: 1 },
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    projectId: null,
    directoryVersion: 1
  },
  template,
  run: null,
  turns: [],
  historyNextCursor: null,
  files: [],
  error: null,
  snapshotSequence: 1,
  models: [
    {
      id: 'model-1',
      name: 'Model',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://model.test',
      modelId: 'model',
      contextWindowTokens: 10000,
      maxOutputTokens: 1000,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true,
      sortOrder: 0
    }
  ]
});
const history = {
  ...created,
  conversation: {
    ...created.conversation,
    id: 'history',
    sessionId: 'history-session',
    title: 'Existing history'
  }
};

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function openDraft(
  page: Page,
  options: {
    failWatch?: boolean;
    createGate?: Promise<void>;
    uploadGate?: Promise<void>;
    messageGate?: Promise<void>;
    failFirstCreate?: boolean;
    beforeSend?: () => Promise<void>;
  } = {}
) {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let createFinished = false;
  let failWatch = options.failWatch === true;
  let failCreate = options.failFirstCreate === true;
  let receivedBytes = 0;
  let uploadSize = 0;
  const uploadChunks: Buffer[] = [];
  const upload = (completed = false) => ({
    upload: {
      uploadId: 'first-upload',
      conversationId: 'created',
      name: 'original.txt',
      mimeType: 'text/plain',
      size: uploadSize,
      receivedBytes,
      status: completed ? 'COMPLETED' : 'UPLOADING',
      ...(completed
        ? {
            file: {
              id: 'original-file',
              conversationId: 'created',
              category: 'UPLOAD',
              relativePath: 'original.txt',
              displayName: 'original.txt',
              mimeType: 'text/plain',
              size: uploadSize,
              source: 'USER',
              createdAt: 1,
              updatedAt: 1
            }
          }
        : {})
    }
  });
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/*/model-options', (route) =>
    json(route, { models: created.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(
      route,
      makeConversationDirectoryPage(
        createFinished ? [created.conversation, history.conversation] : [history.conversation]
      )
    )
  );
  await page.route(/\/api\/nodes\/node-1\/conversations(?:\/.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const body =
      method === 'POST' ? (route.request().postDataJSON() as Record<string, unknown>) : {};
    if (method === 'POST') requests.push({ path, body });
    if (path.endsWith('/watch')) {
      if (path.includes('/created/') && method === 'POST' && failWatch) {
        await json(route, { error: 'NODE_OFFLINE' }, 503);
        return;
      }
      await fulfillMockConversationWatch(
        page,
        route,
        path.includes('/history/') ? 'history' : 'created',
        path.includes('/history/') ? history : created
      );
    } else if (path.endsWith('/conversations') && method === 'POST') {
      await options.createGate;
      if (failCreate) {
        failCreate = false;
        await route.abort('failed');
        return;
      }
      createFinished = true;
      await json(route, created);
    } else if (path.endsWith('/uploads/preflight')) {
      await json(route, { files: [{ name: 'original.txt', status: 'READY' }] });
    } else if (path.endsWith('/uploads')) {
      uploadSize = body['size'] as number;
      await json(route, upload());
    } else if (path.endsWith('/stream-ticket')) {
      await json(route, { ticket: 'first-upload' });
    } else if (path.endsWith('/complete')) {
      await json(route, upload(true));
    } else if (path.endsWith('/messages')) {
      await options.messageGate;
      if (body['goal'])
        return json(route, { conversation: created.conversation, goalAccepted: true });
      await json(route, {
        conversation: created.conversation,
        run: { id: 'first-run', status: 'RUNNING', startedAt: 2, completedAt: null }
      });
    } else if (path.endsWith('/files')) {
      await json(route, { files: [] });
    } else if (path.endsWith('/history')) {
      await json(route, history);
    } else if (path.endsWith('/created')) {
      await json(route, created);
    } else {
      await route.fallback();
    }
  });
  await page.routeWebSocket(/\/api\/relay\/node-1\?conversationId=created$/u, (socket) => {
    const mux = new NodeStreamMux({
      maxStreams: 1,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        if (kind !== 'conversation-file-upload' || grant !== 'first-upload') return undefined;
        return async (stream) => {
          await stream.write(encodeUploadOffset(receivedBytes));
          for await (const bytes of stream) {
            uploadChunks.push(Buffer.from(bytes));
            await options.uploadGate;
            receivedBytes += bytes.byteLength;
            await stream.write(encodeUploadOffset(receivedBytes));
          }
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
  const composer = page.locator('.conversation-create-panel .composer');
  await composer.locator('textarea').fill('Original first message');
  await page.locator('.conversation-create-panel input[type=file]').setInputFiles({
    name: 'original.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Original attachment bytes')
  });
  await expect(page.locator('.conversation-create-panel .conversation-attachments')).toContainText(
    'original.txt'
  );
  await options.beforeSend?.();
  const send = composer.locator('.conversation-send-button');
  await send.click();
  return {
    requests,
    send,
    uploadedBytes: () => Buffer.concat(uploadChunks),
    allowWatch: () => {
      failWatch = false;
    },
    messages: () => requests.filter((request) => request.path.endsWith('/messages')),
    writes: () => requests.filter((request) => !request.path.endsWith('/watch'))
  };
}

test('A background first send promotes only its original tab without stealing selection', async ({
  page
}) => {
  const pending = gate();
  const f = await openDraft(page, { messageGate: pending.promise });
  const selected = page.getByRole('tab', { name: 'Existing history' });
  const tabIds = () =>
    page
      .locator('.workspace-tab')
      .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')));
  try {
    await expect.poll(() => f.messages().length).toBe(1);
    await page.getByRole('button', { name: 'Existing history', exact: true }).click();
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect.poll(tabIds).toEqual(['chat/node-1/history', 'chat']);
    await page.locator('.conversation-main textarea').first().fill('New text');
  } finally {
    pending.release();
  }
  await expect(page.locator('[data-tab-id=chat]')).toHaveCount(0);
  await expect.poll(tabIds).toEqual(['chat/node-1/history', 'chat/node-1/created']);
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.conversation-main textarea').first()).toHaveValue('New text');
});

test('A background first send cannot replace a newly reopened draft after close', async ({
  page
}) => {
  const pending = gate();
  const f = await openDraft(page, { messageGate: pending.promise });
  const draft = page.locator('[data-tab-id=chat]');
  try {
    await expect.poll(() => f.messages().length).toBe(1);
    await page.getByRole('button', { name: 'Existing history', exact: true }).click();
    await draft.hover();
    await draft.locator('.tab-close').click();
    await expect(draft).toHaveCount(0);
    await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
    await expect(draft.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
  } finally {
    pending.release();
  }
  await expect(page.locator('.conversation-create-panel textarea')).toHaveValue('');
  await expect(draft.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-tab-id="chat/node-1/created"]')).toHaveCount(0);
  expect(f.messages()).toHaveLength(1);
});

test('Reopening the current draft during upload preserves the first-send Watch', async ({
  page
}) => {
  const pending = gate();
  const f = await openDraft(page, { uploadGate: pending.promise });
  try {
    await expect.poll(() => f.uploadedBytes().length).toBeGreaterThan(0);
    await expect(
      page.locator('.conversation-create-panel .composer-attachment-remove')
    ).toBeDisabled();
    await page.locator('[data-tab-id=chat] [role=tab]').click();
    await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
  } finally {
    pending.release();
  }
  await expect.poll(() => f.messages().length).toBe(1);
  await expect(page.locator('[data-tab-id=chat]')).toHaveCount(0);
  await expect(page.locator('[data-type=chat]')).toHaveCount(1);
  expect(f.requests.filter(({ path }) => path.endsWith('/watch'))).toHaveLength(1);
});

for (const [name, stale] of [
  ['a removed Workspace', { id: 'gone:removed', nodeId: 'gone', workspaceId: 'removed' }],
  [
    'a deleted chat',
    { id: 'chat/node-1/gone', nodeId: 'node-1', conversationId: 'gone', pinned: true }
  ]
] as const) {
  test(`Closing a draft skips ${name} and selects the surviving chat`, async ({ page }) => {
    await page.addInitScript(
      (tab) =>
        localStorage.setItem(
          'mar.account.v1.1.mar.workbench.tabs.v1',
          JSON.stringify([
            {
              id: 'chat/node-1/history',
              nodeId: 'node-1',
              conversationId: 'history',
              label: 'Existing history',
              lastActiveAt: 1
            },
            { ...tab, label: 'Removed', lastActiveAt: 2 }
          ])
        ),
      stale
    );
    const pending = gate();
    const f = await openDraft(page, { createGate: pending.promise });
    await page.route('**/conversations/gone/watch', (route) =>
      json(route, { error: 'CONVERSATION_NOT_FOUND' }, 404)
    );
    const removed = page.locator(`[data-tab-id="${stale.id}"]`);
    const survivor = page.getByRole('tab', { name: 'Existing history' });
    try {
      await expect.poll(() => f.writes().length).toBe(1);
      await expect(removed).toBeVisible();
      await page.locator('[data-tab-id=chat] .tab-close').click();
      await expect(removed).toHaveCount(0);
      await expect(survivor).toHaveAttribute('aria-selected', 'true');
    } finally {
      pending.release();
    }
    await expect(page.locator('.mar-message')).toContainText('草稿已保留');
    await expect(survivor).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
    expect(f.messages()).toHaveLength(0);
  });
}

test('Hosted Goal picker, pending tag and card use the same message route without clearing drafts', async ({
  page
}) => {
  const f = await openDraft(page);
  const editor = page.locator('.conversation-main textarea').first();
  await expect(editor).toHaveValue('');
  await editor.fill('/');
  const options = page.locator('.command-picker [role=option]');
  await expect(options).toHaveCount(1);
  await options.click();
  await expect(editor).toHaveValue('');
  await expect.poll(() => f.messages()[1]?.body).toMatchObject({ goal: 'begin' });
  const goal = {
    commandId: 'goal',
    active: true,
    label: 'Goal',
    detail: null,
    closable: true,
    closeInput: '/goal --clear'
  };
  const project = (version: number, state?: object) =>
    emitMockConversationEvent(page, {
      kind: 'queue',
      conversationId: 'created',
      queue: { version, items: [], paused: false, goal: state }
    });
  await project(1, goal);
  await expect(page.locator('.composer-command-state')).toHaveText('目标');
  await editor.fill('Check the report');
  await editor.press('Enter');
  await expect
    .poll(() => f.messages()[2]?.body)
    .toMatchObject({ goal: 'start', prompt: 'Check the report' });
  await expect(editor).toHaveValue('');
  await editor.fill('Unsent draft');
  await project(2, {
    ...goal,
    goal: {
      id: 'ab134129-11ee-451b-8723-0ac756272114',
      status: 'active',
      objective: 'Check the report',
      revision: 1,
      turns: 1
    }
  });
  const card = page.locator('.goal-card');
  await expect(card).toContainText('Check the report');
  await card.getByText('编辑').click();
  await card.locator('textarea').fill('Review again');
  await card.getByText('更新').click();
  await expect
    .poll(() => f.messages()[3]?.body)
    .toMatchObject({ goal: 'start', prompt: 'Review again' });
  await card.getByText('移除').click();
  await expect.poll(() => f.messages()[4]?.body).toMatchObject({ goal: 'clear' });
  await project(3);
  await expect(card).toHaveCount(0);
  await expect(editor).toHaveValue('Unsent draft');
  await editor.fill('/plan plain text');
  await editor.press('Enter');
  await expect.poll(() => f.messages()[5]?.body).toMatchObject({ prompt: '/plan plain text' });
  expect(f.messages()[5]!.body).not.toHaveProperty('goal');
  await expect(editor).toHaveValue('');
  await editor.fill('/goal Check again');
  await editor.press('Enter');
  await expect
    .poll(() => f.messages()[6]?.body)
    .toMatchObject({ goal: 'start', prompt: 'Check again' });
  await expect(editor).toHaveValue('');
  await editor.fill('/goal --clear');
  await editor.press('Enter');
  await expect.poll(() => f.messages()[7]?.body).toMatchObject({ goal: 'clear' });
});

test('Hosted first send submits a Goal with its attachments', async ({ page }) => {
  const f = await openDraft(page, {
    beforeSend: async () => {
      const editor = page.locator('.conversation-create-panel textarea').first();
      await editor.fill('/go');
      await editor.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
      await expect(editor).toHaveValue('/go');
      await editor.press('Enter');
      await expect(page.locator('.composer-command-state')).toHaveText('目标');
      await expect(editor).toHaveValue('');
      await expect(
        page.locator('.conversation-create-panel .conversation-send-button')
      ).toBeDisabled();
      await editor.fill('Check the report');
    }
  });
  await expect
    .poll(() => f.messages()[0]?.body)
    .toMatchObject({ goal: 'start', prompt: 'Check the report', attachmentIds: ['original-file'] });
});

test('Hosted Composer send uses the conversation activity fill', async ({ page }) => {
  await openDraft(page, {
    beforeSend: async () => {
      const send = page.locator('.conversation-create-panel .conversation-send-button');
      await expect(send).toBeEnabled();
      const activityColor = await send.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-conversation-activity-fill)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(send).toHaveCSS('background-color', activityColor);
      await expect(send).toHaveCSS('color', 'rgb(255, 255, 255)');
    }
  });
});

test('Hosted first send locks the simplified template selector while creating and preserves the draft after an unknown result', async ({
  page
}) => {
  const pending = gate();
  const selector = page.locator('.conversation-template-trigger');
  const alternate = { ...template, id: 'template-2', name: 'Alternate template' };
  const f = await openDraft(page, {
    createGate: pending.promise,
    failFirstCreate: true,
    beforeSend: async () => {
      await page.route('**/api/conversation-templates', (route) =>
        json(route, { templates: [template, alternate] })
      );
      await expect(selector).toBeEnabled();
      await selector.click();
      await page.getByRole('menuitem', { name: alternate.name, exact: true }).click();
      await expect(selector).toContainText(alternate.name);
      await selector.click();
      await page.getByRole('menuitem', { name: template.name, exact: true }).click();
      await expect(selector).toContainText(template.name);
      const model = page.locator('.conversation-model-slot [role="combobox"]');
      await expect(model).toHaveText('Model High');
      await model.click();
      await page.getByRole('option', { name: 'Low', exact: true }).click();
      await expect(model).toHaveText('Model Low');
    }
  });
  await expect.poll(() => f.writes().length).toBe(1);
  await expect(selector).toBeDisabled();
  await expect(f.send).toBeDisabled();
  pending.release();
  await expect(page.locator('.mar-message')).toBeVisible();
  await expect(selector).toBeEnabled();
  await expect(f.send).toBeEnabled();
  await expect(page.locator('.conversation-create-panel textarea')).toHaveValue(
    'Original first message'
  );
  await expect(page.locator('.conversation-create-panel .conversation-attachments')).toContainText(
    'original.txt'
  );
  expect(f.writes()).toHaveLength(1);
  await f.send.click();
  await expect.poll(() => f.messages().length).toBe(1);
  const creations = f.writes().filter((request) => request.path.endsWith('/conversations'));
  expect(creations).toHaveLength(2);
  expect(creations[1]!.body).toEqual(creations[0]!.body);
  expect(f.messages()[0]!.body).toMatchObject({
    prompt: 'Original first message',
    reasoningEffort: 'low',
    attachmentIds: ['original-file']
  });
  await expect(page.locator('.conversation-create-panel')).toHaveCount(0);
  await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
  await expect(
    page.locator('.conversation-create-panel .conversation-model-slot [role="combobox"]')
  ).toHaveText('Model Low');
});

test('Hosted first send retains attachment bytes after initial Watch failure and explicit recovery retry', async ({
  page
}) => {
  const f = await openDraft(page, { failWatch: true });
  await expect(page.locator('.mar-message')).toBeVisible();
  await expect(f.send).toBeDisabled();
  await expect(
    page.locator('.conversation-create-panel .conversation-model-slot .mar-ui-select__trigger')
  ).toBeDisabled();
  expect(f.writes()).toHaveLength(1);
  expect(f.messages()).toHaveLength(0);
  f.allowWatch();
  // Resume the same subscription through the existing page lifecycle, not a second Watch.
  await page.evaluate(() =>
    (
      window as unknown as { __consoleMockWorkbenchWebSocket: { closeActive(): void } }
    ).__consoleMockWorkbenchWebSocket.closeActive()
  );
  await expect(f.send).toBeEnabled();
  expect(f.messages()).toHaveLength(0);
  const model = page.locator(
    '.conversation-create-panel .conversation-model-slot [role="combobox"]'
  );
  await expect(model).toHaveText('Model High');
  await model.click();
  await page.getByRole('option', { name: 'Low', exact: true }).click();
  await expect(model).toHaveText('Model Low');
  await f.send.click();
  await expect.poll(() => f.messages().length).toBe(1);
  const writes = f.writes();
  expect(writes.map((request) => request.path.split('/').at(-1))).toEqual([
    'conversations',
    'preflight',
    'uploads',
    'stream-ticket',
    'complete',
    'messages'
  ]);
  expect(f.uploadedBytes().toString()).toBe('Original attachment bytes');
  expect(f.messages()[0]!.body).toMatchObject({
    prompt: 'Original first message',
    reasoningEffort: 'low',
    attachmentIds: ['original-file']
  });
  await expect(page.locator('.conversation-create-panel')).toHaveCount(0);
  await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
  await expect(model).toHaveText('Model High');
});

for (const stage of ['create', 'upload'] as const) {
  test(`Hosted first send keeps history selection and original draft across the ${stage} gate`, async ({
    page
  }) => {
    const pending = gate();
    const f = await openDraft(page, {
      ...(stage === 'create' ? { createGate: pending.promise } : { uploadGate: pending.promise }),
      beforeSend: async () => {
        const model = page.locator('.conversation-model-slot [role="combobox"]');
        await expect(model).toHaveText('Model High');
        await model.click();
        await page.getByRole('option', { name: 'Low', exact: true }).click();
      }
    });
    await expect
      .poll(() =>
        stage === 'upload'
          ? f.uploadedBytes().length > 0
          : f.writes().some((request) => request.path.endsWith('/conversations'))
      )
      .toBe(true);
    const history = page.getByRole('region', { name: '对话历史列表' });
    const existingHistory = history.getByRole('button', {
      name: 'Existing history',
      exact: true
    });
    await existingHistory.click();
    await expect(existingHistory).toHaveAttribute('aria-current', 'page');
    pending.release();
    await expect(page.locator('.mar-message')).toContainText('草稿已保留');
    await expect(existingHistory).toHaveAttribute('aria-current', 'page');
    expect(f.messages()).toHaveLength(0);
    expect(f.requests.some((request) => request.path.endsWith('/cancel'))).toBe(false);
    await history.getByRole('button', { name: '新建对话', exact: true }).click();
    await expect(page.locator('.conversation-create-panel textarea')).toHaveValue(
      'Original first message'
    );
    await page.locator('.conversation-create-panel .conversation-send-button').click();
    await expect.poll(() => f.messages().length).toBe(1);
    expect(f.writes().filter((request) => request.path.endsWith('/conversations'))).toHaveLength(1);
    expect(f.writes().filter((request) => request.path.endsWith('/uploads'))).toHaveLength(1);
    expect(f.messages()[0]!.body['attachmentIds']).toEqual(['original-file']);
    expect(f.messages()[0]!.body['reasoningEffort']).toBe('low');
  });

  test(`Hosted first send does not cancel submitted writes or change routes after closing Chat at the ${stage} gate`, async ({
    page
  }) => {
    const pending = gate();
    const f = await openDraft(
      page,
      stage === 'create' ? { createGate: pending.promise } : { uploadGate: pending.promise }
    );
    await expect
      .poll(() =>
        stage === 'upload'
          ? f.uploadedBytes().length > 0
          : f.writes().some((request) => request.path.endsWith('/conversations'))
      )
      .toBe(true);
    await page.locator('[data-tab-id=chat] .tab-close').click();
    await expect(page.locator('.conversation-workspace')).toBeHidden();
    const route = page.url();
    pending.release();
    await expect(page.locator('.mar-message')).toContainText('草稿已保留');
    expect(page.url()).toBe(route);
    expect(f.messages()).toHaveLength(0);
    expect(f.requests.some((request) => request.path.endsWith('/cancel'))).toBe(false);
    if (stage === 'upload')
      expect(f.writes().some((request) => request.path.endsWith('/complete'))).toBe(true);
  });
}
