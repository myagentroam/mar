import { expect, type Page } from '@playwright/test';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi,
  json
} from './web-console-api.js';

export async function startLiveReply(page: Page, prompt: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => localStorage.setItem('mar.theme', 'dark'));
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE'
  );
  const history = watchedConversation([
    {
      id: 'prior:segment:0',
      turnId: 'prior',
      index: 0,
      status: 'SUCCEEDED',
      items: [
        {
          id: 'prior-output',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Earlier reply.\n\n'.repeat(55) }
        }
      ]
    }
  ]);
  const session = history.session;
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(page, route, session, history)
  );
  const run = {
    id: 'handoff',
    sessionId: session.id,
    workspaceId: session.workspaceId,
    status: 'RUNNING',
    startedAt: Date.now(),
    recoveryState: 'ACTIVE'
  };
  await page.route('**/api/agent-sessions/session-1/messages', (route) =>
    json(route, {
      session: { ...session, activity: 'RUNNING' },
      run: { ...run, clientMessageId: route.request().postDataJSON().clientMessageId },
      delivery: 'STARTED'
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
  await page.locator('.session-list .session-link').first().click();
  const scroll = page.locator('.conversation-scroll');
  const gap = () =>
    scroll.evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop));
  await expect(scroll).toContainText('Earlier reply.');
  await expect.poll(gap).toBeLessThanOrEqual(1);
  const input = page.getByRole('textbox', { name: '输入消息' });
  await input.fill(prompt);
  const sent = page.waitForResponse((res) => res.url().endsWith('/session-1/messages'));
  await input.press('Enter');
  const request = (await sent).request().postDataJSON();
  await expect(page.getByRole('button', { name: '停止运行' })).toBeVisible();
  const user = {
    id: 'prompt',
    kind: 'user_message',
    status: 'COMPLETED',
    payload: { text: request.content, clientMessageId: request.clientMessageId }
  };
  const publish = async (items: Record<string, unknown>[]) => {
    const turn = {
      id: 'answer',
      sessionId: session.id,
      runId: run.id,
      status: 'RUNNING',
      items: []
    };
    const segments = watchedConversation([
      {
        id: 'answer:segment:0',
        turnId: turn.id,
        index: 0,
        runId: run.id,
        status: turn.status,
        items
      }
    ]).conversation.segments;
    await emitMockSessionEvent(page, 'conversation', { sessionId: session.id, turn, segments });
  };
  const finish = async () => {
    await emitMockSessionEvent(page, 'run', {
      run: {
        ...run,
        status: 'SUCCEEDED',
        completedAt: Date.now(),
        clientMessageId: request.clientMessageId
      }
    });
    await emitMockSessionEvent(page, 'session', { session });
  };
  return { scroll, gap, run, session, user, publish, finish };
}

export function watchedConversation(
  segments: readonly Record<string, unknown>[],
  nextCursor: string | null = null
) {
  const normalizedSegments = segments.map((segment) => {
    const turnId = String(segment.turnId);
    const runId = typeof segment.runId === 'string' ? segment.runId : null;
    const items = (segment.items as readonly Record<string, unknown>[]).map((item) => {
      const payload = item.payload as Record<string, unknown>;
      return {
        sessionId: 'session-1',
        turnId,
        runId,
        parentItemId: null,
        sourceSequence: null,
        revision: 1,
        startedAt: null,
        completedAt: null,
        ...item,
        payload:
          item.kind === 'assistant_message'
            ? { format: 'markdown', model: null, ...payload }
            : item.kind === 'user_message'
              ? {
                  clientMessageId: String(item.id),
                  contexts: [],
                  delivery: 'ACCEPTED',
                  ...payload
                }
              : payload
      };
    });
    return {
      sessionId: 'session-1',
      runId,
      startedAt: null,
      completedAt: null,
      ...segment,
      items
    };
  });
  return {
    kind: 'session-watch-snapshot',
    sequence: 1,
    session: {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    },
    runs: [],
    queue: { version: 0, paused: false, items: [] },
    context: null,
    conversation: {
      unit: 'SEGMENT',
      source: 'official',
      readAt: 1,
      latestVisibleAt: normalizedSegments.length,
      snapshotSequence: 1,
      segments: normalizedSegments,
      nextCursor
    }
  };
}
