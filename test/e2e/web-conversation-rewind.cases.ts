import { watchedConversation } from './support/web-conversation-fixture.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { expect, test, type Locator, type Route } from '@playwright/test';
import type { AgentEvent } from '../../mar-agent/src/index.js';
import { MarAgentConversationNormalizer } from '../../mar-node/src/runner/mar-agent/conversation-normalizer.js';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi,
  json
} from './support/web-console-api.js';
// Conversation rendering, history, and pagination
const syntheticAbsoluteFile = `${process.cwd()}/mar-web-console/src/App.vue`;
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(
    'Code Exec waits render as distinct command details on desktop and mobile ' + locale,
    async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      const events: AgentEvent[] = [
        {
          eventId: 'code-started',
          sequence: 1,
          timestamp: '2026-10-17T00:00:00.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.started',
          toolName: 'run_code',
          callId: 'code-call',
          input: { code: 'await tools.run_command({ command: "verify" });' }
        },
        {
          eventId: 'code-completed',
          sequence: 2,
          timestamp: '2026-10-17T00:00:01.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.completed',
          toolName: 'run_code',
          callId: 'code-call',
          summary: 'Code cell completed.',
          truncated: false,
          data: { cellId: 'cell-code', status: 'completed' }
        },
        {
          eventId: 'poll-started',
          sequence: 3,
          timestamp: '2026-10-17T00:00:02.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.started',
          toolName: 'run_code_wait',
          callId: 'poll-call',
          input: { action: 'poll', cellId: 'cell-poll', yieldMs: 0 }
        },
        {
          eventId: 'poll-completed',
          sequence: 4,
          timestamp: '2026-10-17T00:00:03.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.completed',
          toolName: 'run_code_wait',
          callId: 'poll-call',
          summary: 'Cell is still running.',
          truncated: false,
          data: { cellId: 'cell-poll', status: 'running' }
        },
        {
          eventId: 'cancel-started',
          sequence: 5,
          timestamp: '2026-10-17T00:00:04.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.started',
          toolName: 'run_code_wait',
          callId: 'cancel-call',
          input: { action: 'cancel', cellId: 'cell-cancel' }
        },
        {
          eventId: 'cancel-completed',
          sequence: 6,
          timestamp: '2026-10-17T00:00:05.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.completed',
          toolName: 'run_code_wait',
          callId: 'cancel-call',
          summary: 'Cell cancellation completed.',
          truncated: false,
          data: { cellId: 'cell-cancel', status: 'cancelled' }
        },
        {
          eventId: 'skill-started',
          sequence: 7,
          timestamp: '2026-10-17T00:00:06.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.started',
          toolName: 'skill',
          callId: 'skill-call',
          input: { name: 'playwright-cli' }
        },
        {
          eventId: 'skill-completed',
          sequence: 8,
          timestamp: '2026-10-17T00:00:07.000Z',
          sessionId: 'session-1',
          executionId: 'execution',
          turnId: 'turn-code',
          type: 'tool.completed',
          toolName: 'skill',
          callId: 'skill-call',
          summary: 'Skill loaded.',
          truncated: false
        }
      ];
      const latestById = new Map<
        string,
        ReturnType<MarAgentConversationNormalizer['normalize']>[number]
      >();
      const normalizer = new MarAgentConversationNormalizer();
      for (const event of events)
        for (const item of normalizer.normalize(event)) latestById.set(item.itemId, item);
      const normalizedItems = [...latestById.values()].map((item) => ({
        id: item.itemId,
        kind: item.kind,
        status: item.status,
        payload: item.payload,
        processGroup: { id: 'code-process' }
      }));
      const conversation = watchedConversation([
        {
          id: 'turn-code:segment:0',
          turnId: 'turn-code',
          index: 0,
          runId: null,
          status: 'SUCCEEDED',
          items: normalizedItems
        }
      ]);
      await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
        fulfillMockSessionWatch(
          page,
          route,
          { id: 'session-1', workspaceId: 'workspace-1' },
          conversation
        )
      );
      await page.goto('/console');
      await page
        .getByRole('button', { name: locale === 'zh-CN' ? '进入控制台' : 'Open console' })
        .click();
      await page
        .getByRole('button', { name: locale === 'zh-CN' ? '工作' : 'Work', exact: true })
        .click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
      await page.locator('.session-list .session-link').first().click();

      const heading = page.locator('[data-process-id="code-process"] .process-heading');
      await expect(heading).toBeVisible();
      if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
      const commands = page.locator('.conversation-item.command-group');
      const tools = page.locator('.conversation-item.tool-group');
      const skill = page.locator('[data-tool-presentation="SKILL"]');
      await expect(commands).toHaveCount(1);
      await expect(tools).toHaveCount(0);
      await expect(skill).toHaveCount(1);
      await expect(commands.locator(':scope > details > summary > strong')).toHaveText(
        locale === 'zh-CN' ? '命令' : 'Command'
      );
      await expect(skill.locator(':scope > summary > strong')).toHaveText(
        locale === 'zh-CN' ? '加载技能' : 'Load skill'
      );
      const openDisclosure = async (disclosure: Locator) => {
        if ((await disclosure.getAttribute('open')) === null)
          await disclosure.locator(':scope > summary').click();
      };
      const verify = async () => {
        if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
        await openDisclosure(commands.locator(':scope > details'));
        const details = commands.locator('.conversation-command-detail');
        await expect(details).toHaveCount(3);
        await expect(details.filter({ hasText: 'await tools.run_command' }).first()).toBeVisible();
        const waitPoll = details.filter({ hasText: 'cell-poll' });
        await expect(waitPoll).toBeVisible();
        await openDisclosure(waitPoll);
        await expect(waitPoll.locator('.tool-detail-heading')).toContainText(
          'run_code_wait · Poll · cell-poll'
        );
        await expect(waitPoll).toContainText('Cell is still running.');
        const waitCancel = details
          .filter({ hasText: 'run_code_wait' })
          .filter({ hasNotText: 'cell-poll' });
        await openDisclosure(waitCancel);
        await expect(waitCancel.locator('.tool-detail-heading')).toContainText(
          'run_code_wait · Cancel · cell-cancel'
        );
        await expect(waitCancel).toContainText('Cell cancellation completed.');
        await openDisclosure(skill);
        const skillIcon = skill.locator(':scope > summary > .conversation-record-icon');
        await expect(skillIcon).toBeVisible();
        await expect(skillIcon).toHaveAttribute('aria-hidden', 'true');
        await expect(skillIcon).toHaveAttribute('fill', 'none');
        const skillLayout = await skill.locator(':scope > summary').boundingBox();
        const commandLayout = await commands.locator(':scope > details > summary').boundingBox();
        const skillIconBox = await skillIcon.boundingBox();
        const skillTitleBox = await skill.locator(':scope > summary > strong').boundingBox();
        await expect(skill.locator(':scope > summary')).toHaveCSS('align-items', 'center');
        expect(
          Math.abs(
            skillIconBox!.y +
              skillIconBox!.height / 2 -
              (skillTitleBox!.y + skillTitleBox!.height / 2)
          )
        ).toBeLessThan(1);
        const commandIconBox = await commands
          .locator(':scope > details > summary > .conversation-record-icon')
          .boundingBox();
        expect(Math.abs(skillIconBox!.x - commandIconBox!.x)).toBeLessThan(1);
        expect(Math.abs(skillIconBox!.width - commandIconBox!.width)).toBeLessThan(1);
        expect(Math.abs(skillLayout!.x - commandLayout!.x)).toBeLessThanOrEqual(14);
        await expect(skill.locator('p')).toContainText('playwright-cli');
        // Detail text aligns with its shared reading surface, not the disclosure glyph.
        const inset = await skill.locator('.mar-conversation-detail-body').evaluate((body) => {
          const style = getComputedStyle(body);
          return {
            padding: parseFloat(style.paddingLeft),
            offset:
              body.querySelector('p')!.getBoundingClientRect().left -
              body.getBoundingClientRect().left -
              parseFloat(style.borderLeftWidth)
          };
        });
        expect(inset.padding).toBeGreaterThan(0);
        expect(Math.abs(inset.padding - inset.offset)).toBeLessThanOrEqual(1);
        expect(
          await page
            .locator('.conversation-scroll')
            .first()
            .evaluate((element) => element.scrollWidth <= element.clientWidth)
        ).toBe(true);
      };
      await verify();
      await page.setViewportSize({ width: 390, height: 844 });
      await verify();
      await page.locator('[data-process-id="code-process"]').screenshot({
        path: testInfo.outputPath(`skill-${locale}-mobile.png`),
        animations: 'disabled'
      });
    }
  );
}
test('Session lists preserve the authoritative merged Node order without parallel Web discovery', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'events.live', 'turn.start'], writes);
  await page.route('**/api/agent-sessions?nodeId=node-1*', (route) =>
    json(route, {
      sessions: [
        {
          id: 'codex-fast',
          workspaceId: 'workspace-1',
          runner: 'codex',
          runnerTitle: 'Codex 立即可用',
          externalSessionId: 'thread-fast',
          control: { level: 'MANAGED', capabilities: ['history.read'] }
        }
      ],
      nextCursor: null
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  await expect(page.getByText('Codex 立即可用', { exact: true })).toBeVisible();
  expect(writes.some((entry) => entry.url.includes('/agent-sessions/discover'))).toBe(false);
});
test('Image generation uses dedicated cards while ordinary image tools retain their tool category', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'turn-images:segment:0',
          turnId: 'turn-images',
          index: 0,
          runId: null,
          status: 'SUCCEEDED',
          items: [
            {
              id: 'view-image',
              kind: 'tool_call',
              status: 'COMPLETED',
              payload: {
                namespace: 'workspace',
                toolName: 'view_image',
                title: 'view_image',
                inputSummary: '{"path":"diagram.png"}',
                outputSummary: 'diagram.png',
                progressLabel: null,
                errorCode: null,
                truncated: false,
                attachments: [
                  {
                    name: 'diagram.png',
                    mime: 'image/png',
                    runId: 'run-view-image',
                    imageIndex: 0
                  }
                ]
              }
            },
            {
              id: 'generate-image',
              kind: 'tool_call',
              status: 'COMPLETED',
              payload: {
                namespace: 'media',
                toolName: 'generate',
                title: 'generate',
                inputSummary: '{"prompt":"A lighthouse"}',
                outputSummary: 'generated.png',
                progressLabel: null,
                errorCode: null,
                truncated: false,
                toolCategory: 'IMAGE_GENERATION',
                attachments: [
                  {
                    name: 'generated.png',
                    mime: 'image/png',
                    runId: 'run-generate-image',
                    imageIndex: 0
                  }
                ]
              }
            }
          ]
        }
      ])
    )
  );
  await page.route(
    /\/api\/agent-runs\/[^/?]+\/images\/0\?nodeId=node-1&maxWidth=(?:320&maxHeight=240|2560&maxHeight=2560)&ts=\d+$/,
    (route) =>
      route.fulfill({
        contentType: 'image/png',
        headers: { 'x-mar-image-resized': '0' },
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
          'base64'
        )
      })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();

  const imageGeneration = page.locator('.conversation-item.image-generation');
  await expect(imageGeneration).toHaveCount(1);
  await expect(imageGeneration.getByText('图片生成', { exact: true })).toBeVisible();
  await expect(imageGeneration.getByRole('img', { name: 'generated.png' })).toBeVisible();

  const toolGroup = page.locator('.conversation-item.tool-group');
  await expect(toolGroup).toHaveCount(1);
  await expect(toolGroup.locator('summary').first()).toContainText('工具');
  await expect(toolGroup.locator('summary').first()).toContainText('1 次调用');

  await imageGeneration.getByRole('button', { name: '放大查看 generated.png' }).click();
  const generated = page.getByRole('dialog', { name: 'generated.png' });
  await expect(generated).toBeVisible();
  await expect(generated.getByRole('img')).toHaveAttribute('src', /^blob:/);
});
for (const variant of [
  'mar-agent',
  'codex',
  'legacy mar-agent',
  'empty composer',
  'uncommitted input'
] as const) {
  const autoRemove = variant === 'uncommitted input';
  const title = autoRemove
    ? 'stops a pending send and keeps the uncommitted draft without Rollback'
    : variant === 'empty composer'
      ? 'Workspace Rollback restores the message to an empty Composer'
      : `${variant} offers Rollback on terminal user messages and preserves the draft`;
  test(title, async ({ page }) => {
    const longHistory = variant === 'empty composer' || variant === 'codex';
    const localOnly = variant === 'legacy mar-agent';
    const runner = variant === 'codex' ? 'codex' : 'mar-agent';
    const writes: {
      readonly url: string;
      readonly csrf: string | undefined;
      readonly body: string;
    }[] = [];
    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start', 'turn.interrupt'],
      writes,
      'GIT_WORKSPACE',
      true,
      'IDLE',
      undefined,
      '0.9.49'
    );
    const session = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner,
      externalSessionId: 'mar-agent-session-1',
      nativeControl: 'MAR_MANAGED',
      runnerTitle: 'Rollback 会话',
      modelId: 'coding',
      effort: 'high',
      access: 'full-access',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start', 'turn.interrupt'] },
      runtime: {
        level: 'MANAGED',
        capabilities: [
          'history.read',
          'turn.start',
          'turn.interrupt',
          'session.rewind',
          'session.rollback'
        ],
        reasonCode: null
      }
    };
    const retainedSegment = {
      id: 'turn-retained:segment:0',
      turnId: 'turn-retained',
      index: 0,
      runId: null,
      status: 'SUCCEEDED',
      rewind: { before: null, after: 'turn-retained' },
      items: [
        ...Array.from({ length: longHistory ? 120 : 0 }, (_, index) => ({
          id: `retained-${index}`,
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: `Earlier reply ${index}` }
        })),
        {
          id: 'retained-assistant',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: '保留的历史' }
        }
      ]
    };
    const rollbackSegment = {
      id: 'turn-rollback:segment:0',
      turnId: 'turn-rollback',
      index: 0,
      runId: null,
      status: autoRemove ? 'RUNNING' : localOnly ? 'INTERRUPTED' : 'SUCCEEDED',
      ...(autoRemove
        ? {}
        : localOnly
          ? { rollbackBoundary: 'turn-rollback' }
          : { rewind: { before: 'turn-retained', after: 'turn-rollback' } }),
      items: [
        {
          id: 'rollback-user',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: '请重新检查这个问题' }
        },
        ...(localOnly || autoRemove
          ? []
          : [
              {
                id: 'rollback-assistant',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: {
                  text: longHistory
                    ? '稍后会被删除的回复' + '\n\nStreaming reply'.repeat(24)
                    : '稍后会被删除的回复'
                }
              }
            ])
      ]
    };
    const snapshot = (segments: readonly Record<string, unknown>[], sequence: number) => {
      const value = watchedConversation(segments);
      return {
        ...value,
        sequence,
        session,
        conversation: {
          ...(value.conversation as Record<string, unknown>),
          snapshotSequence: sequence
        }
      };
    };
    let rollbackApplied = false;
    let rollbackBody: Record<string, unknown> | undefined;
    let watchReads = 0;
    await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
      json(route, { sessions: [session], nextCursor: null })
    );
    await page.route('**/api/agent-sessions/session-1?nodeId=node-1', (route) =>
      json(route, { session })
    );
    await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, (route) =>
      json(route, {
        profiles: [
          {
            runner,
            models: [{ id: 'coding', label: 'Coding', supportedEfforts: ['high'] }],
            accessOptions: [{ id: 'full-access', label: 'Full access' }],
            commands: [],
            capabilities: ['history.read', 'turn.start']
          }
        ]
      })
    );
    await page.route('**/api/agent-sessions/session-1/rollback', (route) => {
      rollbackBody = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
      rollbackApplied = true;
      return json(route, { session: { ...session, lastActivityAt: 1_789_000_000_000 } });
    });
    await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
      if (route.request().method() === 'DELETE') {
        await json(route, { unwatched: true });
        return;
      }
      watchReads += 1;
      await fulfillMockSessionWatch(
        page,
        route,
        session,
        rollbackApplied
          ? snapshot([retainedSegment], 2)
          : snapshot(autoRemove ? [retainedSegment] : [retainedSegment, rollbackSegment], 1)
      );
    });
    const cancelled = Promise.withResolvers<void>();
    let sends = 0;
    if (autoRemove) {
      await page.route('**/api/agent-sessions/session-1/messages', async (route) => {
        sends += 1;
        await cancelled.promise;
        await route.fulfill({ status: 409, json: { error: 'MESSAGE_SEND_CANCELLED' } });
      });
      await page.route(
        /\/api\/agent-(?:runs|sessions)\/[^/?]+\/interrupt(?:\?.*)?$/,
        async (route) => {
          await json(route, {
            run: { id: 'stopped-before-receipt', status: 'CANCELLING', sessionId: session.id }
          });
          cancelled.resolve();
        }
      );
    }

    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.locator('.session-list .session-link').first().click();

    const userMessage = page.locator('.conversation-item.user_message', {
      hasText: '请重新检查这个问题'
    });
    if (autoRemove) {
      const composer = page.getByRole('textbox', { name: '输入消息' });
      const emitSnapshot = (payload: unknown, sequence: number, historyReset = false) =>
        page.evaluate(
          ({ payload, sequence, historyReset }) => {
            const socket = (
              window as unknown as {
                __consoleMockWorkbenchWebSocket: {
                  activeWatch: Record<string, unknown>;
                  dispatch(event: unknown): void;
                };
              }
            ).__consoleMockWorkbenchWebSocket;
            socket.dispatch({
              type: 'watch.session.snapshot',
              workbenchConnectionId: 'mock-workbench-connection',
              ...socket.activeWatch,
              revision: 1,
              snapshotSequence: sequence,
              expiresAt: Date.now() + 30_000,
              ...(historyReset ? { historyReset: true } : {}),
              payload
            });
          },
          { payload, sequence, historyReset }
        );
      await expect(page.getByText('保留的历史', { exact: true })).toBeVisible();
      await composer.fill('请重新检查这个问题');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect.poll(() => sends).toBe(1);
      await emitSnapshot(
        {
          ...snapshot([retainedSegment, rollbackSegment], 2),
          session: { ...session, activity: 'RUNNING' }
        },
        2
      );
      await expect(userMessage).toBeVisible();
      await expect(composer).toHaveValue('请重新检查这个问题');
      const rejected = page.waitForResponse(
        (response) => response.url().endsWith('/messages') && response.status() === 409
      );
      await page.getByRole('button', { name: /停止运行/ }).click();
      await rejected;
      await emitSnapshot(snapshot([retainedSegment], 4), 4, true);
      await expect(userMessage).toHaveCount(0);
      await expect(page.getByText('保留的历史', { exact: true })).toBeVisible();
      await expect(composer).toHaveValue('请重新检查这个问题');
      expect(sends).toBe(1);
      expect(rollbackBody).toBeUndefined();
      expect(watchReads).toBe(1);
      return;
    }
    await expect(userMessage).toBeVisible();
    const userActionLabels = await userMessage
      .locator('.conversation-message-actions button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
    expect(userActionLabels.slice(localOnly ? -1 : -2)).toEqual([
      ...(localOnly ? [] : ['从此消息之前创建会话分支']),
      '永久删除此用户消息及其后的对话记录'
    ]);
    const assistantMessage = page.locator('.conversation-item.assistant_message', {
      hasText: '稍后会被删除的回复'
    });
    if (!localOnly) await expect(assistantMessage).toBeVisible();
    await expect(
      assistantMessage.getByRole('button', { name: '永久删除此用户消息及其后的对话记录' })
    ).toHaveCount(0);

    const rewindButton = userMessage.getByRole('button', { name: '从此消息之前创建会话分支' });
    if (localOnly) await expect(rewindButton).toHaveCount(0);
    const rollbackButton = userMessage.getByRole('button', {
      name: '永久删除此用户消息及其后的对话记录'
    });
    const activeSession = { ...session, activity: 'RUNNING' };
    await emitMockSessionEvent(page, 'session', { session: activeSession });
    await expect(page.locator('.composer-working')).toBeVisible();
    if (variant === 'mar-agent') {
      await emitMockSessionEvent(page, 'session', {
        session: {
          ...activeSession,
          runtime: {
            ...session.runtime,
            capabilities: [...session.runtime.capabilities, 'session.rewind.running']
          }
        }
      });
      await expect(rewindButton).toBeVisible();
      await expect(
        assistantMessage.getByRole('button', { name: '从此轮结束处创建会话分支' })
      ).toBeVisible();
      await expect(rollbackButton).toHaveCount(0);
      await emitMockSessionEvent(page, 'session', { session: activeSession });
    }
    await expect(rewindButton).toHaveCount(0);
    await expect(rollbackButton).toHaveCount(0);
    await expect(
      assistantMessage.getByRole('button', { name: '从此轮结束处创建会话分支' })
    ).toHaveCount(0);
    await expect(userMessage.getByRole('button', { name: /^复制.*消息$/u })).toBeVisible();
    await expect(
      page.locator('.composer-model-effort-select').getByRole('combobox')
    ).toBeDisabled();
    const sessionRow = page.locator('.session-row', { hasText: 'Rollback 会话' });
    await sessionRow.hover();
    await sessionRow.getByRole('button', { name: /更多会话操作/u }).click();
    await expect(
      page.locator('.session-action-menu').getByRole('menuitem', { name: '删除', exact: true })
    ).toHaveCount(0);
    await expect(
      page.locator('.session-action-menu').getByRole('menuitem', { name: '重命名', exact: true })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await emitMockSessionEvent(page, 'session', { session });
    if (!localOnly) await expect(rewindButton).toBeVisible();
    await expect(rollbackButton).toBeVisible();

    for (const [button, confirmName] of [
      ...(localOnly ? [] : ([[rewindButton, '创建分支']] as const)),
      [rollbackButton, '回滚']
    ] as const) {
      await button.click();
      await expect(page.locator('.mar-message-box')).toBeVisible();
      await emitMockSessionEvent(page, 'session', { session: activeSession });
      await expect(button).toHaveCount(0);
      await page
        .locator('.mar-message-box')
        .getByRole('button', { name: confirmName, exact: true })
        .click();
      await expect(page.locator('.mar-message-box')).toBeHidden();
      expect(rollbackBody).toBeUndefined();
      expect(writes.filter((entry) => /\/(rewind|rollback)$/.test(entry.url))).toHaveLength(0);
      await emitMockSessionEvent(page, 'session', { session });
      await expect(button).toBeVisible();
    }

    const composer = page.getByRole('textbox', { name: '输入消息' });
    if (variant !== 'empty composer') await composer.fill('保留这份草稿');
    const timeline = page.locator('.conversation-scroll');
    const gap = () => timeline.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    if (longHistory) {
      await userMessage.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await expect(page.locator('.conversation-latest')).toBeVisible();
      await expect.poll(gap).toBeGreaterThan(100);
    }
    await rollbackButton.click();
    const confirmation = page.locator('.mar-message-box');
    await expect(confirmation).toContainText('永久删除这条用户消息及其后的全部对话记录');
    await expect(confirmation.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
    await expect(confirmation.getByRole('button', { name: '回滚' })).toHaveClass(
      /mar-ui-button--danger/
    );
    await expect(
      confirmation.locator('.mar-ui-dialog__close [data-mar-icon="close"]')
    ).toBeVisible();
    await confirmation.getByRole('button', { name: '回滚', exact: true }).click();

    await expect(userMessage).toHaveCount(0);
    await expect(assistantMessage).toHaveCount(0);
    await expect(page.getByText('保留的历史', { exact: true })).toBeVisible();
    await expect(composer).toHaveValue(
      variant === 'empty composer' ? '请重新检查这个问题' : '保留这份草稿'
    );
    if (variant === 'empty composer') await expect(composer).toBeFocused();
    if (longHistory) {
      await expect(page.getByText('保留的历史', { exact: true })).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await expect(page.locator('.conversation-latest')).toHaveCount(0);
    }
    await expect(page.locator('.session-list .session-link').first()).toHaveClass(/selected/u);
    expect(rollbackBody).toEqual({
      nodeId: 'node-1',
      turnId: 'turn-rollback',
      itemId: 'rollback-user',
      boundary: localOnly ? 'turn-rollback' : 'turn-retained'
    });
    expect(watchReads).toBe(2);
  });
}
for (const outcome of [
  'success',
  'running',
  'running-draft',
  'running-reply',
  'running-mobile',
  'navigation-failure'
] as const) {
  test(`Rewind ${outcome} keeps the committed branch distinct from navigation`, async ({
    page
  }) => {
    const running = outcome.startsWith('running');
    const reply = outcome === 'running-reply';
    if (running) await page.setViewportSize({ width: 1600, height: 850 });
    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start'],
      [],
      'GIT_WORKSPACE',
      true,
      'IDLE',
      undefined,
      '0.11.69'
    );
    if (running)
      await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
        json(route, {
          manifest: {
            manifestVersion: 1,
            observedAt: 1900000000000,
            conversation: { available: true, reasonCode: null },
            files: { available: true, reasonCode: null },
            git: { available: false, reasonCode: null },
            terminal: {
              available: false,
              reasonCode: null,
              supportsReplay: false,
              supportsTakeover: false,
              profiles: []
            },
            sessionAside: { apiVersion: 1 }
          }
        })
      );
    const source = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: running ? 'mar-agent' : 'codex',
      externalSessionId: 'native-source',
      nativeControl: 'MAR_MANAGED',
      runnerTitle: 'Source conversation',
      activity: running ? 'RUNNING' : 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] },
      runtime: {
        level: 'MANAGED',
        capabilities: running
          ? ['session.rewind.running', 'session.rollback']
          : ['session.rollback'],
        reasonCode: null
      }
    };
    const branch = {
      ...source,
      id: 'session-3',
      activity: 'IDLE',
      externalSessionId: 'native-branch',
      runnerTitle: 'New branch'
    };
    let posts = 0;
    let body: Record<string, unknown> | undefined;
    await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
      json(route, { sessions: [source], nextCursor: null })
    );
    await page.route(/\/api\/agent-sessions\/session-[13]\?nodeId=node-1$/, (route) => {
      const isBranch = route.request().url().includes('/session-3?');
      if (isBranch && outcome === 'navigation-failure')
        return json(
          route,
          { code: 'SESSION_READ_FAILED', error: 'Branch history unavailable.' },
          503
        );
      return json(route, { session: isBranch ? branch : source });
    });
    await page.route(/\/api\/agent-sessions\/session-[13]\/watch(?:\?|$)/, (route) => {
      if (route.request().method() === 'DELETE') return json(route, { unwatched: true });
      const session = route.request().url().includes('/session-3/') ? branch : source;
      const payload = watchedConversation([
        {
          sessionId: session.id,
          id: session.id + ':segment:0',
          turnId: 'native-turn',
          index: 0,
          runId: null,
          status: running && !reply && session === source ? 'RUNNING' : 'SUCCEEDED',
          ...(running && !reply && session === source
            ? {}
            : { rewind: { before: null, after: 'native-turn' } }),
          items: [
            {
              sessionId: session.id,
              id: session.id + ':user',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: {
                ...(running && session === source ? { rewindBefore: 'before:native-turn' } : {}),
                text: session.id === source.id ? 'Original user text' : 'Branch history'
              }
            },
            ...(running && session === branch
              ? [
                  {
                    sessionId: branch.id,
                    id: 'boundary',
                    kind: 'fork_boundary',
                    status: 'COMPLETED',
                    payload: {}
                  }
                ]
              : []),
            ...(reply && session === source
              ? [
                  {
                    sessionId: session.id,
                    id: 'done',
                    kind: 'assistant_message',
                    status: 'COMPLETED',
                    payload: {
                      text: 'Finished step',
                      format: 'markdown',
                      phase: 'commentary',
                      rewindAfter: 'reply:native-turn:one'
                    }
                  }
                ]
              : [])
          ]
        },
        ...(reply && session === source
          ? [
              {
                sessionId: session.id,
                id: session.id + ':segment:1',
                turnId: 'native-turn',
                index: 1,
                runId: null,
                status: 'RUNNING',
                items: [
                  {
                    sessionId: session.id,
                    id: 'pending',
                    kind: 'assistant_message',
                    status: 'IN_PROGRESS',
                    payload: { text: 'Still writing', format: 'markdown' }
                  }
                ]
              }
            ]
          : [])
      ]);
      return fulfillMockSessionWatch(page, route, session, { ...payload, session });
    });
    await page.route('**/api/agent-sessions/session-1/rewind', (route) => {
      posts += 1;
      body = route.request().postDataJSON();
      return json(route, { session: branch });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.locator('.session-link', { hasText: 'Source conversation' }).click();
    const composer = page.getByRole('textbox', { name: '输入消息' });
    await composer.fill('Unsent source draft');
    if (outcome === 'running-mobile') await page.setViewportSize({ width: 390, height: 850 });
    const asideInput = page.locator('.workspace-aside').getByRole('textbox', { name: '输入消息' });
    if (outcome === 'running-draft') {
      const row = page.locator('.conversation-sidebar [data-session-id="session-1"]');
      await row.hover();
      await row.locator('.session-more-button').click();
      await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
      await expect(page.locator('.workspace-aside')).toContainText('Original user text');
      await asideInput.fill('Keep this Aside draft');
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (text: string) => {
              document.body.dataset.copied = text;
            }
          }
        });
      });
    }
    if (reply) {
      const action = '从此回复之后创建会话分支';
      await expect(page.getByText('Still writing', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: action })).toHaveCount(1);
      await page
        .locator('.conversation-item.assistant_message', { hasText: 'Finished step' })
        .getByRole('button', { name: action })
        .click();
      await expect(page.locator('.mar-message-box')).toContainText('不包含之后的内容');
    } else
      await page
        .locator('.conversation-item.user_message', { hasText: 'Original user text' })
        .first()
        .getByRole('button', { name: '从此消息之前创建会话分支' })
        .click();
    const confirmation = page.locator('.mar-message-box');
    await expect(confirmation.getByRole('button', { name: '创建分支', exact: true })).toHaveClass(
      /mar-ui-button--primary/
    );
    await expect(confirmation.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
    await expect(
      confirmation.locator('.mar-ui-dialog__close [data-mar-icon="close"]')
    ).toBeVisible();
    await page
      .locator('.mar-message-box')
      .getByRole('button', { name: '创建分支', exact: true })
      .click();
    if (outcome === 'running-draft') {
      await expect(page.locator('.workspace-aside')).toContainText('Branch history');
      await expect(asideInput).toHaveValue('Keep this Aside draft');
      await expect(page.locator('.mar-message--success')).toContainText('已保留侧栏草稿');
      await expect(confirmation).toHaveCount(0);
      const copy = page
        .locator('.conversation-item.user_message', { hasText: 'Original user text' })
        .getByRole('button', { name: /^复制.*消息$/u });
      await copy.click();
      await expect(page.locator('body')).toHaveAttribute('data-copied', 'Original user text');
      await expect(asideInput).toHaveValue('Keep this Aside draft');
      await expect(composer.first()).toHaveValue('Unsent source draft');
    } else if (outcome === 'success' || running) {
      await expect(page.locator('.mar-message--success [data-mar-icon="success"]')).toBeVisible();
      await expect(
        page.locator('.conversation-item.user_message', { hasText: 'Branch history' })
      ).toBeVisible();
      const target =
        outcome === 'running' || reply
          ? page.locator('.workspace-aside').getByRole('textbox', { name: '输入消息' })
          : composer;
      await expect(target).toHaveValue(outcome === 'running' || reply ? '' : 'Unsent source draft');
      if (outcome === 'running')
        await expect(
          page
            .locator('.conversation-panel')
            .filter({ hasText: 'Original user text' })
            .getByRole('textbox', { name: '输入消息' })
        ).toHaveValue('Unsent source draft');
    } else {
      await expect(page.getByText(/会话分支已创建，但无法打开/)).toBeVisible();
      await expect(page.locator('.mar-message--error [data-mar-icon="error"]')).toBeVisible();
      await expect(page.locator('.session-link', { hasText: 'Source conversation' })).toHaveClass(
        /selected/
      );
      await expect(
        page.locator('.conversation-item.user_message', { hasText: 'Original user text' })
      ).toBeVisible();
      await expect(composer).toHaveValue('Unsent source draft');
      await expect(page.locator('.session-link', { hasText: 'New branch' })).toBeVisible();
    }
    if (running) await expect(page.getByText('已从原会话创建分支', { exact: true })).toBeVisible();
    expect(posts).toBe(1);
    expect(body).toEqual({
      nodeId: 'node-1',
      turnId: 'native-turn',
      position: reply ? 'AFTER' : 'BEFORE',
      boundary: reply ? 'reply:native-turn:one' : running ? 'before:native-turn' : null
    });
  });
}
for (const operation of ['rewind', 'rollback'] as const) {
  for (const outcome of ['success', 'failure', 'watch-failure'] as const) {
    if (operation === 'rewind' && outcome === 'watch-failure') continue;
    test(`Late ${operation} ${outcome} preserves the newly selected conversation and draft`, async ({
      page
    }) => {
      await mockConsoleApi(
        page,
        'MANAGED',
        ['history.read', 'turn.start'],
        [],
        'GIT_WORKSPACE',
        true,
        'IDLE'
      );
      const source = {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'native-source',
        nativeControl: 'MAR_MANAGED',
        runnerTitle: 'Source conversation',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] },
        runtime: { level: 'MANAGED', capabilities: ['session.rollback'], reasonCode: null }
      };
      const target = {
        ...source,
        id: 'session-2',
        externalSessionId: 'native-target',
        runnerTitle: 'Target conversation'
      };
      const branch = {
        ...source,
        id: 'session-3',
        externalSessionId: 'native-branch',
        runnerTitle: 'New branch'
      };
      await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
        json(route, { sessions: [source, target], nextCursor: null })
      );
      await page.route(/\/api\/agent-sessions\/session-[123]\?nodeId=node-1$/, (route) => {
        const session = route.request().url().includes('/session-2?')
          ? target
          : route.request().url().includes('/session-3?')
            ? branch
            : source;
        return json(route, { session });
      });
      await page.route(/\/api\/agent-sessions\/session-[123]\/watch(?:\?|$)/, async (route) => {
        if (route.request().method() === 'DELETE') return json(route, { unwatched: true });
        const session = route.request().url().includes('/session-2/')
          ? target
          : route.request().url().includes('/session-3/')
            ? branch
            : source;
        const payload = watchedConversation([
          {
            sessionId: session.id,
            id: `${session.id}:segment:0`,
            turnId: `${session.id}:turn`,
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            rewind: { before: null, after: `${session.id}:turn` },
            items: [
              {
                sessionId: session.id,
                id: `${session.id}:message`,
                kind: 'user_message',
                status: 'COMPLETED',
                payload: { text: session.id === source.id ? 'Source history' : 'Target history' }
              }
            ]
          }
        ]);
        await fulfillMockSessionWatch(page, route, session, { ...payload, session });
      });
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      await page.route(`**/api/agent-sessions/session-1/${operation}`, async (route) => {
        markStarted();
        await pending;
        if (outcome !== 'success')
          return json(route, { error: 'Session active.', code: 'SESSION_ACTIVE' }, 409);
        return json(route, { session: operation === 'rewind' ? branch : source });
      });
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      await page.getByRole('button', { name: '工作', exact: true }).click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
      await page.locator('.session-link', { hasText: 'Source conversation' }).click();
      const message = page.locator('.conversation-item.user_message', {
        hasText: 'Source history'
      });
      await expect(message).toBeVisible();
      const composer = page.getByRole('textbox', { name: '输入消息' });
      if (outcome === 'watch-failure') await composer.fill('Keep target draft');
      await message
        .getByRole('button', {
          name:
            operation === 'rewind'
              ? '从此消息之前创建会话分支'
              : '永久删除此用户消息及其后的对话记录'
        })
        .click();
      await page
        .locator('.mar-message-box')
        .getByRole('button', {
          name: operation === 'rewind' ? '创建分支' : '回滚',
          exact: true
        })
        .click();
      await started;
      const targetRow = page.locator('.session-row', {
        hasText: outcome === 'watch-failure' ? 'Source conversation' : 'Target conversation'
      });
      if (outcome === 'watch-failure') {
        await emitMockSessionEvent(page, 'conversation', {
          sessionId: source.id,
          runId: 'watch-run',
          item: {
            itemId: 'watch-update',
            kind: 'assistant_message',
            status: 'COMPLETED',
            segmentId: 'session-1:segment:0',
            segmentIndex: 0,
            startedAt: 1,
            completedAt: 2,
            payload: { text: 'Watch update while pending', format: 'markdown', model: null }
          }
        });
        await expect(page.getByText('Watch update while pending', { exact: true })).toBeVisible();
      } else {
        await targetRow.locator('.session-link').click();
        await expect(
          page.locator('.conversation-item.user_message', { hasText: 'Target history' })
        ).toBeVisible();
      }
      if (outcome === 'watch-failure') {
        await expect(composer).not.toBeEditable();
        await expect(composer).toHaveValue('Keep target draft');
      } else {
        await expect(composer).toBeEditable();
        await composer.fill('Keep target draft');
      }
      await targetRow.hover();
      const response = page.waitForResponse((response) =>
        response.url().endsWith(`/session-1/${operation}`)
      );
      release();
      await response;
      if (outcome === 'failure')
        await expect(page.locator('.mar-message--error [data-mar-icon="error"]')).toBeVisible();
      await expect(targetRow.locator('.session-more-button')).toBeEnabled();
      await expect(targetRow.locator('.session-link')).toHaveClass(/selected/u);
      if (outcome === 'watch-failure') {
        await expect(page.getByText('Watch update while pending', { exact: true })).toBeVisible();
      } else {
        await expect(
          page.locator('.conversation-item.user_message', { hasText: 'Target history' })
        ).toBeVisible();
        await expect(
          page.locator('.conversation-item.user_message', { hasText: 'Source history' })
        ).toHaveCount(0);
      }
      await expect(composer).toHaveValue('Keep target draft');
    });
  }
}
test('Admin workspaces render replies, plans, and streaming updates as safe Markdown', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  const previewPaths: string[] = [];
  const previewContentPaths: string[] = [];
  const content = '第一行\n第二行\n第三行\n目标行';
  const relay = await mockWorkspaceFileRelay(page.context(), 'node-1', 'workspace-1', (path) => {
    previewPaths.push(path);
    return Buffer.from(content);
  });
  const previewRoute = (route: Route) => {
    const requestUrl = new URL(route.request().url());
    const path = requestUrl.searchParams.get('path') ?? '';
    previewPaths.push(path);
    return json(route, {
      file: {
        path,
        encoding: 'utf-8',
        size: Buffer.byteLength(content),
        content,
        truncated: false,
        nextOffset: null
      }
    });
  };
  await page.context().route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, previewRoute);
  await page
    .context()
    .route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'UNAVAILABLE' } })
    );
  await page.context().route(/\/api\/workspaces\/workspace-1\/files\/content\?/, (route) => {
    const requestUrl = new URL(route.request().url());
    previewContentPaths.push(requestUrl.searchParams.get('path') ?? '');
    return route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      )
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, {
      branch: 'develop',
      changes: [
        { path: 'src/main.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
      ],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          branch: 'develop',
          changes: [
            { path: 'src/main.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
          ]
        }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes\/diff(?:\?.*)?$/, (route) =>
    json(route, {
      diff: {
        path: 'src/main.ts',
        binary: false,
        truncated: false,
        text: 'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old\n+new\n'
      }
    })
  );
  let watchReads = 0;
  await page.route('**/api/agent-sessions/session-1/watch*', (route) => {
    watchReads += 1;
    const content = [
      '# 流式完成的回复',
      '',
      '- 普通列表',
      '- [x] 已完成任务',
      '- [ ] 待处理任务',
      '',
      '| 文件 | 状态 |',
      '| --- | --- |',
      '| `src/App.vue` | 已更新 |',
      '',
      '[外部文档](https://example.com/docs)',
      '[打开源文件](src/main.ts)',
      '[带行号的源文件](src/main.ts:4)',
      '[绝对安全文件](/project/src/main.ts)',
      '[越界文件](../secret.txt)',
      `[节点允许目录文件](${new URL(route.request().url()).origin}${syntheticAbsoluteFile}:2640)`,
      '![工作区截图](/project/assets/chart.png)',
      '![相对路径截图](assets/chart.png)',
      '![临时截图](/tmp/capture.png)',
      '![物模型缓存提示截图](sandbox:/tmp/thing-model-cache-tip.png)',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '<img src=x onerror="window.__markdownXss = true">',
      '[危险链接](javascript:window.__markdownXss = true)'
    ].join('\n');
    return fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'turn-markdown:segment:0',
          turnId: 'turn-markdown',
          index: 0,
          runId: 'run-1',
          status: 'RUNNING',
          items: [
            {
              id: 'user-message-copy',
              kind: 'user_message',
              status: 'COMPLETED',
              startedAt: Date.UTC(2026, 7, 24, 2, 30),
              completedAt: Date.UTC(2026, 7, 24, 2, 30),
              payload: { text: '请复制这条用户消息' }
            },
            {
              id: 'assistant-markdown',
              kind: 'assistant_message',
              status: 'IN_PROGRESS',
              startedAt: Date.UTC(2026, 7, 24, 2, 31),
              completedAt: null,
              payload: { text: content }
            },
            {
              id: 'file-change-absolute',
              kind: 'file_change',
              status: 'COMPLETED',
              payload: {
                changes: [
                  {
                    path: '/project/src/main.ts',
                    change: 'MODIFIED',
                    additions: null,
                    deletions: null,
                    diffAvailable: true
                  }
                ]
              }
            },
            {
              id: 'plan-markdown',
              kind: 'plan',
              status: 'COMPLETED',
              payload: {
                explanation: '## 实施计划\n\n> 先校验再实施。',
                steps: [
                  { id: 'step-1', text: '### 检查\n\n- [x] 阅读现状', status: 'COMPLETED' },
                  {
                    id: 'step-2',
                    text: '### 实现\n\n使用 `AgentMarkdown`。',
                    status: 'PENDING'
                  }
                ]
              }
            }
          ]
        }
      ])
    );
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          Object.defineProperty(window, '__copiedConversationText', {
            configurable: true,
            value: text,
            writable: true
          });
        }
      }
    });
  });

  const assistantMarkdown = page.locator('.conversation-item.assistant_message .agent-markdown');
  const copyUserMessage = page.getByRole('button', { name: '复制你消息' });
  const copyAgentMessage = page.getByRole('button', { name: '复制Agent消息' });
  await expect(copyUserMessage).toHaveCount(1);
  await expect(copyAgentMessage).toHaveCount(1);
  await expect(copyUserMessage).toBeVisible();
  await expect(copyAgentMessage).toBeVisible();
  await expect(page.locator('.conversation-message-time')).toHaveCount(2);
  await expect(page.locator('.conversation-message-time').nth(0)).toHaveAttribute(
    'datetime',
    '2026-08-24T02:30:00.000Z'
  );
  await expect(page.locator('.conversation-message-time').nth(1)).toHaveAttribute(
    'datetime',
    '2026-08-24T02:31:00.000Z'
  );
  await expect(page.locator('.conversation-message-time').nth(0)).toHaveText(
    /^2026-08-24 \d{2}:\d{2}:\d{2}$/u
  );
  const userActionLayout = await page
    .locator('.conversation-item.user_message')
    .evaluate((item) => {
      const content = item.querySelector('.conversation-message')?.getBoundingClientRect();
      const actions = item.querySelector('.conversation-message-actions')?.getBoundingClientRect();
      return { contentBottom: content?.bottom ?? 0, actionsTop: actions?.top ?? 0 };
    });
  expect(userActionLayout.actionsTop).toBeGreaterThanOrEqual(userActionLayout.contentBottom);
  await copyUserMessage.click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { __copiedConversationText?: string }).__copiedConversationText
      )
    )
    .toBe('请复制这条用户消息');
  await expect(page.getByText('消息已复制。', { exact: true })).toHaveCount(0);
  await expect(assistantMarkdown.locator('h1')).toHaveText('流式完成的回复');
  await expect(assistantMarkdown.locator('ul')).toContainText('已完成任务');
  await expect(assistantMarkdown.locator('.task-list-item input')).toHaveCount(2);
  await expect(assistantMarkdown.locator('table')).toContainText('src/App.vue');
  await expect(assistantMarkdown.locator('pre code')).toContainText('const answer = 42;');
  const link = assistantMarkdown.locator('a[href="https://example.com/docs"]');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const fileLink = assistantMarkdown.locator('a[data-workspace-file="src/main.ts"]');
  await expect(fileLink).toHaveCount(3);
  const lineFileLink = assistantMarkdown.locator(
    'a[data-workspace-file="src/main.ts"][data-workspace-line="4"]'
  );
  await expect(lineFileLink).toHaveCount(1);
  await expect(assistantMarkdown.locator('a[data-workspace-file="../secret.txt"]')).toHaveCount(0);
  const externalFileLink = assistantMarkdown.locator(
    `a[data-workspace-file="${syntheticAbsoluteFile}"]`
  );
  await expect(externalFileLink).toHaveCount(1);
  await expect(externalFileLink).toHaveAttribute('data-workspace-line', '2640');
  const markdownImages = assistantMarkdown.locator('img');
  await expect(markdownImages).toHaveCount(4);
  for (const [name, path] of [
    ['工作区截图', 'assets/chart.png'],
    ['相对路径截图', 'assets/chart.png'],
    ['临时截图', '/tmp/capture.png'],
    ['物模型缓存提示截图', '/tmp/thing-model-cache-tip.png']
  ] as const) {
    const image = assistantMarkdown.getByRole('img', { name });
    await expect(image).toHaveAttribute('src', /\/api\/workspaces\/workspace-1\/files\/content\?/u);
    await image.scrollIntoViewIfNeeded();
    await expect
      .poll(
        () =>
          image.evaluate((element: HTMLImageElement) => ({
            width: element.naturalWidth,
            loaded: element.complete
          })),
        { message: name }
      )
      .toEqual({ width: 1, loaded: true });
    const src = await image.getAttribute('src');
    if (src === null) throw new Error('Image source is missing.');
    expect(new URL(src, page.url()).searchParams.get('path')).toBe(path);
  }
  await expect
    .poll(() => previewContentPaths)
    .toEqual(
      expect.arrayContaining([
        'assets/chart.png',
        '/tmp/capture.png',
        '/tmp/thing-model-cache-tip.png'
      ])
    );
  await expect(assistantMarkdown.locator('[src^="sandbox:"]')).toHaveCount(0);
  await lineFileLink.click();
  await expect(page.getByRole('dialog', { name: 'src/main.ts 文件预览' })).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  const popupPromise = page.waitForEvent('popup');
  await fileLink.first().click({ modifiers: ['Control'] });
  const filePopup = await popupPromise;
  await filePopup.waitForURL(/standaloneFile=1/);
  await expect(filePopup.getByRole('heading', { name: 'main.ts', exact: true })).toBeVisible();
  await expect(filePopup.locator('.workspace-file-tab-panel')).toContainText('第一行');
  expect(relay().descriptors.map(({ resource }) => resource.path)).toContain('src/main.ts');
  await expect(filePopup.getByRole('button', { name: '关闭预览' })).toHaveCount(0);
  const filePopupClosed = filePopup.waitForEvent('close');
  await filePopup
    .getByRole('button', { name: '关闭文件窗口', exact: true })
    .click()
    .catch((error: unknown) => {
      if (!filePopup.isClosed()) throw error;
    });
  await filePopupClosed;
  await page.locator('.conversation-file-change-details > summary').click();
  await page.getByRole('button', { name: '打开当前文件：/project/src/main.ts' }).click();
  await expect(page.getByRole('dialog', { name: 'src/main.ts 文件预览' })).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await externalFileLink.click();
  await expect.poll(() => previewPaths).toContain(syntheticAbsoluteFile);
  await expect(
    page.getByRole('dialog', {
      name: `${syntheticAbsoluteFile} 文件预览`
    })
  ).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(assistantMarkdown.locator('[onerror]')).toHaveCount(0);
  await expect(assistantMarkdown.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(page.locator('.agent-markdown h2')).toHaveText('实施计划');
  await expect(page.locator('.plan-step-list')).toContainText('阅读现状');
  await expect(page.locator('.plan-step-list code')).toContainText('AgentMarkdown');
  expect(watchReads).toBe(1);
  expect(
    await page.evaluate(() => (window as unknown as { __markdownXss?: boolean }).__markdownXss)
  ).toBeUndefined();
});
