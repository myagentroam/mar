import { watchedConversation } from './support/web-conversation-fixture.js';
import { expect, test } from '@playwright/test';
import type { AgentEvent } from '../../mar-agent/src/index.js';
import { MarAgentConversationNormalizer } from '../../mar-node/src/runner/mar-agent/conversation-normalizer.js';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi
} from './support/web-console-api.js';

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Read projections aggregate within a work process with accessible details (${locale})`, async ({
    page
  }, testInfo) => {
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const normalizer = new MarAgentConversationNormalizer();
    const reads = ['src/first.ts', '目录/second.ts'].map((path, index) => {
      const base = {
        eventId: `event-${index}`,
        sequence: index,
        timestamp: '2026-10-23T00:00:00.000Z',
        sessionId: 'session-1',
        executionId: 'execution',
        turnId: 'read-turn',
        callId: `read-${index}`,
        toolName: 'read',
        parentCallId: 'cell'
      };
      normalizer.normalize({
        ...base,
        type: 'tool.started',
        input: {
          reads:
            index === 0
              ? [
                  { path, offset: 1, limit: 20 },
                  { path, offset: 90, limit: 10 },
                  { path: 'test/first.ts' }
                ]
              : [{ path }]
        }
      } as AgentEvent);
      const [result] = normalizer.normalize({
        ...base,
        type: 'tool.completed',
        summary: `Content for ${path}`
      } as AgentEvent);
      return {
        id: result!.itemId,
        kind: result!.kind,
        status: result!.status,
        payload: result!.payload
      };
    });
    const items = [
      {
        id: 'thinking-a',
        kind: 'reasoning',
        status: 'COMPLETED',
        payload: { representation: 'visible_thinking', sections: [{ text: 'Inspect files' }] }
      },
      reads[0]!,
      {
        id: 'skill-a',
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: {
          toolName: 'skill',
          toolPresentation: { kind: 'SKILL', name: 'first-skill' }
        }
      },
      {
        id: 'command-a',
        kind: 'command_execution',
        status: 'COMPLETED',
        parentItemId: null,
        payload: {
          command:
            'node -e "console.log(\'Long command preview with enough arguments to wrap across several lines on a mobile viewport without returning to the disclosure arrow\')"',
          outputPreview: 'first',
          durationMs: 1500
        }
      },
      reads[1]!,
      {
        id: 'skill-b',
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: {
          toolName: 'skill',
          toolPresentation: { kind: 'SKILL', name: 'second-skill' }
        }
      },
      {
        id: 'thinking-b',
        kind: 'reasoning',
        status: 'COMPLETED',
        payload: { representation: 'visible_thinking', sections: [{ text: 'Verify files' }] }
      },
      {
        id: 'command-b',
        kind: 'command_execution',
        status: 'FAILED',
        payload: { command: 'echo second', outputPreview: 'second', exitCode: 1 }
      }
    ].map((item, index) => ({
      ...item,
      startedAt: 1000 + index * 1000,
      completedAt: 1500 + index * 1000,
      processGroup: { id: 'read-process', ...(index === 0 ? { isStart: true } : {}) }
    }));
    await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
      fulfillMockSessionWatch(
        page,
        route,
        { id: 'session-1', workspaceId: 'workspace-1' },
        watchedConversation([
          {
            id: 'read-turn:segment:0',
            turnId: 'read-turn',
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            items: items.filter((item) => item.id !== reads[1]!.id)
          }
        ])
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
    const process = page.locator('.conversation-process.is-group');
    await expect(process.locator('.process-heading')).toContainText(
      locale === 'zh-CN' ? '已完成' : 'Completed'
    );
    await expect(process.locator('.process-heading')).not.toContainText(
      locale === 'zh-CN' ? '查看记录' : 'View details'
    );
    await process.locator('.process-heading').click();
    await expect(process.locator('.reasoning-group')).toHaveCount(1);
    await expect(process.locator('.command-group')).toHaveCount(1);
    const skill = process.locator('[data-tool-presentation="SKILL"]');
    await expect(skill).toHaveCount(1);
    await expect(skill.locator('summary > .conversation-record-preview')).toHaveText(
      locale === 'zh-CN' ? 'first-skill、second-skill' : 'first-skill, second-skill'
    );
    await skill.locator('> summary').click();
    await expect(skill.locator('.skill-detail .tool-detail-heading')).toHaveText([
      'first-skill',
      'second-skill'
    ]);
    await expect(skill.locator('details')).toHaveCount(0);
    await expect(process.locator('.process-activity + .process-duration')).toHaveText(
      locale === 'zh-CN' ? '· 耗时 7s' : '· Duration 7s'
    );
    await process.locator('.command-group > details > summary').click();
    const command = process.locator('.conversation-command-detail').first();
    await expect(command.locator('summary > strong')).toHaveCount(0);
    await expect(command.locator('summary .conversation-record-icon')).toHaveCount(0);
    await expect(command.locator('.conversation-command-preview')).toContainText('node -e');
    await expect(
      command.locator('.conversation-command-status + .conversation-step-duration')
    ).toContainText('1');
    await expect(command.locator('summary')).toHaveCSS('list-style-type', 'none');
    await expect(process.locator('.process-activity')).toHaveCSS(
      'font-size',
      await command.locator('summary').evaluate((el) => getComputedStyle(el).fontSize)
    );
    await expect(command.locator('summary > .mar-disclosure-icon')).toBeVisible();
    const read = process.locator('[data-tool-presentation="READ"]');
    await expect(read).toHaveCount(1);
    await expect(read.locator(':scope > summary')).toContainText(
      locale === 'zh-CN' ? '2 个文件' : '2 files'
    );
    await expect(read).not.toHaveAttribute('open', '');
    await expect(read.locator('.conversation-tool-detail')).toHaveCount(0);
    await expect(process.locator('.process-content > article').last()).toHaveClass(/command-group/);
    await read.evaluate((element) => {
      element.setAttribute('data-stable-group', 'initial');
    });
    await read.locator(':scope > summary').click();
    const fileRows = read.locator('.conversation-tool-detail');
    const firstFile = fileRows.first();
    const firstDetail = firstFile.locator('.tool-detail');
    await expect(fileRows.locator('.conversation-read-path')).toHaveText([
      'src/first.ts',
      'test/first.ts'
    ]);
    await firstFile.locator('> summary').click();
    await expect(firstDetail).toContainText('Content for src/first.ts');
    await emitMockSessionEvent(page, 'conversation', {
      sessionId: 'session-1',
      turn: {
        id: 'read-turn',
        sessionId: 'session-1',
        runId: null,
        status: 'SUCCEEDED',
        items: []
      },
      segments: (
        watchedConversation([
          {
            id: 'read-turn:segment:0',
            turnId: 'read-turn',
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            items
          }
        ]).conversation as { segments: Record<string, unknown>[] }
      ).segments
    });
    await expect(read).toHaveAttribute('open', '');
    await expect(read).toHaveAttribute('data-stable-group', 'initial');
    await expect(firstDetail).toContainText('Content for src/first.ts');
    await expect(read.locator(':scope > summary > strong')).toHaveText(
      locale === 'zh-CN' ? '读取文件' : 'Read'
    );
    await expect(read.locator(':scope > summary')).toContainText(
      locale === 'zh-CN' ? '3 个文件' : '3 files'
    );
    await expect(process.locator('.command-group > details > summary')).not.toContainText(
      locale === 'zh-CN' ? '失败' : 'Failed'
    );
    await expect(process.locator('.conversation-command-status').last()).toHaveText(
      locale === 'zh-CN' ? '失败' : 'Failed'
    );
    await read.locator(':scope > summary').focus();
    await page.keyboard.press('Enter');
    await expect(read).not.toHaveAttribute('open', '');
    await emitMockSessionEvent(page, 'conversation', {
      sessionId: 'session-1',
      turn: {
        id: 'read-turn',
        sessionId: 'session-1',
        runId: null,
        status: 'SUCCEEDED',
        items: []
      },
      segments: (
        watchedConversation([
          {
            id: 'read-turn:segment:0',
            turnId: 'read-turn',
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            items: [
              ...items,
              {
                ...reads[1],
                id: 'read-third',
                startedAt: 9000,
                completedAt: 10000,
                processGroup: { id: 'read-process' }
              }
            ]
          }
        ]).conversation as { segments: Record<string, unknown>[] }
      ).segments
    });
    await expect(read.locator(':scope > summary')).toContainText(
      locale === 'zh-CN' ? '4 个文件' : '4 files'
    );
    await expect(
      process.locator('.process-content > article').last().locator(':scope > details')
    ).toHaveAttribute('data-tool-presentation', 'READ');
    await expect(read).toHaveAttribute('data-stable-group', 'initial');
    await expect(read).not.toHaveAttribute('open', '');
    await page.keyboard.press('Enter');
    await expect(read).toHaveAttribute('open', '');
    const paths = ['src/first.ts', 'test/first.ts', '目录/second.ts', '目录/second.ts'];
    await expect(fileRows.locator('.conversation-read-path')).toHaveText(paths);
    await expect(fileRows.locator('> summary > strong')).toHaveCount(0);
    await expect(firstFile).not.toHaveAttribute('open', '');
    await firstFile.locator('> summary').click();
    await expect(firstDetail).toContainText('test/first.ts');
    await expect(firstDetail).toContainText('"offset":90');
    await expect(firstDetail).toContainText('Content for src/first.ts');
    await expect(skill).toHaveAttribute('open', '');
    const heading = process.locator('.process-heading');
    await heading.click();
    await expect(process.locator('.process-content')).toHaveCount(0);
    await heading.click();
    await expect(skill).not.toHaveAttribute('open', '');
    await expect(skill.locator('.skill-detail')).toHaveCount(0);
    const reopenGroups = async () => {
      await expect(read).not.toHaveAttribute('open', '');
      await expect(fileRows).toHaveCount(0);
      await read.locator('> summary').click();
      await expect(fileRows.locator('.conversation-read-path')).toHaveText(paths);
      await expect(firstFile).not.toHaveAttribute('open', '');
      await firstFile.locator('> summary').click();
      await expect(firstDetail).toContainText('Content for src/first.ts');
      await process.locator('.command-group > details > summary').click();
    };
    await reopenGroups();
    // Reopen before the leave transition finishes: do not duplicate or lose the subtree.
    await process.locator('.process-heading').evaluate(async (heading) => {
      for (let index = 0; index < 4; index += 1) {
        (heading as HTMLButtonElement).click();
        await new Promise(requestAnimationFrame);
      }
    });
    await expect(process.locator('.process-content')).toHaveCount(1);
    await reopenGroups();
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const dark of [false, true]) {
        await page.evaluate((enabled) => {
          document.documentElement.classList.toggle('dark', enabled);
          if (enabled) document.documentElement.dataset.theme = 'dark';
          else delete document.documentElement.dataset.theme;
        }, dark);
        const icon = read.locator(':scope > summary .conversation-record-icon');
        await expect(icon).toBeVisible();
        await expect(read).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(read.locator(':scope > summary')).toHaveCSS('display', 'flex');
        const headingLayout = await process
          .locator('.conversation-record-heading')
          .evaluateAll((elements) =>
            elements.map((element) => ({
              titleLeft: element.querySelector('strong')!.getBoundingClientRect().left,
              iconLeft: element.querySelector('.conversation-record-icon')!.getBoundingClientRect()
                .left,
              titleCenter:
                element.querySelector('strong')!.getBoundingClientRect().top +
                element.querySelector('strong')!.getBoundingClientRect().height / 2,
              iconCenter:
                element.querySelector('.conversation-record-icon')!.getBoundingClientRect().top +
                element.querySelector('.conversation-record-icon')!.getBoundingClientRect().height /
                  2,
              alignment: getComputedStyle(element).alignItems,
              width: element.clientWidth,
              contentWidth: element.scrollWidth
            }))
          );
        for (const heading of headingLayout) {
          expect(Math.abs(heading.titleLeft - headingLayout[0]!.titleLeft)).toBeLessThan(1);
          expect(Math.abs(heading.iconLeft - headingLayout[0]!.iconLeft)).toBeLessThan(1);
          expect(Math.abs(heading.iconCenter - heading.titleCenter)).toBeLessThan(1);
          expect(heading.alignment).toBe('center');
          expect(heading.contentWidth).toBeLessThanOrEqual(heading.width + 1);
        }
        if ((await command.getAttribute('open')) === null) {
          await expect(command.locator('.conversation-command-preview')).toHaveCSS(
            'white-space',
            'nowrap'
          );
          await command.locator('summary').click();
        }
        await expect(command.locator('.tool-detail pre')).toBeVisible();
        await expect
          .poll(() => command.evaluate((element) => element.getAnimations().length))
          .toBe(0);
        const commandLayout = await process.locator('.command-group').evaluate((group) => {
          const parent = group.querySelector(':scope > details > summary')!;
          const summary = group.querySelector('.conversation-command-detail > summary')!;
          const preview = summary.querySelector('.conversation-command-preview')!;
          const range = document.createRange();
          range.selectNodeContents(preview);
          return {
            indent: summary.getBoundingClientRect().left - parent.getBoundingClientRect().left,
            parentGrid: getComputedStyle(parent).gridTemplateColumns,
            childGrid: getComputedStyle(summary).gridTemplateColumns,
            childAlignment: getComputedStyle(summary).alignItems,
            parentHeight: parent.getBoundingClientRect().height,
            childHeight: summary.getBoundingClientRect().height,
            parentPadding: getComputedStyle(parent).padding,
            childPadding: getComputedStyle(summary).padding,
            childMargin: getComputedStyle(summary.parentElement!).marginLeft,
            textLeft: preview.getBoundingClientRect().left,
            textRects: Array.from(range.getClientRects(), (rect) => ({
              left: rect.left,
              top: rect.top
            }))
          };
        });
        const indentStep = await page.evaluate(
          () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 2
        );
        expect(commandLayout.indent, JSON.stringify(commandLayout)).toBeCloseTo(indentStep, 1);
        expect(commandLayout.textRects.length).toBeGreaterThan(0);
        await expect(command.locator('.conversation-command-preview')).toHaveCSS(
          'white-space',
          'nowrap'
        );
        expect(commandLayout.childAlignment).toBe('center');
        expect(commandLayout.childHeight).toBeCloseTo(commandLayout.parentHeight, 1);
        expect(commandLayout.childPadding).toBe(commandLayout.parentPadding);
        for (const rect of commandLayout.textRects) {
          expect(Math.abs(rect.top - commandLayout.textRects[0]!.top)).toBeLessThanOrEqual(1);
          expect(rect.left).toBeGreaterThanOrEqual(commandLayout.textLeft - 1);
        }
        await expect(icon).toHaveAttribute('fill', 'none');
        await expect(icon).toHaveAttribute('aria-hidden', 'true');
        if ((await command.getAttribute('open')) === null) await command.locator('summary').click();
        await expect(command.locator('.tool-detail pre')).toContainText('first');
        const output = await command.locator('.tool-detail pre').boundingBox();
        const preview = await command.locator('.conversation-command-preview').boundingBox();
        const commandBounds = await command.boundingBox();
        expect(Math.abs(output!.x - preview!.x)).toBeLessThan(3);
        expect(output!.x + output!.width).toBeLessThanOrEqual(
          commandBounds!.x + commandBounds!.width
        );
        await expect(command.locator('.tool-detail pre')).toHaveCSS(
          'font-family',
          await command
            .locator('.conversation-command-preview')
            .evaluate((el) => getComputedStyle(el).fontFamily)
        );
        expect(await process.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await process.screenshot({
          path: testInfo.outputPath(`read-${locale}-${width}-${dark ? 'dark' : 'light'}.png`),
          animations: 'disabled'
        });
      }
    }
  });
}
test('Live Code Mode shows action text and suppresses only matching group previews', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const run = {
    id: 'run-code',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    status: 'RUNNING',
    recoveryState: 'ACTIVE',
    clientMessageId: 'message-code',
    startedAt: Date.now()
  };
  const base = {
    eventId: 'event',
    sequence: 1,
    timestamp: new Date().toISOString(),
    sessionId: 'session-1',
    executionId: 'exec',
    turnId: 'turn-code'
  };
  const normalizer = new MarAgentConversationNormalizer();
  const [thought] = normalizer.normalize({
    ...base,
    type: 'reasoning.completed',
    itemId: 'reason',
    text: 'Read files',
    representation: 'summary',
    activityMode: true
  });
  const records = new Map<string, NonNullable<typeof thought>>();
  const snapshot = (event?: AgentEvent) => {
    if (event) for (const item of normalizer.normalize(event)) records.set(item.itemId, item);
    return watchedConversation([
      {
        id: 'turn-code:segment:0',
        turnId: base.turnId,
        index: 0,
        runId: run.id,
        status: 'RUNNING',
        items: [thought!, ...records.values()].map((item, index) => ({
          id: item.itemId,
          kind: item.kind,
          payload: item.payload,
          status: item.status,
          processGroup: { id: 'activity', isStart: index === 0 }
        }))
      }
    ]);
  };
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      { ...snapshot(), runs: [run] }
    )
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
  const process = page.locator('[data-process-id="activity"]');
  const line = process.locator('.process-summary');
  const row = process.locator('.reasoning-subtitle');
  await expect(row).toHaveText('Read files');
  await expect(line).toHaveCount(0);
  const update = async (event: AgentEvent) =>
    emitMockSessionEvent(page, 'conversation', {
      sessionId: 'session-1',
      turn: {
        id: base.turnId,
        sessionId: 'session-1',
        runId: run.id,
        status: 'RUNNING',
        items: []
      },
      segments: (snapshot(event).conversation as { segments: unknown[] }).segments
    });
  const reasoningHeading = process.locator('.reasoning-group > details > summary');
  const initialHeight = await reasoningHeading.evaluate(
    (element) => element.getBoundingClientRect().height
  );
  const checkPreviews = async (activity: string | null) => {
    if (activity) await expect(line).toHaveText(activity);
    else await expect(line).toHaveCount(0);
    if (activity === 'Read files') await expect(row).toHaveCount(0);
    else await expect(row).toHaveText('Read files');
    await expect(process.locator('.command-group .conversation-group-preview')).toHaveText(
      activity ? '' : 'observe.text(42)'
    );
    expect(
      await reasoningHeading.evaluate((element) => element.getBoundingClientRect().height)
    ).toBe(initialHeight);
  };
  const steps = ['Read files', 'Check <b>files</b>', null, 'Run tests', 'Check results'];
  for (const [index, activity] of steps.entries()) {
    const call = {
      ...base,
      toolName: 'run_code',
      callId: 'step-' + index,
      sequence: 2 + index * 2
    };
    await update({ ...call, type: 'tool.started', input: { activity, code: 'observe.text(42)' } });
    await checkPreviews(activity);
    await update({
      ...call,
      sequence: call.sequence + 1,
      type: 'tool.completed',
      summary: 'done',
      truncated: false
    });
    await checkPreviews(activity);
  }
  const waiter = { ...base, toolName: 'run_code_wait', callId: 'wait-first', sequence: 12 };
  await update({ ...waiter, type: 'tool.started', input: { cellId: 'c_first' } });
  await update({
    ...waiter,
    type: 'tool.updated',
    sequence: 13,
    data: {
      executionSource: {
        kind: 'CODE',
        activity: 'Read files',
        text: 'observe.text(42)',
        truncated: false
      }
    }
  });
  await expect(line).toHaveText('Check results');
  await process.locator('.conversation-record-heading').filter({ hasText: '命令' }).click();
  const titles = process.locator('.conversation-command-preview');
  const labels = [...steps.map((step) => step ?? 'observe.text(42)'), 'wait <Read files>'];
  await expect(titles).toHaveText(labels);
  await update({
    ...waiter,
    type: 'tool.completed',
    sequence: 14,
    summary: 'done',
    truncated: false
  });
  await expect(titles).toHaveText(labels);
  await expect(line).toHaveText('Check results');
  await titles.nth(4).click();
  await expect(process.locator('.conversation-command-detail').nth(4)).toContainText(
    'observe.text(42)'
  );
});
test('Work processes preserve manual disclosure, static reasoning and authoritative Run completion', async ({
  page
}, testInfo) => {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const latestSummary =
    'Inspecting selection tests and planning route candidate script execution in the workspace';
  const run = {
    id: 'run-reasoning',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    status: 'RUNNING',
    recoveryState: 'ACTIVE',
    clientMessageId: 'message-reasoning',
    startedAt: now - 10_000
  };
  const segments = (append: boolean) =>
    (
      watchedConversation([
        {
          id: 'turn-reasoning:segment:0',
          turnId: 'turn-reasoning',
          index: 0,
          runId: run.id,
          status: 'RUNNING',
          items: [
            {
              id: 'round-input',
              kind: 'user_message',
              status: 'COMPLETED',
              startedAt: now - 11_000,
              payload: { text: 'Inspect the workspace.' }
            },
            {
              id: 'reasoning-first',
              kind: 'reasoning',
              startedAt: now - 8000,
              completedAt: now - 7000,
              processGroup: { id: 'process-reading', ...(append ? { isStart: true } : {}) },
              status: 'COMPLETED',
              payload: {
                representation: 'summary',
                sections: [
                  {
                    index: 0,
                    text: `${append ? `**${latestSummary}**` : 'Inspecting patch ordering'}\nFurther reasoning detail`
                  }
                ]
              }
            },
            ...(append
              ? [
                  {
                    id: 'reasoning-second',
                    kind: 'reasoning',
                    startedAt: now - 6500,
                    completedAt: now - 6000,
                    processGroup: { id: 'process-reading' },
                    status: 'COMPLETED',
                    payload: {
                      representation: 'visible_thinking',
                      sections: [
                        { index: 0, text: 'Reviewing the current output\nFurther appended detail' }
                      ]
                    }
                  },
                  {
                    id: 'process-commentary',
                    kind: 'assistant_message',
                    status: 'COMPLETED',
                    payload: { text: 'Starting verification.' }
                  },
                  {
                    id: 'process-tool',
                    kind: 'tool_call',
                    startedAt: now - 4000,
                    completedAt: now - 2000,
                    status: 'FAILED',
                    processGroup: { id: 'process-verification', isStart: true },
                    payload: {
                      toolName: 'read',
                      input: {},
                      outputSummary: 'Verification fixture failure.'
                    }
                  }
                ]
              : [])
          ]
        }
      ]).conversation as { segments: Record<string, unknown>[] }
    ).segments;
  await page.route('**/api/agent-sessions/session-1/watch*', (route) => {
    const snapshot = watchedConversation(segments(false));
    return fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      { ...snapshot, runs: [run] }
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
  const processes = page.locator('.conversation-process.is-group');
  const heading = processes.first().locator('.process-heading');
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await expect(heading).not.toContainText('工作过程');
  await expect(heading).not.toContainText('条记录');
  await expect(processes.first().locator('.reasoning-subtitle')).toHaveCount(0);
  await expect(page.locator('.composer-working')).not.toContainText('已运行');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(
    await page
      .locator('.composer-working')
      .evaluate((el) => getComputedStyle(el, '::before').animationName)
  ).toBe('none');
  await expect(page.locator('.composer-working > i')).toHaveCSS(
    'animation-name',
    /mar-loading-ring-spin/u
  );
  await expect(page.locator('.composer-working > i')).toHaveCSS('width', '10px');
  const stroke = await page
    .locator('.composer-working > i')
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).borderTopWidth));
  // Fractional borders snap to physical pixels at the current device scale.
  expect(stroke).toBeGreaterThan(0);
  expect(stroke).toBeLessThanOrEqual(1.5);
  const indicator = heading.locator('.process-activity-indicator');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveCSS('animation-name', /mar-loading-ring-spin/u);
  await expect(indicator).toHaveAttribute('aria-hidden', 'true');
  await expect(heading.locator('.process-activity-label')).toHaveCSS('font-weight', '400');
  expect(
    await heading.locator('.process-activity-label').evaluate((element) => {
      const expected = document.createElement('span');
      expected.style.color = 'var(--mar-text-primary)';
      element.parentElement!.append(expected);
      const matches = getComputedStyle(element).color === getComputedStyle(expected).color;
      expected.remove();
      return matches;
    })
  ).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(indicator).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.composer-working > i')).toHaveCSS('animation-name', 'none');
  expect(
    await page
      .locator('.composer-working')
      .evaluate((el) => getComputedStyle(el, '::before').animationName)
  ).toBe('none');
  await expect(heading).toContainText('正在思考中');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await processes.first().screenshot({ path: testInfo.outputPath('process-active.png') });
  await expect(heading).toContainText('部分记录');
  await expect(heading.locator('.process-duration')).toHaveCount(0);
  await expect(processes.first().locator('.process-summary')).toHaveText(
    'Inspecting patch ordering'
  );
  await expect(processes.first().locator('.process-summary')).toHaveCSS('animation-name', 'none');
  // Vue timestamps the captured click before dispatching to the heading.
  // Keep the input later than listener registration even under a fixed clock.
  await page.clock.setFixedTime(now + 1);
  await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
  await expect(indicator).toBeVisible();

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.evaluate(() => {
    const events: string[] = [];
    Object.assign(window, { __entryAnimations: events });
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args: Parameters<Element['animate']>) {
      const key = this.closest('[data-entry-key]')?.getAttribute('data-entry-key');
      if (key) events.push(this.matches('[data-reply] p') ? 'prose:' + key : key);
      return animate.apply(this, args);
    };
  });
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    turn: {
      id: 'turn-reasoning',
      sessionId: 'session-1',
      runId: run.id,
      status: 'RUNNING',
      items: []
    },
    segments: segments(true)
  });
  await expect(processes).toHaveCount(2);
  const entered = await page.evaluate(
    () => (window as unknown as { __entryAnimations: string[] }).__entryAnimations
  );
  expect(entered).toContain('prose:session-1:process-commentary');
  expect(entered).not.toContain('session-1:process-commentary');
  expect(entered).not.toContain('session-1:reasoning-first');
  await expect(heading.locator('.process-duration')).toContainText('2s');
  const activeDuration = processes.last().locator('.process-duration');
  await expect(activeDuration).toContainText('4s');
  await page.clock.setFixedTime(now + 2000);
  await expect(activeDuration).toContainText('6s');
  await expect(heading.locator('.process-duration')).toContainText('2s');
  await expect(page.locator('.composer-working')).toContainText('12s');
  await expect(heading.locator('.process-activity-indicator')).toHaveCount(0);
  await expect(processes.last().locator('.process-activity-indicator')).toBeVisible();
  await expect(processes.last().locator('.process-activity-label')).toHaveText(
    '正在调用工具：read'
  );
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
  await expect(heading).not.toContainText('部分记录');
  await expect(processes.last().locator('.process-heading')).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect(processes.last().locator('.process-heading')).not.toContainText('有需关注的记录');
  await heading.click();
  const card = processes.first().locator('.conversation-item.reasoning-group');
  // Both representations share one row; its folded preview favors the public summary.
  await expect(card).toHaveCount(1);
  await expect(card.locator('.reasoning-subtitle')).toHaveText(latestSummary);
  await expect(card.locator('.reasoning-subtitle')).not.toContainText('Further appended detail');
  const desktopPreviewBounds = await card.locator('summary').evaluate((element) => ({
    clipped: element.scrollWidth > element.clientWidth,
    singleLine: getComputedStyle(element).whiteSpace === 'nowrap'
  }));
  expect(desktopPreviewBounds.clipped).toBe(false);
  expect(desktopPreviewBounds.singleLine).toBe(true);
  await card.screenshot({
    path: testInfo.outputPath('reasoning-live-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const previewBounds = await card.locator('summary').evaluate((element) => ({
    right: element.getBoundingClientRect().right,
    cardRight: element.closest('.reasoning-group')?.getBoundingClientRect().right ?? 0,
    clipped:
      element.querySelector('.reasoning-subtitle')!.scrollWidth >
      element.querySelector('.reasoning-subtitle')!.clientWidth,
    display: getComputedStyle(element).display,
    textOverflow: getComputedStyle(element.querySelector('.reasoning-subtitle')!).textOverflow
  }));
  expect(previewBounds.clipped).toBe(true);
  expect(previewBounds.right).toBeLessThanOrEqual(previewBounds.cardRight);
  expect(previewBounds.display).toBe('flex');
  expect(previewBounds.textOverflow).toBe('ellipsis');
  await expect(card.locator('.reasoning-subtitle')).toHaveText(latestSummary);
  await expect(card.locator('summary > strong')).toBeVisible();
  await expect(card.locator('summary > svg.mar-disclosure-icon')).toHaveCount(1);
  await expect(card.locator('summary > svg.conversation-record-icon')).toHaveCount(1);
  await card.screenshot({
    path: testInfo.outputPath('reasoning-live-mobile.png'),
    animations: 'disabled'
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  );
  await page.clock.setFixedTime(now + 2001);
  await card.locator('summary').click();
  await expect(card.locator('details p')).toContainText(latestSummary);
  await expect(card.locator('details p')).toContainText('Further reasoning detail');
  await expect(card.locator('details p')).toContainText('Further appended detail');
  await card.locator('summary').focus();
  await page.keyboard.press('Space');
  await expect(card.locator('details')).not.toHaveAttribute('open', '');
  await page.keyboard.press('Enter');
  await expect(card.locator('details')).toHaveAttribute('open', '');

  await emitMockSessionEvent(page, 'run', {
    run: { ...run, status: 'SUCCEEDED', completedAt: run.startedAt + 20_000 }
  });
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    turn: {
      id: 'turn-reasoning',
      sessionId: 'session-1',
      runId: run.id,
      status: 'SUCCEEDED',
      items: []
    },
    segments: segments(true).map((segment) => ({
      ...segment,
      status: 'SUCCEEDED',
      completedAt: now + 10_000
    }))
  });
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await expect(processes.last().locator('.process-heading')).toHaveAttribute(
    'aria-expanded',
    'false'
  );
  await expect(processes.last().locator('.process-heading')).not.toContainText('有需关注的记录');
  await expect(card.locator('details')).toHaveAttribute('open', '');
  await expect(page.locator('.conversation-run-duration')).toHaveText('本轮耗时 21s');
  await expect(processes.locator('.process-activity-indicator')).toHaveCount(0);
  await expect(processes.last().locator('.process-heading')).toContainText('已完成');
  await expect(activeDuration).toContainText('2s');
  await page.clock.setFixedTime(now + 5000);
  await expect(activeDuration).toContainText('2s');
  await expect(card.locator('.reasoning-progress')).toHaveCount(0);
});
test.describe('Independent tool presentation', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });
  for (const locale of ['zh-CN', 'en-US'] as const) {
    test(
      'four tool types stay independent on desktop and mobile ' + locale,
      async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
        await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
        const normalizer = new MarAgentConversationNormalizer();
        const latest = new Map<
          string,
          ReturnType<MarAgentConversationNormalizer['normalize']>[number]
        >();
        let sequence = 0;
        const accept = (payload: Record<string, unknown>) => {
          const entry = {
            eventId: `event-${++sequence}`,
            sequence,
            timestamp: '2026-10-20T15:50:00.000Z',
            sessionId: 'session-1',
            executionId: 'execution',
            turnId: 'tool-turn',
            ...payload
          } as AgentEvent;
          for (const item of normalizer.normalize(entry)) latest.set(item.itemId, item);
        };
        const calls = [
          { name: 'ordinary', input: {}, data: undefined, summary: 'Ordinary result' },
          {
            name: 'web_search',
            input: { query: 'Original query' },
            data: {
              sourceCount: 1,
              sources: [
                {
                  title: 'Original source',
                  url: 'https://example.com/source',
                  snippet: 'Original summary'
                }
              ]
            },
            summary: 'Search complete'
          },
          {
            name: 'web_fetch',
            input: { url: 'https://request.example/page', mode: 'http' },
            data: {
              url: 'https://final.example/page',
              title: 'Original page',
              mode: 'http'
            },
            summary: 'Original page body'
          },
          {
            name: 'skill',
            input: { name: 'original-skill' },
            data: { name: 'original-skill' },
            summary: 'Original skill instructions'
          },
          {
            name: 'sleep',
            input: { durationMs: 1800000 },
            data: { durationMs: 1800000, elapsedMs: 192000, wakeReason: 'subagent_message' },
            summary: 'Sleep finished'
          }
        ];
        for (const call of calls) {
          accept({
            type: 'tool.started',
            toolName: call.name,
            callId: call.name,
            input: call.input
          });
          accept({
            type: 'tool.completed',
            toolName: call.name,
            callId: call.name,
            data: call.data,
            summary: call.summary
          });
        }
        accept({
          type: 'tool.started',
          toolName: 'sleep',
          callId: 'waiting',
          input: { durationMs: 1800000 }
        });
        accept({
          type: 'sleep.started',
          callId: 'waiting',
          durationMs: 1800000,
          startedAt: '2026-10-20T15:50:00.000Z'
        });
        expect(latest.size).toBe(6);
        expect([...latest.values()].at(-1)?.payload.toolPresentation).toMatchObject({
          kind: 'SLEEP',
          startedAt: '2026-10-20T15:50:00.000Z'
        });
        const snapshot = () =>
          watchedConversation([
            {
              id: 'tool-turn:segment:0',
              turnId: 'tool-turn',
              index: 0,
              runId: null,
              status: 'RUNNING',
              items: [...latest.values()]
                .map((item) => ({
                  id: item.itemId,
                  kind: item.kind,
                  status: item.status,
                  payload: item.payload
                }))
                .concat([
                  {
                    id: 'subagent-disclosure',
                    kind: 'tool_call',
                    status: 'FAILED',
                    payload: {
                      toolName: 'agent_start',
                      subagentOperation: 'START',
                      subagentId: 'child-agent',
                      title: 'Review the complete integration and report actionable findings',
                      outputSummary: 'Original subagent failure details'
                    }
                  }
                ])
            }
          ]);
        await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
          fulfillMockSessionWatch(
            page,
            route,
            { id: 'session-1', workspaceId: 'workspace-1' },
            snapshot()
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
        const tools = page.locator('.conversation-tool-presentation');
        await expect(tools).toHaveCount(5);
        await expect(page.locator('.conversation-item.tool-group')).toHaveCount(1);
        const search = page.locator('[data-tool-presentation="WEB_SEARCH"]');
        const skill = page.locator('[data-tool-presentation="SKILL"]');
        const waiting = page.locator('[data-tool-presentation="SLEEP"]').last();
        await expect(skill.locator('summary .conversation-record-preview')).toHaveText(
          'original-skill'
        );
        const expectInlineSkill = async () => {
          const positions = await skill.locator('summary').evaluate((element) => {
            const title = element.querySelector('strong')!.getBoundingClientRect();
            const name = element.querySelector('span')!.getBoundingClientRect();
            return { titleY: title.y, nameY: name.y, titleRight: title.right, nameX: name.x };
          });
          expect(Math.abs(positions.titleY - positions.nameY)).toBeLessThan(1);
          expect(positions.nameX).toBeGreaterThan(positions.titleRight);
          await expect(skill.locator('summary .conversation-record-preview')).toHaveCSS(
            'white-space',
            'nowrap'
          );
        };
        await expectInlineSkill();
        const expectCompactTools = async () => {
          const groupMeta = page.locator(
            '.tool-group > details > summary > .conversation-group-meta'
          );
          await expect(groupMeta).toBeVisible();
          const rightInset = await groupMeta.evaluate((element) => {
            const summary = element.parentElement!;
            return (
              summary.getBoundingClientRect().right -
              element.getBoundingClientRect().right -
              Number.parseFloat(getComputedStyle(summary).paddingRight)
            );
          });
          expect(rightInset).toBeCloseTo(0, 1);
          const rows = page.locator(
            '.conversation-item > details > summary, .conversation-record-group > details > summary'
          );
          const metrics = [];
          for (const row of await rows.all()) {
            if (!(await row.isVisible())) continue;
            metrics.push(
              await row.evaluate((element) => {
                const style = getComputedStyle(element);
                const rect = element.getBoundingClientRect();
                return {
                  height: rect.height,
                  padding: style.padding,
                  radius: style.borderRadius,
                  left: rect.left,
                  right: rect.right,
                  nested: element.parentElement!.parentElement!.matches(
                    'details.conversation-record-group'
                  )
                };
              })
            );
          }
          const baseline = metrics.find((row) => !row.nested)!;
          for (const row of metrics) {
            expect(row.height).toBeCloseTo(baseline.height, 1);
            expect(row.padding).toBe(baseline.padding);
            expect(row.radius).toBe(baseline.radius);
            expect(row.right).toBeCloseTo(baseline.right, 1);
            if (row.nested) {
              expect(row.left).toBeGreaterThan(baseline.left);
              expect(row.left - baseline.left).toBeLessThanOrEqual(12);
            } else expect(row.left).toBeCloseTo(baseline.left, 1);
          }
          for (const tool of await tools.or(page.locator('.subagent-group > details')).all()) {
            const heading = tool.locator(':scope > summary');
            const status = heading.locator('.conversation-record-meta');
            await expect(status).toBeVisible();
            const layout = await heading.evaluate((element) => {
              const title = element.querySelector('strong')!.getBoundingClientRect();
              const preview = element
                .querySelector('.conversation-record-preview')!
                .getBoundingClientRect();
              const state = element
                .querySelector('.conversation-record-meta')!
                .getBoundingClientRect();
              return {
                titleY: title.y,
                previewY: preview.y,
                stateY: state.y,
                stateRight: state.right,
                right:
                  element.getBoundingClientRect().right -
                  Number.parseFloat(getComputedStyle(element).paddingRight)
              };
            });
            expect(Math.abs(layout.titleY - layout.previewY)).toBeLessThan(1);
            expect(Math.abs(layout.titleY - layout.stateY)).toBeLessThan(3);
            expect(Math.abs(layout.stateRight - layout.right)).toBeLessThan(1);
            await expect(heading.locator('.conversation-record-preview')).toHaveCSS(
              'white-space',
              'nowrap'
            );
          }
        };
        await expectCompactTools();
        const groupHeading = page.locator('.tool-group > details > summary');
        const skillHeading = skill.locator(':scope > summary');
        await groupHeading.hover();
        const groupHover = await groupHeading.evaluate(
          (element) => getComputedStyle(element).backgroundColor
        );
        await skillHeading.hover();
        await expect(skillHeading).toHaveCSS('background-color', groupHover);
        expect(groupHover).not.toBe('rgba(0, 0, 0, 0)');
        await skillHeading.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(skillHeading).toBeFocused();
        await expect(skillHeading).toHaveCSS('outline-style', 'solid');
        await expect(search.locator('summary .conversation-record-preview')).toHaveText(
          locale === 'zh-CN' ? 'Original query · 1 个来源' : 'Original query · 1 sources'
        );
        expect(
          await search
            .locator('summary .conversation-record-preview')
            .evaluate((element) => getComputedStyle(element).cssFloat)
        ).toBe('none');
        await expect(search.locator('summary')).toContainText(
          locale === 'zh-CN' ? 'Original query · 1 个来源' : 'Original query · 1 sources'
        );
        await expect(waiting.locator('summary')).toContainText(
          locale === 'zh-CN'
            ? '30 分钟 · 预计至 2026-10-21 00:20'
            : '30 min · until about 2026-10-21 00:20'
        );
        await expect(skill).not.toHaveAttribute('open');
        await expect(
          skill.getByText('Original skill instructions', { exact: false })
        ).not.toBeVisible();
        await skill.locator('summary').focus();
        await page.keyboard.press('Enter');
        await expect(skill).toHaveAttribute('open', '');
        await expect(skill.locator('p')).toContainText('Original skill instructions');
        await search.locator('summary').click();
        await expect(search.getByRole('link', { name: 'Original source' })).toHaveAttribute(
          'href',
          'https://example.com/source'
        );
        await expect(search.getByText('Original summary')).toBeVisible();
        for (const tool of await tools.or(page.locator('.subagent-group > details')).all()) {
          if (!(await tool.evaluate((element) => element.hasAttribute('open'))))
            await tool.locator(':scope > summary').click();
        }
        await expectCompactTools();
        await expect
          .poll(() =>
            tools.evaluateAll(
              (elements) => elements.flatMap((element) => element.getAnimations()).length
            )
          )
          .toBe(0);
        await page.screenshot({ path: testInfo.outputPath('tools-desktop.png') });
        await page.evaluate(() =>
          document.documentElement.style.setProperty('--mar-motion-duration-fast', '1s')
        );
        await skill.locator('summary').evaluate((element: HTMLElement) => element.click());
        await expect(skill).toHaveAttribute('data-disclosure-closing', '');
        await skill.evaluate((element) =>
          element.getAnimations().forEach((animation) => animation.pause())
        );
        const skillPreview = skill.locator('.conversation-record-preview');
        await expect(skillPreview).toHaveCSS('flex-grow', '1');
        await expect(skillPreview).toHaveCSS('white-space', 'nowrap');
        const closingWidth = (await skillPreview.boundingBox())!.width;
        await skill.evaluate((element) =>
          element.getAnimations().forEach((animation) => animation.finish())
        );
        await expect(skill).not.toHaveAttribute('open');
        expect((await skillPreview.boundingBox())!.width).toBeCloseTo(closingWidth, 1);
        await page.evaluate(() =>
          document.documentElement.style.removeProperty('--mar-motion-duration-fast')
        );
        await search.locator('summary').click();
        await expect(skill).not.toHaveAttribute('open');
        await expect(search).not.toHaveAttribute('open');
        await page.setViewportSize({ width: 390, height: 844 });
        await expectInlineSkill();
        await expectCompactTools();
        await expect
          .poll(() =>
            page
              .locator('.workspace-tree')
              .evaluate((element) => element.getBoundingClientRect().right)
          )
          .toBeLessThanOrEqual(1);
        await expect(tools).toHaveCount(5);
        expect(
          await page
            .locator('.conversation-scroll')
            .first()
            .evaluate((element) => element.scrollWidth <= element.clientWidth)
        ).toBe(true);
        for (const tool of await tools.or(page.locator('.subagent-group > details')).all()) {
          if (!(await tool.evaluate((element) => element.hasAttribute('open'))))
            await tool.locator(':scope > summary').click();
        }
        await expectCompactTools();
        await page.screenshot({ path: testInfo.outputPath('tools-mobile.png') });
        await page.reload();
        await expect(tools).toHaveCount(5);
        await expect(skill).not.toHaveAttribute('open');
        await expect(waiting.locator('summary')).toContainText('2026-10-21 00:20');
        await page.setViewportSize({ width: 390, height: 500 });
        const scroll = page.locator('.conversation-scroll').first();
        const lastDisclosure = page.locator('.subagent-group > details').last();
        await expect
          .poll(() => scroll.evaluate((element) => element.scrollHeight > element.clientHeight))
          .toBe(true);
        const bottomGap = () =>
          scroll.evaluate(
            (element) => element.scrollHeight - element.scrollTop - element.clientHeight
          );
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await scroll.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
          });
          await expect.poll(bottomGap).toBeLessThan(2);
          const previousHeight = await scroll.evaluate((element) => element.scrollHeight);
          await lastDisclosure.locator(':scope > summary').click();
          await expect(lastDisclosure).toHaveAttribute('open');
          await expect
            .poll(() => lastDisclosure.evaluate((element) => element.getAnimations().length))
            .toBe(0);
          await expect
            .poll(() => scroll.evaluate((element) => element.scrollHeight))
            .toBeGreaterThan(previousHeight);
          await expect.poll(bottomGap).toBeLessThan(2);
          await expect(page.locator('.conversation-latest')).toHaveCount(0);
          const skillHeading = skill.locator(':scope > summary');
          await scroll.hover();
          await page.mouse.wheel(0, -600);
          await expect.poll(bottomGap).toBeGreaterThan(28);
          await skillHeading.scrollIntoViewIfNeeded();
          await expect(page.locator('.conversation-latest')).toBeVisible();
          const previousTop = await scroll.evaluate((element) => element.scrollTop);
          await skillHeading.click();
          await expect(skill).toHaveAttribute('open');
          await expect
            .poll(() => skill.evaluate((element) => element.getAnimations().length))
            .toBe(0);
          expect(await scroll.evaluate((element) => element.scrollTop)).toBeCloseTo(previousTop, 0);
          await skillHeading.click();
          await expect(skill).not.toHaveAttribute('open');
          await lastDisclosure.locator(':scope > summary').click();
          await expect(lastDisclosure).not.toHaveAttribute('open');
        }
      }
    );
  }
});
