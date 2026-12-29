import { expect, test, type Route } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi
} from './support/web-console-api.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const [width, itemsPerSegment, running] of [
  [1280, 200, false],
  [390, 200, false],
  [1280, 1, false],
  [390, 1, false],
  [1280, 1, true],
  [390, 1, true]
] as const) {
  test(`Workbench switches cached ${running ? 'running' : 'idle'} history without a scroll at ${width}px with ${itemsPerSegment} items per segment`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const errors: string[] = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
    });
    await mockConsoleApi(page, 'MANAGED', ['turn.start'], [], 'DIRECTORY');
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({
        json: {
          authenticated: true,
          userId: 1,
          mustChangePassword: false,
          username: 'admin',
          isAdmin: true
        }
      })
    );
    await page.route('**/api/nodes', (route) =>
      route.fulfill({
        json: {
          nodes: [
            {
              id: 'node-1',
              displayName: 'Linux Node',
              platform: 'linux',
              connected: true,
              nodeAppVersion: '0.11.55',
              capabilities: { workbenchWatch: { apiVersion: 1 } }
            }
          ]
        }
      })
    );
    const checkTabs = width === 1280 && itemsPerSegment === 200;
    const checkActivity = width === 1280 && running;
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      route.fulfill({
        json: {
          workspaces: [
            { id: 'workspace-1', displayName: 'Workspace A', path: '/project', kind: 'DIRECTORY' },
            ...(checkTabs || checkActivity
              ? [
                  {
                    id: 'workspace-2',
                    displayName: 'Workspace B',
                    path: '/second',
                    kind: 'DIRECTORY'
                  }
                ]
              : [])
          ]
        }
      })
    );
    const sessions = ['cached', 'other'].map((name) => ({
      id: `${name}-session`,
      workspaceId: 'workspace-1',
      customTitle: `${name} conversation`,
      runner: 'codex',
      externalSessionId: `native-${name}`,
      nativeControl: 'MAR_MANAGED',
      activity: running ? 'RUNNING' : 'IDLE',
      runtime: { level: 'MANAGED', capabilities: ['session.rollback'], reasonCode: null },
      control: { level: 'MANAGED', capabilities: ['turn.start'] }
    }));
    await page.route('**/api/agent-sessions?*', (route) =>
      route.fulfill({
        json: {
          sessions: route.request().url().includes('workspaceId=workspace-2') ? [] : sessions,
          nextCursor: null
        }
      })
    );
    await page.route('**/api/agent-sessions/*?nodeId=node-1', (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-1);
      return route.fulfill({ json: { session: sessions.find((session) => session.id === id) } });
    });
    let compactRequests = 0;
    let rollbackRequests = 0;
    await page.route('**/api/agent-sessions/cached-session/commands', (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ commandId: 'compact' });
      compactRequests++;
      return route.fulfill({ json: {} });
    });
    await page.route('**/api/agent-sessions/cached-session/rollback', (route) => {
      rollbackRequests++;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'SESSION_FIXTURE_STALE_HISTORY',
            message: 'Fixture rollback boundary changed.'
          }
        }
      });
    });
    const checkUncached = !running && width >= 768 && itemsPerSegment === 1;
    const catchUpMessages = Array.from({ length: 4 }, (_, index) => `Catch-up reply ${index}`);
    let pendingWatch: Route | undefined;
    let holdWatch = false;
    let generation = 0;
    let snapshots = 0;
    const initialWatchSessions: string[] = [];
    let olderReads = 0;
    let cachedRunFinished = false;
    let releaseMessage: (() => Promise<void>) | undefined;
    let releaseReadonlyMessage: (() => Promise<void>) | undefined;
    const sends: { clientMessageId: string; content: string; deliveryIntent: string }[] = [];
    const runStartedAt = Date.now() - 10_000;
    const activeRun = (sessionId: string) => ({
      id: `${sessionId}-run`,
      sessionId,
      workspaceId: 'workspace-1',
      status: 'RUNNING',
      recoveryState: 'ACTIVE',
      startedAt: runStartedAt,
      clientMessageId: `${sessionId}-message`
    });
    await page.route('**/api/agent-sessions/cached-session/messages', async (route) => {
      const message = route.request().postDataJSON();
      sends.push(message);
      const finish = () =>
        route.fulfill({
          json: {
            session: sessions[0],
            run: running
              ? activeRun('cached-session')
              : {
                  id: `sent-run-${message.clientMessageId}`,
                  sessionId: 'cached-session',
                  workspaceId: 'workspace-1',
                  status: 'SUCCEEDED',
                  recoveryState: 'NONE',
                  clientMessageId: message.clientMessageId
                },
            delivery: !running
              ? 'STARTED'
              : message.deliveryIntent === 'SEND'
                ? 'QUEUED'
                : 'ACCEPTED'
          }
        });
      if (message.content === 'Keep a pending send on its original session')
        releaseMessage = finish;
      else if (message.content === 'Send before permission changes')
        releaseReadonlyMessage = finish;
      else await finish();
    });
    await page.route('**/api/agent-sessions/*/turns?*', (route) => {
      olderReads++;
      return route.fulfill({
        json: {
          unit: 'SEGMENT',
          segments: Array.from({ length: 3 }, (_, index) => ({
            id: `older-${index}`,
            turnId: 'older-turn',
            sessionId: 'cached-session',
            runId: null,
            index,
            status: 'SUCCEEDED',
            items: Array.from({ length: 200 }, (_, item) => ({
              id: `older-${index}-${item}`,
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: `Older body ${index}-${item}` }
            }))
          })),
          nextCursor: null
        }
      });
    });
    const finishWatch = async (route: Route) => {
      const cachedSession = route.request().url().includes('cached-session');
      const liveRunning = running && !(cachedSession && cachedRunFinished);
      const session = {
        ...sessions[cachedSession ? 0 : 1]!,
        activity: liveRunning ? 'RUNNING' : 'IDLE'
      };
      const submissions = session.id === 'cached-session' && generation > 0 ? sends : [];
      const queued = (message: (typeof sends)[number]) =>
        running && message.deliveryIntent === 'SEND';
      const conversation = {
        unit: 'SEGMENT',
        snapshotSequence: snapshots + 1,
        segments: Array.from({ length: 3 }, (_, segment) => ({
          id: `${session.id}-${segment}`,
          turnId: `${session.id}-turn`,
          sessionId: session.id,
          runId: running ? `${session.id}-run` : null,
          index: segment,
          status: liveRunning ? 'RUNNING' : 'SUCCEEDED',
          ...(segment === 2 && itemsPerSegment === 1
            ? { rewind: { before: 'before-cached-message', after: 'after-cached-message' } }
            : {}),
          items: [
            ...(segment === 2 && itemsPerSegment === 1
              ? [
                  {
                    id: `${session.id}-user`,
                    kind: 'user_message',
                    status: 'COMPLETED',
                    payload: { text: 'Branchable cached message' }
                  }
                ]
              : []),
            ...(segment === 2
              ? submissions
                  .filter((message) => !queued(message))
                  .map((message) => ({
                    id: message.clientMessageId,
                    kind: 'user_message',
                    status: 'COMPLETED',
                    payload: { text: message.content, clientMessageId: message.clientMessageId }
                  }))
              : []),
            ...(running && segment === 2
              ? [
                  {
                    id: `${session.id}-work`,
                    kind: 'command_execution',
                    status: liveRunning ? 'IN_PROGRESS' : 'COMPLETED',
                    startedAt: runStartedAt,
                    ...(liveRunning ? {} : { completedAt: runStartedAt + 1_000 }),
                    processGroup: { id: `process-${session.id}`, isStart: true },
                    payload: { command: `echo cached work for ${session.id}` }
                  }
                ]
              : []),
            ...Array.from({ length: itemsPerSegment }, (_, item) => ({
              id: `${session.id}-${segment}-${item}`,
              kind:
                checkTabs && segment === 1 && item === 100 ? 'user_message' : 'assistant_message',
              status: 'COMPLETED',
              payload: {
                text:
                  `${session.id} generation ${generation} body ${segment}-${item}` +
                  (checkTabs && segment === 1 && item === 100
                    ? '\n\nLong paragraph.'.repeat(30)
                    : '')
              }
            }))
          ]
        })),
        nextCursor: itemsPerSegment === 1 && session.id === 'cached-session' ? 'older-page' : null
      };
      if (cachedSession && generation === 1 && checkUncached) {
        // The six-segment page shares two IDs with the restored window and delivers four new IDs.
        conversation.segments.shift();
        for (const [index, text] of catchUpMessages.entries()) {
          conversation.segments.push({
            id: `catch-up-${index}`,
            turnId: `catch-up-${index}`,
            sessionId: session.id,
            index: 0,
            runId: null,
            status: 'SUCCEEDED',
            items: [
              {
                id: `catch-up-item-${index}`,
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text }
              }
            ]
          });
        }
      }
      await fulfillMockSessionWatch(
        page,
        route,
        session,
        running
          ? {
              kind: 'session-watch-snapshot',
              sequence: snapshots + 1,
              session,
              runs: [
                liveRunning
                  ? activeRun(session.id)
                  : {
                      ...activeRun(session.id),
                      status: 'SUCCEEDED',
                      recoveryState: 'NONE',
                      completedAt: runStartedAt + 1_000
                    }
              ],
              queue: {
                version: generation,
                paused: false,
                items: submissions.filter(queued).map((message) => ({
                  queueItemId: `queue-${message.clientMessageId}`,
                  sessionId: session.id,
                  workspaceId: session.workspaceId,
                  runner: session.runner,
                  clientMessageId: message.clientMessageId,
                  content: message.content,
                  createdAt: runStartedAt + 1
                }))
              },
              context: null,
              conversation
            }
          : conversation
      );
      snapshots++;
    };
    await page.route('**/api/agent-sessions/*/watch', async (route) => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: {} });
      if (route.request().postDataJSON().mode === 'initial')
        initialWatchSessions.push(new URL(route.request().url()).pathname.split('/').at(-2)!);
      if (holdWatch) pendingWatch = route;
      else await finishWatch(route);
    });
    await page.goto(`${fixture.url}new-session-group.html`);
    await expect.poll(() => errors).toEqual([]);
    await page.getByRole('button', { name: 'Linux Node' }).click();
    await page.getByRole('button', { name: 'Workspace A', exact: true }).click();
    await expect(page.locator('.composer-input')).toBeVisible();
    await page.setViewportSize({ width, height: 900 });
    const openSessionList = page.getByRole('button', { name: /打开会话列表|Open session list/u });
    if (width < 768) await openSessionList.click();
    const cachedRow = page.locator('.session-row').filter({ hasText: 'cached conversation' });
    const otherRow = page.locator('.session-row').filter({ hasText: 'other conversation' });
    const editor = page.locator('.composer-input');
    if (checkUncached) holdWatch = true;
    await cachedRow.locator('.session-link').click();
    if (checkUncached) {
      await expect.poll(() => pendingWatch !== undefined).toBe(true);
      await expect(page.locator('.conversation-loading-initial')).toBeVisible();
      await expect(editor).not.toBeEditable();
      await finishWatch(pendingWatch!);
      pendingWatch = undefined;
      holdWatch = false;
    }
    const latest = (id: string, version: number) =>
      page.getByText(
        checkUncached && id === 'cached' && version === 1
          ? catchUpMessages.at(-1)!
          : `${id}-session generation ${version} body 2-${itemsPerSegment - 1}`,
        {
          exact: true
        }
      );
    await expect(latest('cached', 0)).toBeInViewport();
    await expect(latest('cached', 0)).toBeVisible();
    await expect.poll(() => snapshots).toBe(1);
    const activity = page.locator('.composer-working');
    const process = page.locator('[data-process-id="process-cached-session"]');
    const processLabel = process.locator('.process-activity-label');
    let knownActivity = '';
    let knownProcess = '';
    if (running) {
      await expect(activity.locator('.composer-busy-indicator')).toBeVisible();
      await expect(activity.locator('.composer-elapsed')).toBeVisible();
      await expect(process.locator('.process-activity-indicator')).toBeVisible();
      knownActivity = await activity.getByRole('status').innerText();
      knownProcess = await processLabel.innerText();
    }
    if (itemsPerSegment === 1) {
      await expect.poll(() => olderReads).toBe(1);
      await expect(page.getByText('Older body 2-199', { exact: true })).toBeAttached();
    }
    await page.locator('.conversation-scroll').focus();
    await page.locator('.conversation-scroll').press('Home');
    if (width < 768) await openSessionList.click();
    await otherRow.locator('.session-link').click();
    await expect(latest('other', 0)).toBeInViewport();
    await expect.poll(() => snapshots).toBe(2);
    expect(initialWatchSessions).toEqual(['cached-session', 'other-session']);
    await page.locator('.conversation-scroll').focus();
    await page.locator('.conversation-scroll').press('Home');
    holdWatch = true;
    if (width < 768) await openSessionList.click();
    await cachedRow.locator('.session-link').click();
    await expect.poll(() => pendingWatch !== undefined).toBe(true);
    expect(initialWatchSessions).toEqual(['cached-session', 'other-session', 'cached-session']);
    expect(pendingWatch!.request().postDataJSON()).toMatchObject({
      mode: 'initial',
      unit: 'SEGMENT'
    });
    expect(pendingWatch!.request().postDataJSON()).not.toHaveProperty('resume');
    await expect(latest('cached', 0)).toBeInViewport();
    await expect(latest('cached', 0)).toBeVisible();
    await expect(page.locator('.conversation-loading-initial')).toHaveCount(0);
    await expect(editor).toBeEditable();
    if (checkUncached) {
      const send = page.locator('.composer-send-button');
      const rewind = page.getByRole('button', {
        name: /从此消息之前创建会话分支|Create a session branch before this message/u
      });
      const rollback = page.getByRole('button', {
        name: /永久删除此用户消息及其后的对话记录|Permanently delete this user message and all later conversation history/u
      });
      await expect(rewind).toBeEnabled();
      await expect(rollback).toBeEnabled();
      await page.getByText('Branchable cached message').hover();
      await rollback.click();
      await page.getByRole('button', { name: /^(回滚|Rollback)$/u }).click();
      await expect(page.getByText(/Fixture rollback boundary changed/)).toBeVisible();
      expect(rollbackRequests).toBe(1);
      await expect(page.getByText('Branchable cached message')).toBeVisible();
      await editor.fill('/compact');
      await editor.press('Enter');
      await expect.poll(() => compactRequests).toBe(1);
      await expect(editor).toHaveValue('');
      expect(sends).toHaveLength(0);
      await editor.fill('/project/README.md');
      await expect(send).toBeEnabled();
    }
    if (itemsPerSegment === 1) {
      for (const intent of width >= 768 ? ['SEND', 'REPLACE_CURRENT'] : ['SEND']) {
        const content = `${intent} before the history snapshot`;
        const count = sends.length;
        await editor.fill(content);
        if (width >= 768) await editor.press(intent === 'SEND' ? 'Enter' : 'Control+Enter');
        else await page.locator('.composer-send-button').click();
        await expect.poll(() => sends.length).toBe(count + 1);
        expect(sends[count]).toMatchObject({ content, deliveryIntent: intent });
        await expect(editor).toHaveValue('');
        await expect(page.getByText(content, { exact: true })).toHaveCount(0);
      }
    }
    if (running) {
      await expect(process.locator('.process-heading')).toHaveAttribute('aria-expanded', 'true');
      await expect(process.locator('.process-body')).toBeVisible();
      await expect(processLabel).toHaveText(knownProcess);
      await expect(process.locator('.process-activity-indicator')).toBeVisible();
      await expect(activity.getByRole('status')).toHaveText(knownActivity);
      await expect(activity.locator('.composer-busy-indicator')).toBeVisible();
      const elapsed = activity.locator('.composer-elapsed');
      const processDuration = process.locator('.process-duration');
      await expect(elapsed).toBeVisible();
      await expect(processDuration).toBeVisible();
      const [knownElapsed, knownDuration] = await Promise.all([
        elapsed.innerText(),
        processDuration.innerText()
      ]);
      await Promise.all([
        expect(elapsed).not.toHaveText(knownElapsed),
        expect(processDuration).not.toHaveText(knownDuration)
      ]);
    } else {
      await expect(activity).toHaveCount(0);
    }
    if (itemsPerSegment === 1) {
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
    }
    if (running) {
      const failedWatch = pendingWatch!;
      pendingWatch = undefined;
      await failedWatch.fulfill({
        status: 500,
        json: { code: 'SESSION_HISTORY_INITIAL_FAILED', message: 'Initial Watch failed.' }
      });
      const retry = page.locator('button.conversation-reload');
      await expect(retry).toBeVisible();
      await expect(latest('cached', 0)).toBeVisible();
      await expect(processLabel).toHaveText(knownProcess);
      await expect(process.locator('.process-activity-indicator')).toBeVisible();
      await expect(activity.getByRole('status')).toHaveText(knownActivity);
      await expect(activity.locator('.composer-busy-indicator')).toBeVisible();
      await expect(activity.locator('.composer-elapsed')).toBeVisible();
      // Distant history is mounted on demand while the cached tail remains readable.
      await expect(page.getByText('Older body 0-0', { exact: true })).toHaveCount(0);
      await expect(latest('cached', 0)).toBeInViewport();
      const scroll = page.locator('.conversation-scroll');
      await scroll.focus();
      await scroll.press('Home');
      await expect(retry).toBeInViewport();
      await expect(page.getByText('Older body 0-0', { exact: true })).toBeInViewport();
      await retry.click();
      await expect.poll(() => pendingWatch !== undefined).toBe(true);
    }
    generation = 1;
    await finishWatch(pendingWatch!);
    if (running) {
      await expect(latest('cached', 1)).toHaveCount(0);
      await expect(page.getByText('Older body 0-0', { exact: true })).toBeInViewport();
      await expect(latest('cached', 1)).not.toBeInViewport();
      await page.getByRole('button', { name: /回到最新|Jump to latest/u }).click();
    }
    await expect(latest('cached', 1)).toBeInViewport();
    for (const message of sends)
      await expect(page.getByText(message.content, { exact: true })).toBeVisible();
    await expect(page.locator('.conversation-loading-initial')).toHaveCount(0);
    if (running) {
      await expect(process.locator('.process-heading')).toHaveAttribute('aria-expanded', 'true');
      await expect(activity.locator('.composer-busy-indicator')).toBeVisible();
      await expect(activity.locator('.composer-elapsed')).toBeVisible();
      await expect(process.locator('.process-activity-indicator')).toBeVisible();
    }
    if (itemsPerSegment === 1) {
      expect(olderReads).toBe(1);
      await expect(page.getByText('Older body 2-199', { exact: true })).toBeAttached();
      await expect(latest('cached', 1)).toBeInViewport();
    }
    if (checkUncached) {
      expect(await page.getByText(/^Catch-up reply \d+$/u).allTextContents()).toEqual(
        catchUpMessages
      );
      expect(rollbackRequests).toBe(1);
      expect(compactRequests).toBe(1);
    }
    await expect(page.locator('.conversation-timeline')).not.toHaveClass(/is-initializing/);
    holdWatch = false;
    for (let cycle = 0; cycle < 3; cycle++) {
      generation++;
      if (width < 768) await openSessionList.click();
      await otherRow.locator('.session-link').click();
      await expect(latest('other', generation)).toBeInViewport();
      if (cycle === 2) {
        if (checkActivity) {
          await page.emulateMedia({ reducedMotion: 'no-preference' });
          await page.addStyleTag({
            content: '.working-leave-active { transition-duration: 4s !important; }'
          });
        }
        cachedRunFinished = true;
      }
      if (width < 768) await openSessionList.click();
      await cachedRow.locator('.session-link').click();
      await expect(latest('cached', generation)).toBeInViewport();
    }
    if (checkActivity) {
      // Finishing a real run still animates. Switching panes mid-leave must not
      // let that transition clear the next session's running badge.
      await expect(activity).toHaveClass(/working-leave-active/);
      const outgoing = await activity.elementHandle();
      await otherRow.locator('.session-link').click();
      await expect(activity.getByRole('status')).toHaveText(knownActivity);
      await outgoing!.evaluate((element) => {
        for (const propertyName of ['margin-block-start', 'opacity'])
          element.dispatchEvent(new TransitionEvent('transitionend', { propertyName }));
      });
      await expect(activity.getByRole('status')).toHaveText(knownActivity);
      await cachedRow.locator('.session-link').click();
    }
    if (running) {
      await expect(activity).toHaveCount(0);
      await expect(process.locator('.process-activity-indicator')).toHaveCount(0);
    }
    if (checkUncached) {
      // Leave while both the cached read and a real submission are pending.
      await otherRow.locator('.session-link').click();
      await expect(editor).toBeEditable();
      pendingWatch = undefined;
      holdWatch = true;
      await cachedRow.locator('.session-link').click();
      await expect.poll(() => pendingWatch !== undefined).toBe(true);
      await editor.fill('Keep a pending send on its original session');
      await editor.press('Enter');
      await expect.poll(() => releaseMessage !== undefined).toBe(true);
      await expect(editor).not.toBeEditable();
      await editor.press('Enter');

      holdWatch = false;
      await otherRow.locator('.session-link').click();
      await expect(otherRow.locator('.session-link')).toHaveAttribute('aria-current', 'page');
      await expect(editor).toBeEditable();
      await editor.fill('Other session draft');
      const response = page.waitForResponse('**/api/agent-sessions/cached-session/messages');
      await releaseMessage!();
      await response;
      await expect(latest('other', generation)).toBeVisible();
      await expect(editor).toHaveValue('Other session draft');
      await cachedRow.locator('.session-link').click();
      await expect(cachedRow.locator('.session-link')).toHaveAttribute('aria-current', 'page');
      await expect(
        page.getByText('Keep a pending send on its original session', { exact: true })
      ).toBeVisible();
      // Text belongs to this Workspace Pane, so the late result must not clear the newer edit.
      await expect(editor).toHaveValue('Other session draft');

      const readOnlySession = {
        ...sessions[0],
        control: { level: 'MANAGED', capabilities: ['history.read'] }
      };
      await emitMockSessionEvent(page, 'session', { session: readOnlySession });
      await expect(editor).not.toBeEditable();
      await editor.press('Control+Enter');
      await expect(editor).toHaveValue('Other session draft');
      expect(sends).toHaveLength(3);

      await emitMockSessionEvent(page, 'session', { session: sessions[0] });
      await expect(editor).toBeEditable();
      await editor.fill('Send before permission changes');
      await editor.press('Enter');
      await expect.poll(() => releaseReadonlyMessage !== undefined).toBe(true);
      await emitMockSessionEvent(page, 'session', { session: readOnlySession });
      await expect(page.locator('.composer-send-button')).toHaveCount(0);
      await releaseReadonlyMessage!();
      await expect(editor).toHaveValue('');
      await expect(editor).not.toBeEditable();
      await expect(page.locator('.composer-send-button')).toHaveCount(0);
      await editor.press('Control+Enter');
      expect(sends).toHaveLength(4);
    }
    if (checkActivity || checkTabs) {
      if (checkActivity) {
        await otherRow.locator('.session-link').click();
        await expect(activity).toBeVisible();
      }
      await page.route('**/api/workspaces/workspace-2/files?*', (route) =>
        route.fulfill({ json: { entries: [] } })
      );
    }
    if (checkActivity) {
      // Record transient DOM states too: a settled screenshot misses a one-frame spinner.
      const flashes = await page.evaluateHandle(() => {
        const seen = new Set<string>();
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (
                node instanceof Element &&
                node.matches('.conversation-loading-initial, .conversation-sidebar .watch-status')
              )
                seen.add(node.className);
            }
            if (
              record.type === 'attributes' &&
              record.target instanceof Element &&
              record.target.matches('.composer-working') &&
              /working-(enter|leave)/.test(record.oldValue ?? '')
            )
              seen.add('activity transition');
          }
        });
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributeFilter: ['class'],
          attributeOldValue: true
        });
        return { seen, observer };
      });
      await page.getByRole('button', { name: 'Workspace B', exact: true }).click();
      await expect(activity).toHaveCount(0);
      await expect(page.locator('.conversation-sidebar .sidebar-empty')).toBeVisible();
      await flashes.evaluate(({ seen }) => seen.clear());
      await page.getByRole('tab', { name: /Workspace A/ }).click();
      await expect(activity).toBeVisible();
      await expect(otherRow).toBeVisible();
      await page.getByRole('tab', { name: /Workspace B/ }).click();
      await expect(activity).toHaveCount(0);
      await expect(page.locator('.conversation-sidebar .sidebar-empty')).toBeVisible();
      expect(
        await flashes.evaluate(({ seen, observer }) => {
          observer.disconnect();
          return [...seen];
        })
      ).toEqual([]);
    }
    if (checkTabs) {
      const region = page.locator('.conversation-scroll');
      const measure = () =>
        region.evaluate(async (el) => {
          for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
          return { height: el.scrollHeight, gap: el.scrollHeight - el.clientHeight - el.scrollTop };
        });
      // Measure a tall user row outside the initial batch, then evict it from
      // the DOM. A reply-only size cache cannot recover this correction.
      const unseen = await measure();
      await region.evaluate((el) => {
        el.scrollTop = el.scrollHeight / 2;
      });
      await expect(region.locator('[data-entry-key$="cached-session-1-100"]')).toBeAttached();
      await expect.poll(async () => (await measure()).height).toBeGreaterThan(unseen.height);
      await region.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(latest('cached', generation)).toBeInViewport();
      const before = await measure();
      expect(before.height).toBeGreaterThan(unseen.height);
      holdWatch = true;
      pendingWatch = undefined;
      await page.getByRole('button', { name: 'Workspace B', exact: true }).click();
      await expect(latest('cached', generation)).toHaveCount(0);
      await page.getByRole('tab', { name: /Workspace A/ }).click();
      await expect.poll(() => pendingWatch !== undefined).toBe(true);
      await expect(latest('cached', generation)).toBeInViewport();
      const restored = await measure();
      generation++;
      await finishWatch(pendingWatch!);
      await expect(latest('cached', generation)).toBeInViewport();
      const confirmed = await measure();
      for (const value of [restored, confirmed]) {
        expect(Math.abs(value.height - before.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(value.gap)).toBeLessThanOrEqual(1);
      }
    }
    expect(errors).toEqual([]);
  });
}
