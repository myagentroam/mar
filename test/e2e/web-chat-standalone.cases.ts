import { conversation, snapshot } from './support/web-chat-fixture.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { NodeStreamMux } from '../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../packages/protocol/src/node-stream-wire.js';
import { encodeUploadOffset } from '../../packages/protocol/src/file-upload-stream.js';
import { expect, test } from '@playwright/test';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import {
  emitMockConversationEvent,
  fulfillMockConversationWatch,
  json,
  mockConsoleApi,
  write
} from './support/web-console-api.js';
import { replaceActiveConversationMessage } from './support/conversation-composer.js';
const secondConversation = {
  ...conversation,
  id: 'conversation-2',
  nodeId: 'node-2',
  sessionId: 'session-hosted-2',
  templateId: 'template-2',
  templateName: '战略调研',
  activeVersionId: 'version-2',
  title: 'New conversation',
  titleSource: 'DEFAULT',
  createdAt: Date.UTC(2026, 8, 1, 0),
  updatedAt: Date.UTC(2026, 8, 1, 0),
  lastActivityAt: Date.UTC(2026, 8, 1, 0)
} as const;
test('Standalone chat reuses scrolling, Composer, and mobile history through one Hosted Watch', async ({
  page,
  browserName
}) => {
  test.setTimeout(60_000);
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  const watchRequests: Array<Record<string, unknown>> = [];
  const fileRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body: string;
  }> = [];
  const temporaryUploads = new Set<string>();
  const activeUploads = new Map<
    string,
    {
      readonly uploadId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly size: number;
      receivedBytes: number;
    }
  >();
  const uploadedFiles: Array<{
    readonly id: string;
    readonly conversationId: string;
    readonly category: 'FILE';
    readonly relativePath: string;
    readonly displayName: string;
    readonly mimeType: string;
    readonly size: number;
    readonly source: 'USER';
    readonly createdAt: number;
    readonly updatedAt: number;
  }> = [];
  let directoryConversations: Array<typeof conversation | typeof secondConversation> = [
    conversation,
    secondConversation
  ];
  const deletedConversationRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body: string;
  }> = [];
  let uploadSequence = 0;
  let templateDirectoryRequests = 0;
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.27'
  );
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: 'Linux Node',
          registeredAddress: 'https://node.example',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.27',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgent: { available: true, version: '0.9.27' },
            conversationHosting: {
              state: 'AVAILABLE',
              apiVersion: 1,
              sandboxBackend: 'BUBBLEWRAP',
              sandboxPolicyVersion: 1,
              acceptsNewConversations: true,
              supportsExistingConversations: true,
              capacity: 'AVAILABLE'
            }
          }
        },
        {
          id: 'node-2',
          displayName: 'Office Node',
          registeredAddress: 'https://office-node.example',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.27',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgent: { available: true, version: '0.9.27' },
            conversationHosting: {
              state: 'AVAILABLE',
              apiVersion: 1,
              sandboxBackend: 'BUBBLEWRAP',
              sandboxPolicyVersion: 1,
              acceptsNewConversations: true,
              supportsExistingConversations: true,
              capacity: 'AVAILABLE'
            }
          }
        }
      ]
    })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(
      route,
      makeConversationDirectoryPage(
        new URL(route.request().url()).searchParams.get('scope') === 'latest'
          ? directoryConversations.slice(0, 1)
          : directoryConversations
      )
    )
  );
  await page.route('**/api/conversation-templates', (route) => {
    templateDirectoryRequests += 1;
    return json(route, {
      templates: [
        snapshot.template,
        {
          ...snapshot.template,
          id: 'template-2',
          nodeId: 'node-2',
          name: '战略调研',
          description: '使用 Office Skills 生成战略调研文档。',
          currentVersionId: 'version-2'
        }
      ]
    });
  });
  await page.route(
    /\/api\/nodes\/node-[12]\/conversation-templates\/template-[12]\/model-options$/,
    (route) => json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, async (route) => {
    watchRequests.push(JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>);
    await fulfillMockConversationWatch(page, route, conversation.id, snapshot);
  });
  let olderHistoryReads = 0;
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/history\?limit=3&cursor=hosted-history-older$/,
    async (route) => {
      olderHistoryReads += 1;
      if (olderHistoryReads === 1)
        return json(
          route,
          { code: 'HISTORY_UNAVAILABLE', message: 'Fixture history failure' },
          503
        );
      await olderGate;
      return json(route, {
        turns: [
          {
            id: 'turn-older',
            sessionId: 'session-hosted-1',
            runId: null,
            userItemId: null,
            status: 'SUCCEEDED',
            model: 'model-1',
            effort: 'high',
            access: 'full-access',
            items: [
              {
                id: 'assistant-older',
                sessionId: 'session-hosted-1',
                turnId: 'turn-older',
                runId: null,
                parentItemId: null,
                sourceSequence: 1,
                revision: 1,
                status: 'COMPLETED',
                startedAt: Date.UTC(2026, 8, 1, 1),
                completedAt: Date.UTC(2026, 8, 1, 1, 1),
                kind: 'assistant_message',
                payload: {
                  text: '这是按需加载的更早托管消息。',
                  format: 'markdown',
                  model: 'model-1'
                }
              }
            ],
            startedAt: Date.UTC(2026, 8, 1, 1),
            completedAt: Date.UTC(2026, 8, 1, 1, 1)
          }
        ],
        nextCursor: null
      });
    }
  );
  const hostedReadTickets = new Map<string, { offset: number; length: number }>();
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/(?:file-1\/metadata|metadata\?path=.*)$/u,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const logicalPath = new URL(route.request().url()).searchParams.get('path');
      if (logicalPath) expect(logicalPath).toBe('/workspace/files/result.txt');
      await json(
        route,
        logicalPath
          ? {
              ...snapshot.files[0],
              deleteRevision: undefined,
              logicalPath,
              sitePath: 'result.txt'
            }
          : snapshot.files[0]
      );
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/(?:file-1\/)?stream-ticket$/u,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const { range } = route.request().postDataJSON() as {
        range?: { offset: number; length: number };
      };
      const ticket = `read-${hostedReadTickets.size}`;
      hostedReadTickets.set(ticket, range ?? { offset: 0, length: 6 });
      await json(route, { ticket });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/preflight$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const input = JSON.parse(route.request().postData() ?? '{}') as {
        files: Array<{ name: string }>;
      };
      await json(route, {
        files: input.files.map((file) => ({ name: file.name, status: 'READY' }))
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const input = JSON.parse(route.request().postData() ?? '{}') as {
        name: string;
        mimeType: string;
        size: number;
      };
      const uploadId = `drop-upload-${++uploadSequence}`;
      if ('purpose' in input && input.purpose === 'MESSAGE_ATTACHMENT')
        temporaryUploads.add(uploadId);
      const upload = {
        uploadId,
        name: input.name === 'pasted-image.png' ? 'pasted-image-1.png' : input.name,
        mimeType: input.mimeType,
        size: input.size,
        receivedBytes: 0
      };
      activeUploads.set(uploadId, upload);
      await json(route, {
        upload: {
          ...upload,
          conversationId: conversation.id,
          status: 'UPLOADING'
        }
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/[^/]+\/stream-ticket$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const uploadId = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/').at(-2)!
      );
      await json(route, { ticket: uploadId });
    }
  );
  await page.routeWebSocket(/\/api\/relay\/node-1(?:\?|$)/u, (socket) => {
    const mux = new NodeStreamMux({
      maxStreams: 8,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        if (kind === 'conversation-file-download') {
          const range = hostedReadTickets.get(grant);
          if (range === undefined) return undefined;
          return async (stream) => {
            await stream.write(
              Buffer.from('result').subarray(range.offset, range.offset + range.length)
            );
            await stream.endWrite();
            for await (const chunk of stream)
              throw new Error(`Unexpected reverse DATA (${chunk.byteLength} bytes)`);
          };
        }
        expect(kind).toBe('conversation-file-upload');
        const upload = activeUploads.get(grant);
        if (upload === undefined) return undefined;
        return async (stream) => {
          await stream.write(encodeUploadOffset(upload.receivedBytes));
          for await (const bytes of stream) {
            upload.receivedBytes += bytes.byteLength;
            await stream.write(encodeUploadOffset(upload.receivedBytes));
          }
          expect(upload.receivedBytes).toBe(upload.size);
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/[^/]+\/complete$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const uploadId = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/').at(-2)!
      );
      const upload = activeUploads.get(uploadId)!;
      const createdAt = Date.UTC(2026, 8, 1, 2, 10, uploadedFiles.length);
      const file = {
        id: `file-${uploadId}`,
        conversationId: conversation.id,
        category: 'FILE' as const,
        relativePath: upload.name,
        displayName: upload.name,
        mimeType: upload.mimeType,
        size: upload.size,
        source: 'USER' as const,
        createdAt,
        updatedAt: createdAt
      };
      if (!temporaryUploads.has(uploadId)) uploadedFiles.push(file);
      await json(route, {
        upload: {
          ...upload,
          conversationId: conversation.id,
          status: 'COMPLETED',
          file: temporaryUploads.has(uploadId) ? { ...file, category: 'ATTACHMENT' } : file
        }
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/file-1$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      await json(route, { deletedFileId: 'file-1', files: uploadedFiles });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/messages$/,
    async (route) => {
      const run = {
        id: 'run-2',
        status: 'RUNNING',
        startedAt: Date.UTC(2026, 8, 1, 3),
        completedAt: null
      };
      await write(route, writes, {
        conversation: {
          ...conversation,
          updatedAt: Date.UTC(2026, 8, 1, 3),
          lastActivityAt: Date.UTC(2026, 8, 1, 3)
        },
        run
      });
      await emitMockConversationEvent(page, {
        kind: 'run',
        conversationId: conversation.id,
        run
      });
    }
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/interrupt$/, (route) =>
    write(route, writes, { interrupted: true })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1$/, async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.fallback();
      return;
    }
    deletedConversationRequests.push({
      method: route.request().method(),
      url: route.request().url(),
      body: route.request().postData() ?? ''
    });
    directoryConversations = directoryConversations.filter(
      (candidate) => candidate.id !== conversation.id
    );
    await json(route, { deletedConversationId: conversation.id });
  });

  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();

  await expect(page.getByRole('radio', { name: '对话' })).toBeChecked();
  await expect(
    page.locator('.conversation-history .history-list').getByText('新建对话', { exact: true })
  ).toBeVisible();
  const workbenchHeader = page.locator('.workbench-header');
  const breadcrumb = workbenchHeader.locator('[data-type=chat].active');
  await expect(breadcrumb).toContainText('对话');
  await expect(breadcrumb).toContainText('审查发布变更');
  await expect(workbenchHeader.locator('.conversation-heading')).toHaveCount(0);
  await expect(workbenchHeader.locator('.conversation-heading-subtitle')).toHaveCount(0);
  const historyHeader = page.locator('.work-directory-switch');
  const filesHeader = page.locator('#conversation-aside .workbench-aside-header');
  const historySearch = page.locator('.history-search-row');
  const historyCreateButton = page
    .locator('.conversation-ungrouped-group > header')
    .getByRole('button', { name: '新建对话', exact: true });
  const [
    headerBox,
    breadcrumbBox,
    historyHeaderBox,
    historyTitleBox,
    historySearchBox,
    projectHeaderBox,
    workbenchBox,
    headerToggleBox
  ] = await Promise.all([
    workbenchHeader.boundingBox(),
    breadcrumb.boundingBox(),
    historyHeader.boundingBox(),
    historyHeader.getByRole('radio', { name: '对话', exact: true }).boundingBox(),
    historySearch.boundingBox(),
    page.locator('.conversation-project-directory-heading').boundingBox(),
    page.locator('.workbench').boundingBox(),
    workbenchHeader.locator('.workbench-tree-toggle').boundingBox()
  ]);
  expect(breadcrumbBox?.x ?? 0).toBeGreaterThan(
    (headerToggleBox?.x ?? 0) + (headerToggleBox?.width ?? 0)
  );
  expect(breadcrumbBox!.height).toBeLessThanOrEqual(headerBox!.height);
  expect(historyHeaderBox!.height).toBeGreaterThanOrEqual(24);
  expect(headerBox?.height).toBeCloseTo(
    await workbenchHeader.evaluate(() =>
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--mar-workbench-header-height')
      )
    ),
    0
  );
  expect(historyHeaderBox!.y).toBeCloseTo(workbenchBox!.y + 10, 0);
  const historyBox = (await page.locator('.conversation-history').boundingBox())!;
  expect(historyBox.y + historyBox.height).toBeCloseTo(
    (workbenchBox?.y ?? 0) + (workbenchBox?.height ?? 0),
    0
  );
  const historyTitleTopSpace = (historyTitleBox?.y ?? 0) - (historyHeaderBox?.y ?? 0);
  const historyTitleBottomSpace =
    (historyHeaderBox?.y ?? 0) +
    (historyHeaderBox?.height ?? 0) -
    ((historyTitleBox?.y ?? 0) + (historyTitleBox?.height ?? 0));
  expect(Math.abs(historyTitleTopSpace - historyTitleBottomSpace)).toBeLessThanOrEqual(1);
  expect(historySearchBox!.y - (historyHeaderBox!.y + historyHeaderBox!.height)).toBeCloseTo(8, 1);
  const controlsBox = (await page.locator('.history-controls').boundingBox())!;
  expect(
    controlsBox.y + controlsBox.height - historySearchBox!.y - historySearchBox!.height
  ).toBeCloseTo(0, 0);
  expect(projectHeaderBox!.y - (controlsBox.y + controlsBox.height)).toBeCloseTo(8, 0);
  expect(historyTitleBox!.width).toBeCloseTo(historyHeaderBox!.width / 2, -1);
  await expect(historyHeader.getByRole('radio')).toHaveCount(2);
  const chatsToggle = page.locator('.conversation-ungrouped-toggle');
  const centerY = async (button: typeof historyCreateButton) =>
    button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.top + box.height / 2;
    });
  expect(await centerY(historyCreateButton)).toBeCloseTo(await centerY(chatsToggle), 0);
  await expect(page.locator('.history-controls')).toHaveCSS('padding-top', '8px');
  await expect(historyHeader).toHaveCSS('border-bottom-width', '0px');
  await expect(filesHeader.getByRole('tab', { name: '相关文件' })).toBeVisible();
  await expect(filesHeader.getByRole('button', { name: '刷新文件' })).toHaveCount(0);
  await expect(
    page
      .locator('.conversation-files')
      .getByRole('button', { name: '刷新文件' })
      .locator('[data-mar-icon="refresh"]')
  ).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.workbench')).toHaveCSS('transition-duration', '0s');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(workbenchHeader.locator('.mar-ui-tag')).toHaveCount(0);
  const collapseSidebarButton = page.getByRole('button', { name: '收起侧栏' });
  await expect(collapseSidebarButton).toBeVisible();
  const conversationLayout = () =>
    page.evaluate(() => {
      const box = (selector: string) =>
        document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
      const brand = box('.workbench-brand');
      const rail = box('.activity-rail');
      const workbench = box('.workbench');
      const history = box('.mar-workbench-sidebar');
      const main = box('.conversation-main');
      const files = box('.conversation-files');
      const toggle = box('.workbench-tree-toggle');
      const currentBreadcrumb = box('[data-type=chat].active');
      return {
        brandWidth: brand.width,
        railWidth: rail.width,
        workbenchLeft: workbench.left,
        historyLeft: history.left,
        historyRight: history.right,
        historyWidth: history.width,
        mainLeft: main.left,
        filesRight: files.right,
        toggleLeft: toggle.left,
        toggleRight: toggle.right,
        breadcrumbLeft: currentBreadcrumb.left
      };
    });
  const expandedHostedLayout = await conversationLayout();
  expect(expandedHostedLayout.brandWidth).toBeCloseTo(expandedHostedLayout.railWidth, 0);
  expect(expandedHostedLayout.historyLeft).toBeCloseTo(expandedHostedLayout.railWidth, 0);
  expect(expandedHostedLayout.historyRight).toBeCloseTo(expandedHostedLayout.workbenchLeft, 0);
  expect(expandedHostedLayout.mainLeft).toBeCloseTo(expandedHostedLayout.workbenchLeft, 0);
  expect(expandedHostedLayout.toggleLeft).toBeGreaterThanOrEqual(
    expandedHostedLayout.workbenchLeft
  );
  expect(expandedHostedLayout.breadcrumbLeft).toBeGreaterThan(expandedHostedLayout.toggleRight);
  await collapseSidebarButton.click();
  const expandSidebarButton = page.getByRole('button', { name: '展开侧栏' });
  await expect(expandSidebarButton).toBeVisible();
  // A collapsed partition may retain its one-pixel divider, but no readable history surface.
  await expect.poll(async () => (await conversationLayout()).historyWidth).toBeLessThanOrEqual(1);
  const collapsedHostedLayout = await conversationLayout();
  expect(collapsedHostedLayout.workbenchLeft).toBeCloseTo(collapsedHostedLayout.railWidth, 0);
  expect(collapsedHostedLayout.historyWidth).toBeLessThanOrEqual(1);
  await expect(page.locator('.conversation-history .history-open').first()).not.toBeInViewport();
  expect(collapsedHostedLayout.mainLeft).toBeCloseTo(collapsedHostedLayout.workbenchLeft, 0);
  expect(collapsedHostedLayout.mainLeft).toBeLessThan(expandedHostedLayout.mainLeft);
  expect(collapsedHostedLayout.filesRight).toBeCloseTo(expandedHostedLayout.filesRight, 0);
  expect(collapsedHostedLayout.toggleLeft - collapsedHostedLayout.workbenchLeft).toBeCloseTo(
    expandedHostedLayout.toggleLeft - expandedHostedLayout.workbenchLeft,
    0
  );
  expect(collapsedHostedLayout.breadcrumbLeft).toBeGreaterThan(collapsedHostedLayout.toggleRight);
  await expandSidebarButton.click();
  await expect(collapseSidebarButton).toBeVisible();
  await expect
    .poll(async () => {
      const layout = await conversationLayout();
      return {
        brandWidth: layout.brandWidth,
        historyWidth: layout.historyWidth,
        workbenchLeft: layout.workbenchLeft
      };
    })
    .toEqual({
      brandWidth: expandedHostedLayout.brandWidth,
      historyWidth: expandedHostedLayout.historyWidth,
      workbenchLeft: expandedHostedLayout.workbenchLeft
    });
  await expect(
    page.locator('#conversation-pane-conversation .conversation-title-button')
  ).toBeVisible();
  const history = page.getByRole('region', { name: '对话历史列表' });
  const historyRows = [
    history.getByRole('button', { name: conversation.title, exact: true }),
    history.locator('article').getByRole('button', { name: '新建对话', exact: true })
  ] as const;
  const moreActionButtons = history.getByRole('button', { name: /的更多操作$/u });
  const captureHostedThemes = async (layout: 'desktop' | 'mobile') => {
    const originalTheme = await page.locator('html').getAttribute('data-theme');
    for (const theme of ['daylight', 'dark']) {
      await page.locator('html').evaluate((element, value) => {
        element.dataset.theme = value;
      }, theme);
      await page.screenshot({
        path: test.info().outputPath(`hosted-shell-${layout}-${theme}.png`),
        animations: 'disabled'
      });
    }
    await page.locator('html').evaluate((element, value) => {
      if (value === null) delete element.dataset.theme;
      else element.dataset.theme = value;
    }, originalTheme);
  };
  await captureHostedThemes('desktop');
  await expect(moreActionButtons).toHaveCount(0);
  await historyRows[0].hover();
  await expect(moreActionButtons).toHaveCount(1);
  await expect(historyRows[0].getByRole('img', { name: '已置顶', exact: true })).toBeVisible();
  const historyRefresh = page.locator('.history-controls .directory-refresh-button');
  await expect(historyRefresh.locator('svg[data-mar-icon="refresh"]')).toHaveCount(1);
  let releaseHistoryRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseHistoryRefresh = resolve;
  });
  const directoryUrl = /\/api\/conversations(?:\?.*)?$/;
  const delayRefresh = async (route: import('@playwright/test').Route) => {
    await refreshGate;
    await route.fallback();
  };
  await page.route(directoryUrl, delayRefresh);
  await historyRefresh.click();
  await expect(historyRefresh).toHaveAttribute('aria-busy', 'true');
  await expect(historyRefresh).toBeDisabled();
  await expect(historyRefresh.locator('svg[data-mar-icon="loading-action"]')).toHaveCount(1);
  await expect(historyRefresh.locator('svg')).toHaveCount(1);
  releaseHistoryRefresh();
  await expect(historyRefresh).toBeEnabled();
  await expect(historyRefresh.locator('svg[data-mar-icon="refresh"]')).toHaveCount(1);
  await page.unroute(directoryUrl, delayRefresh);
  const diagnostics = page.locator('.web-performance-indicator');
  await diagnostics.hover();
  const utilityHoverColor = await diagnostics.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-text-primary)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(diagnostics).toHaveCSS('color', utilityHoverColor);
  await historyRefresh.hover();
  await expect(historyRefresh).toHaveCSS('color', utilityHoverColor);
  await page.mouse.move(600, 5);
  await historyRefresh.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(historyRefresh).toBeFocused();
  await expect(historyRefresh).toHaveCSS('color', utilityHoverColor);
  const selectedHistoryRow = historyRows[0];
  await expect(selectedHistoryRow).toHaveAttribute('aria-current', 'page');
  const selectionFill = await history.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.background = 'var(--mar-fill-selection)';
    element.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  const rowUsesSelectionFill = (row: typeof selectedHistoryRow) =>
    row.evaluate((button, color) => {
      const region = button.closest('[role="region"]');
      let current: Element | null = button;
      while (current !== null && current !== region) {
        if (getComputedStyle(current).backgroundColor === color) return true;
        current = current.parentElement;
      }
      return false;
    }, selectionFill);
  expect(await rowUsesSelectionFill(historyRows[0])).toBe(true);
  expect(await rowUsesSelectionFill(historyRows[1])).toBe(false);
  await selectedHistoryRow.hover();
  const selectedHistoryMore = history.getByRole('button', {
    name: `“${conversation.title}”的更多操作`,
    exact: true
  });
  await selectedHistoryMore.focus();
  await expect(selectedHistoryMore).toBeFocused();
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('outline-style', 'solid');
  await expect(selectedHistoryMore).toHaveCSS('outline-width', '2px');
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await selectedHistoryMore.hover();
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(selectedHistoryMore.locator('svg')).toHaveCSS('transform', 'none');
  await selectedHistoryMore.click();
  await expect(selectedHistoryMore).toHaveAttribute('aria-expanded', 'true');
  const historyMenu = page.getByRole('menu').last();
  const deleteHistory = historyMenu.getByRole('menuitem', { name: '删除', exact: true });
  await expect(historyMenu.locator('.mar-ui-dropdown-item--divided')).toHaveText([
    '对话自动化',
    '移动到项目',
    '删除'
  ]);
  await expect(deleteHistory).toHaveClass(/\bmar-ui-dropdown-item--divided\b/u);
  expect(
    await deleteHistory.evaluate((element) => {
      const line = getComputedStyle(element, '::before');
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-ui-border-subtle)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return { height: line.height, usesSubtleBorder: line.backgroundColor === color };
    })
  ).toEqual({ height: '1px', usesSubtleBorder: true });
  await historyMenu.getByRole('menuitem').first().focus();
  await page.mouse.move(600, 5);
  const dangerColor = await deleteHistory.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-ui-color-danger-text)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(deleteHistory).toHaveCSS('color', dangerColor);
  await expect(selectedHistoryMore).not.toBeFocused();
  expect(await selectedHistoryMore.evaluate((element) => element.matches(':hover'))).toBe(false);
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.keyboard.press('Escape');
  await expect(historyMenu).toHaveCount(0);
  await selectedHistoryRow.dispatchEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2
  });
  await expect(selectedHistoryMore).toHaveAttribute('aria-expanded', 'true');
  await expect(historyMenu).toBeVisible();
  await historyMenu.getByRole('menuitem').first().focus();
  await page.keyboard.press('Escape');
  await expect(historyMenu).toHaveCount(0);
  await historyRefresh.focus();
  await historyRows[1].hover();
  await expect(moreActionButtons).toHaveCount(1);
  await expect(page.getByRole('combobox', { name: '承载 Node' })).toHaveCount(0);
  await expect(page.getByText('已完成隔离环境中的审查。', { exact: true })).toBeVisible();
  await expect(page.getByText('Review the resume path.', { exact: true })).toHaveCount(1);
  await expect(page.locator('.conversation-main')).not.toContainText('<mar_steer>');
  await expect(page.locator('.conversation-main')).not.toContainText(
    'Additional information received while you were working.'
  );
  await expect(page.getByText('MAR Agent · Full Access', { exact: true })).toHaveCount(0);
  const firstFileOpen = page.locator('.file-open').first();
  const [fileNameBox, fileSizeBox] = await Promise.all([
    firstFileOpen.locator('.file-name').boundingBox(),
    firstFileOpen.locator('small').boundingBox()
  ]);
  expect(
    Math.abs(
      (fileNameBox?.y ?? 0) +
        (fileNameBox?.height ?? 0) / 2 -
        ((fileSizeBox?.y ?? 0) + (fileSizeBox?.height ?? 0) / 2)
    )
  ).toBeLessThanOrEqual(1);
  await expect(page.getByRole('combobox', { name: '模型与思考强度' })).toBeVisible();
  await expect(page.locator('.conversation-history time').first()).toHaveAttribute(
    'datetime',
    '2026-09-01T02:00:00.000Z'
  );
  const conversationScroll = page.locator('.conversation-main .conversation-scroll');
  await expect
    .poll(() =>
      conversationScroll.evaluate((element) => element.scrollHeight > element.clientHeight + 28)
    )
    .toBe(true);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  const loadEarlier = page.getByRole('button', { name: '加载更早记录' });
  await expect(loadEarlier).toHaveCount(0);
  await conversationScroll.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  const retryOlder = conversationScroll.locator('[data-history-action="retry"]');
  await expect(retryOlder).toBeVisible();
  await expect(retryOlder).toHaveText('加载失败，点击重试');
  await conversationScroll.evaluate((element) => element.dispatchEvent(new Event('scroll')));
  await expect(retryOlder).toBeEnabled();
  expect(olderHistoryReads).toBe(1);
  const reading = conversationScroll.getByRole('link', { name: '查看结果文件' }).first();
  const readingTop = () => reading.evaluate((element) => element.getBoundingClientRect().top);
  let beforePrepend: number;
  try {
    await retryOlder.click();
    await expect.poll(() => olderHistoryReads).toBe(2);
    await conversationScroll.evaluate((element) => {
      element.scrollTop = 90;
    });
    beforePrepend = await readingTop();
  } finally {
    releaseOlder();
  }
  await expect(page.getByText('这是按需加载的更早托管消息。', { exact: true })).toBeVisible();
  await expect.poll(async () => Math.abs((await readingTop()) - beforePrepend)).toBeLessThan(1);
  expect(olderHistoryReads).toBe(2);
  await expect(loadEarlier).toHaveCount(0);
  await expect
    .poll(() => conversationScroll.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 3,
      createdAt: Date.UTC(2026, 8, 1, 1, 33),
      payload: {
        item: {
          itemId: 'assistant-following',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '实时新增内容保持底部跟随。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(page.getByText('实时新增内容保持底部跟随。', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await conversationScroll.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  const latestButton = page.locator('.conversation-latest');
  await expect(latestButton).toBeVisible();
  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 4,
      createdAt: Date.UTC(2026, 8, 1, 1, 34),
      payload: {
        item: {
          itemId: 'assistant-paused',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '用户上滚后不应被新内容强制拉回。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(page.getByText('用户上滚后不应被新内容强制拉回。', { exact: true })).toBeVisible();
  await expect
    .poll(() => conversationScroll.evaluate((element) => element.scrollTop))
    .toBeLessThan(28);
  await expect(latestButton).toBeVisible();
  await latestButton.click();
  await expect(latestButton).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  const filesPane = page.locator('.conversation-files');
  const projectedFile = filesPane.getByRole('button', { name: /^result\.txt/u });
  await expect(projectedFile).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'references/source.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“references”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'references/source.txt', exact: true })
  ).toBeVisible();
  await expect(filesPane.getByRole('button', { name: '收起目录“references”' })).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'reports/summary.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“reports”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'reports/summary.txt', exact: true })
  ).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'reports/2026/q1.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“reports/2026”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'reports/2026/q1.txt', exact: true })
  ).toBeVisible();
  await expect(page.locator('.composer-command-picker')).toHaveCount(0);
  await expect(page.locator('.composer-file-reference-picker')).toHaveCount(0);
  await expect(page.locator('.composer-skill-picker')).toHaveCount(0);
  await expect(page.getByText(/受控投影|Controlled projection/u)).toHaveCount(0);

  const fileChooserEvent = page.waitForEvent('filechooser');
  await page.locator('.files-drop-target').click();
  const fileChooser = await fileChooserEvent;
  await fileChooser.setFiles([
    {
      name: 'picked-one.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('picked')
    },
    {
      name: 'picked-two.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{}')
    }
  ]);
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^picked-one\.txt/u })
  ).toBeVisible();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^picked-two\.json/u })
  ).toBeVisible();

  await page.locator('.files-drop-target').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['alpha'], 'drop-one.txt', { type: 'text/plain' }));
    transfer.items.add(new File(['{}'], 'drop-two.json', { type: 'application/json' }));
    element.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer
      })
    );
  });
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-one\.txt/u })
  ).toBeVisible();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-two\.json/u })
  ).toBeVisible();
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  expect(
    fileRequests
      .filter((request) => new URL(request.url).pathname.endsWith('/uploads'))
      .map((request) => (JSON.parse(request.body) as { name: string }).name)
  ).toEqual(['picked-one.txt', 'picked-two.json', 'drop-one.txt', 'drop-two.json']);

  const conversationComposerShell = page.locator('.composer-shell');
  const conversationComposer = page.getByRole('textbox', { name: '输入消息' });
  await conversationComposer.fill('请检查附件。');
  await conversationComposerShell.evaluate((shell) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['composer'], 'composer-drop.txt', { type: 'text/plain' }));
    shell.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: transfer })
    );
  });
  await expect(conversationComposerShell).toHaveClass(/composer-drop-target/);
  await conversationComposerShell.evaluate((shell) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['composer'], 'composer-drop.txt', { type: 'text/plain' }));
    shell.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
    );
  });
  await expect(conversationComposerShell).not.toHaveClass(/composer-drop-target/);
  const droppedAttachmentConfirmation = page.getByRole('dialog', {
    name: '上传拖放的文件？'
  });
  await expect(droppedAttachmentConfirmation).toContainText(
    '将上传 1 个文件并附加到当前消息，不会自动发送。'
  );
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  await droppedAttachmentConfirmation.getByRole('button', { name: '上传', exact: true }).click();
  await expect(page.locator('.conversation-attachments')).toContainText('composer-drop.txt');
  await expect.poll(() => temporaryUploads.size).toBe(1);
  await expect(filesPane).not.toContainText('composer-drop.txt');
  if (browserName !== 'firefox') {
    await conversationComposer.evaluate((editor) => {
      const clipboardData = new DataTransfer();
      const canvas = document.createElement('canvas');
      const png = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]!), (ch) =>
        ch.charCodeAt(0)
      );
      clipboardData.items.add(new File([png], 'pasted-image.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData
      });
      editor.dispatchEvent(event);
      if (!event.defaultPrevented) throw new Error('Composer did not take clipboard image');
    });
    await expect(page.locator('.conversation-attachments')).toContainText('pasted-image-1.png');
    const thumbnail = page.locator('.conversation-attachments .composer-attachment-preview');
    await expect(thumbnail.locator('img')).toHaveCSS('width', '30px');
    await thumbnail.focus();
    await thumbnail.press('Enter');
    const preview = page.getByRole('dialog', { name: 'pasted-image-1.png' });
    await expect(preview).toBeVisible();
    const download = page.waitForEvent('download');
    await preview.getByRole('button', { name: '下载文件' }).click();
    expect((await download).suggestedFilename()).toBe('pasted-image-1.png');
    await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
    await expect(thumbnail).toBeFocused();
  }
  await page.getByRole('button', { name: '移除附件“composer-drop.txt”' }).click();
  if (browserName !== 'firefox')
    await page.getByRole('button', { name: '移除附件“pasted-image-1.png”' }).click();
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await projectedFile.click();
  await expect
    .poll(
      () =>
        fileRequests.filter(
          (request) =>
            request.method === 'POST' &&
            new URL(request.url).pathname.endsWith('/files/file-1/stream-ticket')
        ).length
    )
    .toBe(1);
  expect([...hostedReadTickets.values()]).toEqual([{ offset: 0, length: 6 }]);
  const filePreview = page.getByRole('dialog', { name: 'files/result.txt 文件预览' });
  await expect(filePreview.locator('.cm-content')).toContainText('result');
  const downloadEvent = page.waitForEvent('download');
  await filePreview.getByRole('button', { name: '下载文件' }).click();
  expect((await downloadEvent).suggestedFilename()).toBe('result.txt');
  await filePreview.getByRole('button', { name: '关闭文件窗口', exact: true }).click();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page.getByRole('link', { name: '查看结果文件' }).click();
  const linkedPreview = page.getByRole('dialog', { name: '/workspace/files/result.txt 文件预览' });
  await expect(linkedPreview.locator('.cm-content')).toContainText('result');
  await linkedPreview.getByRole('button', { name: '关闭文件窗口', exact: true }).click();
  await expect(linkedPreview).toBeHidden();
  await expect(latestButton).toBeVisible();
  await latestButton.click();
  await expect(latestButton).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await page.getByRole('button', { name: '删除文件“result.txt”' }).click();
  const deleteDialog = page.locator('.mar-message-box');
  await expect(deleteDialog).toContainText('文件“result.txt”将被永久删除，无法恢复。');
  await deleteDialog.getByRole('button', { name: '删除文件', exact: true }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(projectedFile).toHaveCount(0);
  const deletionFeedback = page
    .locator('.mar-feedback-stack')
    .getByRole('status')
    .filter({ hasText: '已删除“result.txt”。' });
  await deletionFeedback.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(deletionFeedback).toBeHidden();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-one\.txt/u })
  ).toBeVisible();
  expect(
    fileRequests.find(
      (request) =>
        request.method === 'DELETE' && new URL(request.url).pathname.endsWith('/files/file-1')
    )?.body
  ).toBe(JSON.stringify({ expectedRevision: 'rev-1' }));
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page
    .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问...')
    .fill('继续检查测试结果。');
  await expect(page.getByRole('button', { name: '选择环境', exact: true })).toContainText(
    '代码审查'
  );
  await page
    .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问...')
    .press('Control+Enter');

  await expect
    .poll(() => writes.find((entry) => entry.url.endsWith('/messages'))?.body)
    .toBeTruthy();
  const message = JSON.parse(
    writes.find((entry) => entry.url.endsWith('/messages'))?.body ?? '{}'
  ) as Record<string, unknown>;
  expect(message).toMatchObject({
    prompt: '继续检查测试结果。',
    attachmentIds: [],
    modelId: 'model-1',
    deliveryIntent: 'REPLACE_CURRENT'
  });
  expect(message).not.toHaveProperty('runner');
  expect(message).not.toHaveProperty('access');
  expect(message).not.toHaveProperty('command');
  await replaceActiveConversationMessage(page, writes);
  expect(watchRequests).toHaveLength(1);
  expect(watchRequests[0]).toMatchObject({
    mode: 'initial',
    workbenchConnectionId: 'mock-workbench-connection'
  });
  const activeWorkbenchSockets = await page.evaluate(() =>
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          instances: readonly { readonly readyState: number; readonly url: string }[];
        };
      }
    ).__consoleMockWorkbenchWebSocket.instances.filter(
      (socket) => socket.readyState === WebSocket.OPEN && socket.url.includes('/api/workbench/live')
    )
  );
  expect(activeWorkbenchSockets).toHaveLength(1);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  const mobileStrip = page.locator('.workspace-tab-strip-body');
  const [mobileHeaderBox, mobileBreadcrumbBox] = await Promise.all([
    mobileStrip.boundingBox(),
    mobileStrip.locator('[data-type=chat].active').boundingBox()
  ]);
  const hostedMobileHeaderHeight = mobileHeaderBox?.height;
  const mobileComposer = page.locator('textarea.composer-input');
  await expect(mobileComposer).toHaveCSS('font-size', '14px');
  expect(
    await mobileComposer.evaluate((field) => getComputedStyle(field, '::placeholder').fontSize)
  ).toBe('14px');
  expect(mobileBreadcrumbBox!.height).toBeLessThanOrEqual(hostedMobileHeaderHeight!);
  await expect(mobileStrip.locator('.workbench-tree-toggle')).toHaveAttribute(
    'aria-expanded',
    'false'
  );
  await selectMobileMode(page, '设置');
  await expect(page.locator('.workspace-tree')).toBeVisible();
  await expect(workbenchHeader.locator('.breadcrumb')).toBeVisible();
  await selectMobileMode(page, '工作');
  await expect(history).toBeHidden();
  await mobileStrip.locator('[data-type=chat] [role=tab]').click();
  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await expect(page.locator('.history-search-row .directory-refresh-button')).toBeEnabled();
  await expect(history).toBeVisible();
  await selectMobileMode(page, '工作');
  const standardDrawer = page.locator('.workspace-tree');
  const standardScrim = page.locator('.sidebar-scrim');
  await expect(standardDrawer).toBeHidden();
  await selectMobileMode(page, '工作');
  await expect(standardDrawer).toBeVisible();
  await page.getByRole('radio', { name: '工作区', exact: true }).check();
  await standardDrawer.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await expect(standardDrawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await expect(standardScrim).toBeVisible();
  const standardDrawerStyle = await standardDrawer.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      top: bounds.top,
      bottom: bounds.bottom,
      borderRightWidth: style.borderRightWidth,
      borderRightColor: style.borderRightColor,
      boxShadow: style.boxShadow,
      transform: style.transform,
      transitionDuration: style.transitionDuration.split(',')[0]?.trim()
    };
  });
  const standardScrimStyle = await standardScrim.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      position: style.position,
      top: bounds.top,
      bottom: bounds.bottom,
      backgroundColor: style.backgroundColor
    };
  });
  await selectMobileMode(page, '工作');
  await expect(history).toBeHidden();
  await selectMobileMode(page, '工作');
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await expect(history).toBeVisible();
  const chatDrawer = page.locator('.workspace-tree');
  await chatDrawer.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await expect(chatDrawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  const hostedScrim = page.locator('.sidebar-scrim');
  await expect(hostedScrim).toBeVisible();
  const hostedDrawerStyle = await chatDrawer.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      top: bounds.top,
      bottom: bounds.bottom,
      borderRightWidth: style.borderRightWidth,
      borderRightColor: style.borderRightColor,
      boxShadow: style.boxShadow,
      transform: style.transform,
      transitionDuration: style.transitionDuration.split(',')[0]?.trim()
    };
  });
  const hostedScrimStyle = await hostedScrim.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      position: style.position,
      top: bounds.top,
      bottom: bounds.bottom,
      backgroundColor: style.backgroundColor
    };
  });
  expect(hostedDrawerStyle).toEqual(standardDrawerStyle);
  expect(hostedScrimStyle).toEqual(standardScrimStyle);
  await captureHostedThemes('mobile');
  const initialHostedScrimBox = await hostedScrim.boundingBox();
  expect(initialHostedScrimBox).not.toBeNull();
  await page.mouse.click(
    initialHostedScrimBox!.x + initialHostedScrimBox!.width - 8,
    initialHostedScrimBox!.y + 100
  );
  await expect(history).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 5,
      createdAt: Date.UTC(2026, 8, 1, 1, 35),
      payload: {
        item: {
          itemId: 'assistant-mobile-following',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '移动端实时新增内容同样保持底部跟随。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(
    page.getByText('移动端实时新增内容同样保持底部跟随。', { exact: true })
  ).toBeVisible();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await expect(history).toBeHidden();
  await expect(chatDrawer).toBeHidden();
  await expect(page.locator('.conversation-main')).toHaveCSS('width', '390px');
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await expect
    .poll(() => chatDrawer.evaluate((element) => Math.abs(element.getBoundingClientRect().left)))
    .toBeLessThanOrEqual(1);
  await expect(chatDrawer).toHaveCSS('pointer-events', 'auto');
  await expect(hostedScrim).toBeVisible();
  const historyScrimBox = await hostedScrim.boundingBox();
  expect(historyScrimBox).not.toBeNull();
  await page.mouse.click(historyScrimBox!.x + historyScrimBox!.width - 8, historyScrimBox!.y + 100);
  await expect(history).toBeHidden();
  await expect
    .poll(() => chatDrawer.evaluate((element) => element.getBoundingClientRect().right))
    .toBeLessThanOrEqual(0);
  await expect(page.locator('.conversation-main')).toHaveCSS('width', '390px');

  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await historyRows[0].click();
  await expect(history).toBeHidden();

  const mobileFilesButton = page.locator('.chat-main-title [aria-controls="conversation-aside"]');
  await expect(mobileFilesButton).toHaveCSS('box-shadow', 'none');
  await mobileFilesButton.click();
  await expect(mobileFilesButton).toHaveAttribute('aria-expanded', 'true');
  const mobileFiles = page.locator('#conversation-aside');
  await expect(mobileFiles).toBeVisible();
  await expect(mobileFiles).toHaveCSS('width', '390px');
  await expect(mobileFiles).toHaveCSS('pointer-events', 'auto');
  await expect(hostedScrim).toBeHidden();
  await mobileFiles.locator('.workbench-aside-back').click();
  await expect(mobileFiles).toBeHidden();
  await expect(mobileFilesButton).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('combobox', { name: '模型与思考强度' })).toBeVisible();
  await expect(page.getByText('MAR Agent · Full Access', { exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await historyCreateButton.click();
  await expect(breadcrumb).toContainText('新建对话');
  await expect(page.getByRole('dialog', { name: '新建对话' })).toHaveCount(0);
  const templateSelect = page.locator('.conversation-template-trigger');
  await expect(templateSelect).toBeVisible();
  await expect(page.getByRole('button', { name: '选择环境', exact: true })).toBeVisible();
  await expect(page.locator('.create-conversation-button')).toHaveCount(0);
  await expect(page.locator('.conversation-send-button')).toBeDisabled();
  await expect(page.locator('.files-draft-empty')).toBeVisible();
  await expect(page.locator('.files-drop-target')).toHaveCount(0);
  await templateSelect.click();
  await expect.poll(() => templateDirectoryRequests).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole('menuitem', { name: '战略调研', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '战略调研', exact: true }).click();
  await expect(templateSelect).toContainText('战略调研');
  await expect(page.locator('.conversation-model-slot .mar-ui-select__trigger')).toContainText(
    'Model One'
  );

  const selectedConversationRow = history.getByRole('button', {
    name: '审查发布变更',
    exact: true
  });
  await selectedConversationRow.click();
  await expect(breadcrumb).toContainText('审查发布变更');
  await selectedConversationRow.hover();
  await history.getByRole('button', { name: '“审查发布变更”的更多操作', exact: true }).click();
  await page.getByRole('menu').last().getByRole('menuitem', { name: '删除', exact: true }).click();
  const deleteConversationDialog = page.locator('.mar-message-box');
  await expect(deleteConversationDialog).toContainText(
    '对话“审查发布变更”将被永久删除，无法恢复。'
  );
  await deleteConversationDialog.getByRole('button', { name: '删除', exact: true }).click();
  const conversationDeletionFeedback = page
    .locator('.mar-feedback-stack')
    .getByRole('status')
    .filter({ hasText: '对话已永久删除。' });
  await expect(conversationDeletionFeedback).toBeVisible();
  await conversationDeletionFeedback
    .getByRole('button', { name: '关闭', exact: true })
    .press('Enter');
  await expect(conversationDeletionFeedback).toBeHidden();
  await expect(selectedConversationRow).toHaveCount(0);
  await expect(historyRows[1]).toBeVisible();
  await expect(history.locator('[aria-current="page"]')).toHaveCount(0);
  await expect(workbenchHeader.locator('[data-type=chat].active')).toContainText('新建对话');
  await expect(page.getByRole('menuitem', { name: '恢复', exact: true })).toHaveCount(0);
  expect(deletedConversationRequests).toEqual([
    {
      method: 'DELETE',
      url: expect.stringMatching(/\/api\/nodes\/node-1\/conversations\/conversation-1$/u),
      body: '{}'
    }
  ]);
  directoryConversations = [];
  await page.route(/\/api\/resources(?:\?.*)?$/u, (route) =>
    json(route, {
      nodes: [],
      workspaces: [],
      ...(new URL(route.request().url()).searchParams.has('page')
        ? { page: 1, pageSize: 20, total: 0, hasMore: false }
        : {})
    })
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  for (const menu of ['工作', '管理', '设置']) {
    await selectMobileMode(page, menu);
    await expect(page.locator('.workspace-tree')).toBeVisible();
    await selectMobileMode(page, '工作');
    await expect(history).toBeHidden();
    await selectMobileMode(page, '工作');
    await page.getByRole('radio', { name: '对话' }).check();
    await expect(history.getByText('暂无项目', { exact: true })).toBeVisible();
    await page.locator('.history-search-row .directory-refresh-button').click();
    await expect(history.getByText('暂无对话', { exact: true })).toBeVisible();
    await expect(history).toBeVisible();
    await expect(page.locator('.sidebar-scrim')).toBeVisible();
  }
});
