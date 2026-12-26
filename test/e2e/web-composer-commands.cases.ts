import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test } from '@playwright/test';
import { fulfillMockSessionWatch, mockConsoleApi, json, write } from './support/web-console-api.js';
async function verifyHistoryCommand(
  page: import('@playwright/test').Page,
  command: 'clear' | 'prune'
) {
  const prune = command === 'prune';
  const title = prune ? '裁剪对话历史' : '清空会话';
  const action = prune ? '裁剪历史' : '清空会话';
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const session = {
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'mar-agent' as const,
    externalSessionId: 'mar-session-1',
    activity: 'IDLE' as const,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  const snapshot = (cleared: boolean) => ({
    kind: 'session-watch-snapshot',
    sequence: cleared ? 2 : 1,
    session,
    runs: cleared
      ? []
      : [
          {
            id: 'stale-run',
            sessionId: session.id,
            workspaceId: session.workspaceId,
            status: 'SUCCEEDED',
            recoveryState: 'IDLE',
            clientMessageId: 'stale-message'
          }
        ],
    queue: { version: 0, paused: false, items: [] },
    context: cleared
      ? null
      : {
          model: 'Coding',
          usedTokens: 156_000,
          maxTokens: 258_400,
          percentage: 60.4
        },
    conversation: {
      ...(prune && cleared ? { pruned: true } : {}),
      unit: 'SEGMENT',
      source: 'official',
      readAt: 1,
      latestVisibleAt: 1,
      nextCursor: null,
      snapshotSequence: cleared ? 2 : 1,
      segments:
        cleared && !prune
          ? []
          : [
              {
                id: 'turn-old:segment:0',
                sessionId: session.id,
                turnId: 'turn-old',
                runId: 'stale-run',
                index: 0,
                status: 'SUCCEEDED',
                startedAt: 1,
                completedAt: 2,
                items: [
                  {
                    id: 'old-user',
                    sessionId: session.id,
                    turnId: 'turn-old',
                    runId: 'stale-run',
                    parentItemId: null,
                    sourceSequence: 1,
                    revision: 1,
                    kind: 'user_message',
                    status: 'COMPLETED',
                    startedAt: 1,
                    completedAt: 1,
                    payload: { text: '会被清空的历史' }
                  }
                ]
              }
            ]
    }
  });
  let cleared = false;
  let listReads = 0;
  let watchReads = 0;
  let watchDeletes = 0;
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    listReads += 1;
    return json(route, { sessions: [session], nextCursor: null });
  });
  await page.route('**/api/agent-sessions/session-1?nodeId=node-1', (route) =>
    json(route, { session })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, (route) =>
    json(route, {
      profiles: [
        {
          runner: 'mar-agent',
          models: [{ id: 'coding', label: 'Coding', supportedEfforts: ['high'] }],
          accessOptions: [{ id: 'full-access', label: 'Full access' }],
          capabilities: ['history.read', 'turn.start'],
          commands: [
            {
              id: command,
              runner: 'mar-agent',
              label: `/${command}`,
              description: prune
                ? 'Prune older history.'
                : 'Permanently clear this session history while keeping the session.',
              inputHint: `/${command}`,
              source: 'MAR_RUNTIME',
              interaction: 'DESTRUCTIVE_ACTION',
              available: true,
              reasonCode: null
            }
          ]
        }
      ]
    })
  );
  await page.route('**/api/agent-sessions/session-1/commands', (route) => {
    cleared = true;
    return write(route, writes, {
      session,
      ...(prune
        ? {
            prune: {
              pruned: true,
              previousBytes: 23000000,
              retainedBytes: 10000000,
              removedResourceCount: 2
            }
          }
        : {})
    });
  });
  await page.route('**/api/agent-sessions/session-1/config', (route) =>
    write(route, writes, { session })
  );
  await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
    if (route.request().method() === 'DELETE') {
      watchDeletes += 1;
      await json(route, { unwatched: true });
      return;
    }
    watchReads += 1;
    await fulfillMockSessionWatch(page, route, session, snapshot(cleared));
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

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await expect(page.getByText('会被清空的历史', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /上下文窗口：156k \/ 258k tokens/ })).toBeVisible();
  await composer.fill(`/${command}`);
  await page.getByRole('option', { name: `/${command}` }).click();
  const confirmation = page.getByRole('dialog', { name: title });
  await expect(confirmation).toContainText(
    prune ? '永久移除' : '当前会话的全部对话历史和上下文将被永久清除。会话标题与配置会保留。'
  );
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  expect(writes.filter((entry) => entry.url.includes('/commands'))).toHaveLength(0);
  await expect(page.getByText('会被清空的历史', { exact: true })).toBeVisible();

  await composer.fill(`/${command}`);
  await page.getByRole('option', { name: `/${command}` }).click();
  const initialListReads = listReads;
  const commandResponse = page.waitForResponse((response) => response.url().includes('/commands'));
  await page
    .getByRole('dialog', { name: title })
    .getByRole('button', { name: action, exact: true })
    .click();
  await commandResponse;
  if (prune) {
    await expect(page.getByText('较早的对话历史已裁剪，以减少存储占用。')).toBeVisible();
    await expect(page.getByText('会被清空的历史', { exact: true })).toBeVisible();
  } else await expect(page.getByText('会被清空的历史', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /上下文窗口：156k \/ 258k tokens/ })).toHaveCount(
    prune ? 1 : 0
  );
  expect(JSON.parse(writes.find((entry) => entry.url.includes('/commands'))!.body)).toEqual({
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    commandId: command,
    input: `/${command}`
  });
  expect(listReads).toBe(initialListReads);
  expect(watchDeletes).toBe(prune ? 0 : 1);
  expect(watchReads).toBe(prune ? 1 : 2);
}
test('Runner menus show only Runners supported by the current Node Profile', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, (route) =>
    json(route, {
      profiles: [
        {
          runner: 'codex',
          models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', supportedEfforts: ['medium'] }],
          accessOptions: [{ id: 'on-request', label: 'On-request' }],
          commands: [],
          capabilities: []
        },
        {
          runner: 'claude-code',
          models: [{ id: 'sonnet', label: 'Claude Sonnet', supportedEfforts: ['medium'] }],
          accessOptions: [{ id: 'default', label: 'Default' }],
          commands: [],
          capabilities: ['history.read', 'turn.start']
        }
      ]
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
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '输入消息' })).toBeEnabled();
  const agent = page.getByRole('button', { name: /切换 Agent/ });
  await expect(agent).toContainText('Claude Code');
  await agent.click();

  const options = page.getByRole('menu', { name: 'Agent', exact: true }).getByRole('menuitem');
  await expect(options).toHaveCount(1);
  await expect(options).toContainText(['Claude Code']);
  await expect(options).not.toContainText('Codex');
});
test('Composer image attachments open an enlarged preview', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockWorkspaceUploadRelay(page);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.locator('.attachment-file-input').setInputFiles({
    name: 'diagram.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=',
      'base64'
    )
  });

  await page.getByRole('button', { name: '放大查看附件 diagram.png' }).click();
  const attachmentPreview = page.getByRole('dialog', { name: 'diagram.png' });
  await expect(attachmentPreview).toBeVisible();
  await expect(attachmentPreview.getByRole('img', { name: 'diagram.png' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(attachmentPreview).toHaveCount(0);
});
test('New sessions restore Node-saved Composer defaults per Runner and persist new selections', async ({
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
    [
      { runner: 'codex', modelId: 'gpt-5.6-terra', effort: 'high', access: 'workspace-write' },
      { runner: 'claude-code', modelId: 'sonnet', effort: 'high', access: 'bypass' }
    ]
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();

  const agent = page.getByRole('button', { name: /切换 Agent/ });
  await expect(agent).toContainText('Codex');
  await expect(page.locator('.composer-model-effort-select')).toContainText('GPT-5.6 Terra High');
  await expect(page.locator('.composer-access-select')).toContainText('工作区写入');
  await expect(page.locator('.conversation-title-row .mar-runner-brand-icon')).toHaveAttribute(
    'data-runner',
    'codex'
  );

  await agent.click();
  await page
    .getByRole('menu', { name: 'Agent', exact: true })
    .getByRole('menuitem', { name: 'Claude Code' })
    .click();
  await expect(page.locator('.composer-model-effort-select')).toContainText('Claude Sonnet High');
  await expect(page.locator('.composer-access-select')).toContainText('跳过权限确认');

  await page.locator('.composer-access-select').click();
  await page
    .locator('.mar-ui-popup.composer-access-popper')
    .getByText('默认', { exact: true })
    .click();
  await expect
    .poll(() =>
      writes
        .filter((entry) => entry.url.includes('/api/runner-defaults'))
        .map((entry) => JSON.parse(entry.body))
    )
    .toContainEqual({
      nodeId: 'node-1',
      runner: 'claude-code',
      modelId: 'sonnet',
      effort: 'high',
      access: 'default'
    });
});
test('Composer Slash Commands support keyboard selection and structured submission', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/agent-sessions/session-1/commands', (route) =>
    write(route, writes, { accepted: true })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, (route) =>
    json(route, {
      profiles: [
        {
          runner: 'codex',
          models: [
            {
              id: 'gpt-5.6-sol',
              label: 'GPT-5.6 Sol',
              supportedEfforts: ['medium']
            }
          ],
          accessOptions: [{ id: 'on-request', label: 'On-request' }],
          capabilities: ['history.read', 'turn.start'],
          commands: [
            { id: 'compact', description: '立即压缩当前会话上下文。' },
            { id: 'plan', description: '开启或关闭协作规划模式。' },
            ...Array.from({ length: 10 }, (_, index) => ({
              id: `command-${index + 1}`,
              description: `用于验证键盘滚动跟随的较长命令描述 ${index + 1}`
            }))
          ].map((command) => ({
            ...command,
            runner: 'codex',
            label: `/${command.id}`,
            inputHint: `/${command.id}`,
            source: 'CODEX_APP_SERVER',
            interaction: command.id === 'plan' ? 'TOGGLE' : 'IMMEDIATE_ACTION',
            available: true,
            reasonCode: null
          }))
        }
      ]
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
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.click();
  await composer.pressSequentially('/');
  await expect(page.getByRole('option', { name: /\/plan/ })).toBeVisible();
  await expect(page.getByText('当前 Runner 没有可执行的 Slash Command。')).toHaveCount(0);
  await composer.press('ArrowDown');
  await expect(page.getByRole('option', { name: /\/plan/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await composer.press('ArrowDown');
  await expect(page.getByRole('option', { name: /\/command-8/ })).toBeInViewport();
  for (let index = 0; index < 8; index += 1) await composer.press('ArrowUp');
  await expect(page.getByRole('option', { name: /\/plan/ })).toBeInViewport();
  const response = page.waitForResponse((item) => item.url().includes('/commands'));
  await composer.press('Enter');
  await response;
  await expect(composer).toHaveValue('');
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: expect.stringContaining('/commands'),
        csrf: 'csrf-1',
        body: expect.stringMatching(/"commandId":"plan".*"input":"\/plan"/)
      })
    ])
  );
});
test('Confirmed MAR Agent /clear empties the session and recreates observation', async ({
  page
}) => {
  await verifyHistoryCommand(page, 'clear');
});
test('Confirmed MAR Agent /prune preserves the session list, timeline and observation', async ({
  page
}) => {
  await verifyHistoryCommand(page, 'prune');
});
test('Selecting a Slash skill adds a tag and submits hidden XML input', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          // Composer skill tokens require the current Node contract.
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
  let skillRequests = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/effective-skills(?:\?.*)?$/, (route) => {
    skillRequests += 1;
    return json(route, {
      skills: [
        {
          name: 'db-query',
          description: '查询数据库',
          localStatus: 'INSTALLED',
          source: 'WORKSPACE',
          skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md'
        }
      ]
    });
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
  const composer = page.getByRole('textbox', { name: '输入消息' });

  const skillsResponse = page.waitForResponse((response) =>
    response.url().includes('/effective-skills')
  );
  await composer.click();
  await composer.pressSequentially('/');
  await skillsResponse;
  const picker = page.locator('.command-picker');
  await expect(picker.getByText('命令', { exact: true })).toBeVisible();
  await expect(picker.getByText('技能', { exact: true })).toBeVisible();
  for (const [label, description] of [
    ['/compact', '立即压缩当前会话上下文。'],
    ['db-query', '查询数据库']
  ] as const) {
    const candidate = picker.getByRole('option', { name: new RegExp(label) });
    await expect(candidate).toBeVisible();
    await expect(candidate.locator('.candidate-name')).toHaveText(label);
    await expect(candidate.locator('.candidate-description')).toHaveText(description);
    await candidate.hover();
    await expect(page.locator('.mar-tooltip:visible')).toHaveText(description);
  }
  expect(skillRequests).toBe(1);

  await composer.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await composer.pressSequentially('保留这段草稿 /db', { delay: 20 });
  await expect(composer).toHaveValue('保留这段草稿 /db');
  await expect(picker.getByRole('option', { name: /db-query/ })).toBeVisible();
  expect(skillRequests).toBe(1);

  await picker.getByRole('option', { name: /db-query/ }).click();
  await expect(page.locator('.composer-skill-state')).toContainText('db-query');
  const tokenHeight = await page
    .locator('.composer-skill-state')
    .evaluate((element) => element.getBoundingClientRect().height);
  expect(tokenHeight).toBeLessThanOrEqual(30);
  expect(writes.filter((write) => write.url.includes('/messages'))).toHaveLength(0);
  await composer.fill('');
  await composer.press('Backspace');
  await expect(page.locator('.composer-skill-state')).toHaveCount(0);
  await expect(composer).toHaveValue('');
  await composer.fill('保留这段草稿 ');
  await composer.click();
  await composer.press('End');
  await composer.pressSequentially('/');
  await expect(picker.getByRole('option', { name: /db-query/ })).toBeVisible();
  await picker.getByRole('option', { name: /db-query/ }).click();
  await expect(page.locator('.composer-skill-state')).toContainText('db-query');
  await composer.fill('');
  const response = page.waitForResponse((item) => item.url().includes('/messages'));
  await composer.press('Enter');
  await response;
  await expect(composer).toHaveValue('');
  await expect(page.locator('.composer-skill-state')).toHaveCount(0);
  const submitted = JSON.parse(writes.find((entry) => entry.url.includes('/messages'))!.body);
  expect(submitted.content).toContain('<mar_skills action="use">');
  expect(submitted.content).not.toContain('[invoke skill]');
  await expect(page.locator('.conversation-item.user_message')).toHaveCount(0);
});
test('Runner Profile loading retries initial failure and distinguishes loading states', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let profileRequests = 0;
  let releaseProfile: (() => void) | undefined;
  const profileReady = new Promise<void>((resolve) => {
    releaseProfile = resolve;
  });
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-1(?:&|$)/, async (route) => {
    profileRequests += 1;
    if (profileRequests === 1) {
      await json(route, { error: { code: 'NODE_TEMPORARILY_UNAVAILABLE' } }, 503);
      return;
    }
    await profileReady;
    await json(route, {
      profiles: [
        {
          runner: 'codex',
          models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', supportedEfforts: ['medium'] }],
          accessOptions: [{ id: 'on-request', label: 'On-request' }],
          commands: [
            {
              id: 'plan',
              runner: 'codex',
              label: '/plan',
              description: '开启或关闭协作规划模式。',
              inputHint: '/plan',
              source: 'CODEX_APP_SERVER',
              interaction: 'TOGGLE',
              available: true,
              reasonCode: null
            }
          ],
          capabilities: ['history.read', 'turn.start']
        }
      ],
      defaults: []
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await expect.poll(() => profileRequests).toBe(2);
  await composer.fill('/');
  await expect(page.getByText('正在加载 Agent 命令…', { exact: true })).toBeVisible();
  await expect(page.getByText('当前 Agent 没有可执行的 Slash Command。')).toHaveCount(0);
  releaseProfile?.();
  await expect(page.getByText('正在加载 Agent 命令…', { exact: true })).toBeHidden();
  await composer.fill('/p');
  await expect(page.getByRole('option', { name: /\/plan/ })).toBeVisible();
  expect(profileRequests).toBe(2);
});
test('Composer displays Node-reported context usage and compacts only after confirmation', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const session = {
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'codex' as const,
    externalSessionId: 'vscode-thread-1',
    activity: 'IDLE' as const,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await page.route(/\/api\/agent-sessions\/session-1\/watch(?:\?.*)?$/, (route) =>
    fulfillMockSessionWatch(page, route, session, {
      kind: 'session-watch-snapshot',
      sequence: 1,
      session,
      runs: [],
      queue: { version: 0, paused: false, items: [] },
      context: {
        model: 'GPT-5.6 Sol',
        usedTokens: 156_000,
        maxTokens: 258_400,
        percentage: 60.4,
        gcCount: 3,
        gcReclaimedTokens: 12_000
      },
      conversation: {
        unit: 'SEGMENT',
        source: 'official',
        readAt: 1,
        latestVisibleAt: 1,
        nextCursor: null,
        snapshotSequence: 1,
        segments: []
      }
    })
  );
  await page.route('**/api/agent-sessions/session-1/runs?nodeId=node-1', (route) =>
    json(route, { runs: [] })
  );
  let releaseCompact: (() => void) | undefined;
  const compactPending = new Promise<void>((resolve) => (releaseCompact = resolve));
  await page.route('**/api/agent-sessions/session-1/commands', async (route) => {
    await compactPending;
    return write(route, writes, {
      session: {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'vscode-thread-1',
        activity: 'RUNNING',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.interrupt'] }
      },
      run: {
        id: 'compact-run',
        sessionId: session.id,
        workspaceId: session.workspaceId,
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: 'compact'
      }
    });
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

  const indicator = page.getByRole('button', { name: /上下文窗口：156k \/ 258k tokens/ });
  await indicator.click();
  const confirmation = page.getByRole('dialog', { name: '压缩当前会话的上下文？', exact: true });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('上下文窗口：156k / 258k tokens (60.4%)');
  await expect(confirmation).not.toContainText('GC：');
  const working = page.locator('.composer-working');
  await Promise.all([
    page.waitForResponse((item) => item.url().includes('/commands')),
    (async () => {
      try {
        await confirmation.getByRole('button', { name: '压缩', exact: true }).click();
        await expect(page.getByRole('button', { name: '发送中…', exact: true })).toBeDisabled();
        await expect(working.getByRole('status')).toHaveText('发送中…');
        await expect(working.locator('.composer-elapsed')).toHaveCount(0);
      } finally {
        releaseCompact?.();
      }
    })()
  ]);
  await expect(working).toBeVisible();
  const commandWrite = writes.find((write) => write.url.includes('/commands'));
  expect(commandWrite).toBeDefined();
  expect(JSON.parse(commandWrite!.body)).toMatchObject({
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    commandId: 'compact',
    input: '/compact'
  });
});
test('Composer @ selects file and directory tags and submits hidden XML references', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route(/\/api\/agent-sessions\?.*registeredOnly=true/, (route) =>
    json(route, { sessions: [], nextCursor: null })
  );
  let searchUrl = '';
  let searchCount = 0;
  const longReferencePath = `src/${'very-long-directory-name/'.repeat(8)}LongTarget.ts`;
  await page.route('**/api/agent-sessions/start', (route) =>
    write(route, writes, {
      session: {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'session-1',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      run: {
        id: 'run-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: 'reference-message'
      }
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) => {
    searchUrl = route.request().url();
    searchCount += 1;
    return json(route, {
      files: {
        entries: [
          { path: 'src/App.vue', name: 'App.vue', kind: 'FILE' },
          { path: 'src/App.test.ts', name: 'App.test.ts', kind: 'FILE' },
          ...Array.from({ length: 5 }, (_, index) => ({
            path: `src/app-result-${index}.ts`,
            name: `app-result-${index}.ts`,
            kind: 'FILE'
          })),
          { path: longReferencePath, name: 'LongTarget.ts', kind: 'FILE' },
          { path: 'src/app folder', name: 'app folder', kind: 'DIRECTORY' }
        ],
        nextCursor: null,
        truncated: false
      }
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await expect(composer).toHaveAttribute('placeholder', /@ 提及文件或会话、\$ 引用密钥/);
  await composer.fill('请检查 @app');
  await expect(page.getByRole('listbox', { name: '引用文件或会话' })).toBeVisible();
  await expect(page.getByRole('option', { name: /App\.vue/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /app folder.*文件夹/ })).toBeAttached();
  await composer.press('ArrowDown');
  await expect(page.getByRole('option', { name: /App\.test\.ts/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.waitForTimeout(250);
  await expect(page.getByRole('option', { name: /App\.test\.ts/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  expect(searchCount).toBe(1);
  for (let index = 0; index < 6; index += 1) await composer.press('ArrowDown');
  const targetOption = page.getByRole('option', { name: /LongTarget\.ts/ });
  await expect(targetOption).toHaveAttribute('aria-selected', 'true');
  const pickerLayout = await page.locator('.file-reference-picker').evaluate((picker) => {
    const selected = picker.querySelector<HTMLElement>('[aria-selected="true"]');
    if (selected === null) throw new Error('未找到选中的文件引用');
    const pickerBounds = picker.getBoundingClientRect();
    const selectedBounds = selected.getBoundingClientRect();
    return {
      selectedVisible:
        selectedBounds.top >= pickerBounds.top && selectedBounds.bottom <= pickerBounds.bottom,
      horizontalOverflow: picker.scrollWidth > picker.clientWidth
    };
  });
  expect(pickerLayout).toEqual({ selectedVisible: true, horizontalOverflow: false });
  await composer.press('Enter');
  await expect(composer).toHaveValue('请检查 ');
  await expect(page.locator('.composer-file-reference-state')).toContainText('LongTarget.ts');
  await page.locator('.composer-file-reference-state').hover();
  await expect(page.getByRole('tooltip').filter({ hasText: longReferencePath })).toHaveText(
    longReferencePath
  );
  expect(searchUrl).toContain('q=app');
  expect(searchUrl).toContain('includeDirectories=true');
  await composer.fill('请检查 @app');
  await page.getByRole('option', { name: /app folder.*文件夹/ }).click();
  await expect(composer).toHaveValue('请检查 ');
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(2);
  await expect(page.locator('.composer-file-reference-state').last()).toContainText('app folder');
  await composer.press('Enter');
  await expect.poll(() => writes.filter((entry) => entry.url.includes('/start')).length).toBe(1);
  const submitted = JSON.parse(writes.find((entry) => entry.url.includes('/start'))!.body);
  expect(submitted.content).toContain('<mar_references>');
  expect(submitted.content).toContain(longReferencePath);
  expect(submitted.content).toContain('src/app folder');
  expect(submitted.content).not.toContain('@src');
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  expect(writes.some((entry) => entry.url.includes('/uploads'))).toBe(false);
});
test('Composer sends a file reference and a Session mention together without loading its history', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const candidateReads: string[] = [];
  const historyReads: string[] = [];
  await page.route(/\/api\/agent-sessions\?.*registeredOnly=true/, (route) => {
    candidateReads.push(route.request().url());
    return json(route, {
      sessions: [
        {
          id: 'target-session',
          workspaceId: 'workspace-1',
          runner: 'mar-agent',
          customTitle: 'Target Session',
          externalSessionId: 'target-session'
        }
      ],
      nextCursor: null
    });
  });
  await page.route(/\/api\/agent-sessions\/target-session\/.*(?:turns|watch).*/, (route) => {
    historyReads.push(route.request().url());
    return json(route, { turns: [], nextCursor: null });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) =>
    json(route, {
      files: { entries: [{ path: 'src/App.vue', name: 'App.vue', kind: 'FILE' }], nextCursor: null }
    })
  );
  await page.route('**/api/agent-sessions/start', (route) =>
    write(route, writes, {
      session: {
        id: 'session-1',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'session-1',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      run: {
        id: 'run-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: 'mixed-reference'
      }
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('检查 @app');
  await page.getByRole('option', { name: /App\.vue/ }).click();
  await composer.pressSequentially('@session Target');
  await page.getByRole('option', { name: /Target Session/ }).click();
  await expect(composer).toHaveValue('检查 ');
  await expect(page.locator('.composer-file-reference-state')).toHaveText([
    'App.vue',
    'Target Session'
  ]);
  await composer.press('Enter');
  await expect.poll(() => writes.filter((entry) => entry.url.includes('/start')).length).toBe(1);
  const submitted = JSON.parse(writes.find((entry) => entry.url.includes('/start'))!.body);
  expect(submitted.content).not.toContain('<mar-session:');
  expect(submitted.content).toContain('<mar_references>');
  expect(submitted.content).toContain('src/App.vue');
  expect(submitted.content).toContain(
    'type="session" sessionId="target-session" label="Target Session"'
  );
  expect(candidateReads.length).toBeGreaterThan(0);
  expect(candidateReads.at(-1)).toContain('sessionGroup=MAIN');
  expect(candidateReads.at(-1)).toContain('limit=10');
  expect(historyReads).toEqual([]);
});
