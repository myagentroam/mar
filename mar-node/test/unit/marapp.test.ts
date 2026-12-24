import { expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSandboxMarapp } from '../../src/service/sandbox-marapp.js';
import { invokeMarapp } from '../../src/service/marapp-relay.js';
import { workbenchDebugSkill } from '../../src/runner/mar-agent/workbench-debug-skill.js';
import { miniAppSkill } from '../../src/runner/mar-agent/mini-app-skill.js';
import { RunAuthorizationControl } from '../../src/service/run-authorization-control.js';

it('loads one discovery guide without inlining the component catalog', async () => {
  const guidance = await miniAppSkill({
    'ui-color-accent': '#aaccff',
    'ui-bg-panel': '#286731'
  }).load();
  expect(guidance).toContain('at send time: --mar-ui-color-accent: #aaccff');
  expect(guidance).toContain('--mar-ui-bg-panel: #286731');
  const withoutPalette = await miniAppSkill().load();
  expect(withoutPalette).not.toContain('#aaccff');
  expect(withoutPalette).not.toContain('Use this snapshot for reference');
  expect(guidance).toContain('Use this snapshot for reference');
  for (const name of ['app', 'ui', 'extension', 'api', 'theme'])
    expect(guidance).toContain('/mar-app/references/' + name + '.md');
  expect(guidance).not.toContain('agent.subscribe');
  expect(guidance).not.toContain('## Build a widget');
  expect(guidance).toContain('fetch');
  expect(guidance).toContain('New apps are personal');
  expect(guidance).toContain('only if you manage the target organization');
  expect(guidance).toContain('cannot access your personal draft');
  expect(guidance).toContain('Managers can update and preview organization drafts');
  expect(guidance).not.toContain('MarCascader');

  expect(guidance).not.toContain('ui-forms.md');
  expect(guidance).not.toContain('](mini-apps');

  expect(guidance).toMatch(/APP_ARTIFACT_FAILED.*draftSnapshotId.*publishedSnapshotId/);
  expect(guidance).toContain('workbench-debug');
  expect(guidance).not.toContain('Allow workbench debugging');
});

it('provides access and live preview guidance without development references', async () => {
  expect(workbenchDebugSkill).toMatchObject({
    name: 'workbench-debug',
    revision: 'page-binding-v2'
  });
  const debug = await workbenchDebugSkill.load();
  expect(debug).toMatch(/session title.*Allow workbench debugging.*new message/);
  expect(debug).toContain('manual Run');
  expect(debug).toContain('--clip x,y,width,height');
  expect(debug).toContain('Revoke debugging access');
  expect(debug).toContain('extensions=off');
  expect(debug).toContain('describe.authorized');
  expect(debug).toContain('OPERATOR_BUSY');
  expect(debug).toContain('Bind to this tab');
  expect(debug).toContain('extension preview APP_ID --snapshot SNAPSHOT_ID');
  expect(debug).toMatch(/same snapshot.*reuses.*instanceId/i);
  expect(debug).toContain('one preview shared with the user');
  expect(debug).toContain('replaces it regardless of source');
  expect(debug).toContain('Leave the preview running for the user unless asked to stop it');
  expect(debug).toContain('PREVIEW_CHANGED');
  expect(debug).toContain('extension stop APP_ID --instance INSTANCE_ID');
  expect(debug).not.toMatch(/mini-app-dev|marapp|mar-app\/references|mar:notification-preview/);
  expect(Buffer.byteLength(debug)).toBeLessThan(2000);
});
it('negotiates the hosted CLI only on the active connection', () => {
  const relay = new RunAuthorizationControl(() => true);
  relay.connected();
  relay.setFeatures({ miniApps: { apiVersion: 1 } });
  expect(relay.supportsMiniApps()).toBe(false);
  relay.setFeatures({ miniApps: { apiVersion: 2 } });
  expect(relay.supportsMiniApps()).toBe(true);
  relay.disconnected();
  expect(relay.supportsMiniApps()).toBe(false);
});
it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'round trips raw bytes with explicit creation identity and refuses ambiguous uploads or overwrites',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'marapp-'));
    const appId = randomUUID(),
      snapshotId = randomUUID(),
      id = randomUUID();
    const bytes = Buffer.from([80, 75, 3, 4, 255, 0, 128]);
    const calls: unknown[] = [];
    const lease = await acquireSandboxMarapp(root, async (c, _, zip) => {
      calls.push(c);
      if (c.action === 'upload') expect(zip).toEqual(bytes);
      if (c.action === 'publish' && c.snapshotId === snapshotId && c.appId === appId)
        return { metadata: { appId } };
      return {
        metadata: { appId, snapshotId },
        ...(c.action === 'download' ? { zip: bytes } : {})
      };
    });
    const cards: unknown[] = [];
    lease.bind(async (a) => {
      cards.push(a);
    });
    const workspaceDirectory = join(root, 'workspace');
    const paths = {
      filesDirectory: join(root, 'files'),
      scratchDirectory: join(root, 'scratch'),
      sandboxHomeDirectory: join(root, 'home'),
      temporaryDirectory: join(root, 'tmp')
    };
    let session: Awaited<ReturnType<BubblewrapSandboxExecutor['openSession']>> | undefined;
    try {
      for (const dir of [
        ...Object.values(paths),
        join(workspaceDirectory, 'files'),
        join(workspaceDirectory, 'scratch')
      ])
        await mkdir(dir, { recursive: true });
      const executor = new BubblewrapSandboxExecutor({
        profile: conversationSandboxProfile({
          ...paths,
          workspaceDirectory,
          networkMode: 'NONE',
          mountedCommands: [lease.profile]
        })
      });
      const shell = (session = await executor.openSession(workspaceDirectory));
      const guide = await readFile(join(lease.profile.mount.source, 'references/app.md'), 'utf8');
      expect(guide).toMatch(
        /Widget: Prefer standard MAR UI controls and the workbench theme by default/
      );
      expect(guide).toMatch(
        /Standalone: Prioritize the user's intent.*MAR UI controls when they fit/
      );
      expect(guide).toContain('Before using MAR UI controls');
      expect(guide).toContain('(await mar.app.context.get()).surface');
      expect(guide).toContain('not viewport size');
      expect(guide).toContain('not internal workbench tokens');
      expect(guide).not.toContain('Start with a summary and one primary action');
      expect(guide).toContain('index.html');
      expect(guide).toContain('agent.subscribe');
      expect(guide).toContain('ifRevision');
      expect(guide).toContain('## Build a widget');
      expect(guide).toContain('# Develop a MAR Mini App');
      expect(guide).not.toContain('](mini-apps');
      const check = await shell.spawn({
        cwd: workspaceDirectory,
        command: '/bin/bash',
        args: [
          '-ec',
          `cd /mar-app/references
        test "$(ls -A | paste -sd ' ')" = 'api.md app.md extension.md theme.md ui.md workbench.md'
        for doc in api.md app.md extension.md theme.md workbench.md; do test -s "$doc" && test ! -w "$doc" || exit 1; done
        grep -q '^# MAR UI catalog' ui.md
        grep -q '^## Theme and custom colors' ui.md
        grep -q 'MarInputNumber' ui.md && grep -q 'MarTableColumn' ui.md || exit 1
        test -r ui.md && test ! -w ui.md`
        ],
        environment: {},
        detached: false
      });
      check.stdin.end();
      expect((await once(check, 'close'))[0]).toBe(0);
      const invoke = async (stdin: string | Buffer, ...args: string[]) => {
        const child = await shell.spawn({
          cwd: workspaceDirectory,
          command: '/bin/bash',
          args: ['-ec', 'cd /workspace/scratch; marapp "$@"', 'marapp', ...args],
          environment: {},
          detached: false
        });
        child.stdin.end(stdin);
        let stdout = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        const [code] = await once(child, 'close');
        if (code !== 0) throw Object.assign(Error('CLI failed'), { code, stdout });
        return { stdout };
      };
      const run = (...args: string[]) => invoke('', ...args);
      await writeFile(join(paths.scratchDirectory, 'input.zip'), bytes);
      await symlink('input.zip', join(paths.scratchDirectory, 'link.zip'));
      await symlink('/tmp', join(paths.scratchDirectory, 'outside'));
      for (const args of [
        ['upload', 'input.zip', '--request-id', id, '--organization', '2'],
        [
          'publish',
          appId,
          '--snapshot',
          snapshotId,
          '--published',
          'null',
          '--audience',
          'members'
        ],
        ['upload', 'input.zip', '--app', appId],
        ['upload', 'input.zip', '--user', '1'],
        ['upload', 'link.zip', '--request-id', id],
        ['download', appId, '-o', 'outside/out.zip'],
        ['download', appId, '-o', '/tmp/outside.zip']
      ])
        await expect(run(...args)).rejects.toMatchObject({ code: 1 });
      expect(calls).toEqual([]);
      for (let i = 0; i < 2; i++)
        expect(JSON.parse((await run('upload', 'input.zip', '--request-id', id)).stdout)).toEqual({
          appId,
          snapshotId
        });
      expect(calls).toEqual(Array(2).fill({ action: 'upload', creationId: id }));
      expect(cards).toEqual(Array(2).fill({ appId, snapshotId }));
      for (const [target, reviewed] of [
        [appId, snapshotId],
        [appId, randomUUID()],
        [randomUUID(), snapshotId]
      ] as const) {
        await expect(
          run('publish', target, '--snapshot', reviewed, '--published', 'null')
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining('APP_OUTCOME_UNKNOWN')
        });
      }
      expect(cards).toHaveLength(2);
      expect(calls).toHaveLength(5);
      const output = await run('download', appId, '--snapshot', snapshotId, '-o', 'out.zip');
      expect(JSON.parse(output.stdout)).toEqual({
        appId,
        snapshotId,
        path: 'out.zip',
        bytes: bytes.length
      });
      await expect(run('download', appId, '-o', 'out.zip')).rejects.toMatchObject({ code: 1 });
      expect(await readFile(join(paths.scratchDirectory, 'out.zip'))).toEqual(bytes);
      calls.length = 0;
      expect((await run('data', 'delete', '--help')).stdout).toContain('marapp data delete');
      expect(calls).toEqual([]);
      await run('data', 'delete', '--revision', '1', '--', appId, '--help');
      expect(calls).toEqual([{ action: 'data.delete', appId, key: '--help', ifRevision: 1 }]);
      const set = ['data', 'set', '--revision', '0', '--stdin', '--', appId, '-h'];
      await expect(invoke('{"amount":1e400}', ...set)).rejects.toMatchObject({ code: 1 });
      await expect(invoke(Buffer.from([0x22, 0xff, 0x22]), ...set)).rejects.toMatchObject({
        code: 1
      });
      await invoke('{"amount":null}', ...set);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({
        action: 'data.set',
        appId,
        key: '-h',
        ifRevision: 0,
        value: { amount: null }
      });
      const callback = ['callback', id, '--status', 'success', '--stdin'];
      await expect(invoke(Buffer.from([0x22, 0xe4, 0x22]), ...callback)).rejects.toMatchObject({
        code: 1
      });
      await invoke(JSON.stringify('已完成 📝'), ...callback);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toEqual({
        action: 'callback',
        deliveryId: id,
        status: 'success',
        data: '已完成 📝'
      });
    } finally {
      await session?.dispose();
      await lease.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
it('returns only typed recovery pointers and never retries an uncertain write', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const draftSnapshotId = randomUUID();
  const invoke = () =>
    invokeMarapp(
      { serverUrl: 'http://localhost', allowedRoots: [], nodeId: 'node', credential: 'fixture' },
      'http://localhost',
      {
        userId: 1,
        conversationId: 'chat',
        templateId: 't',
        command: { action: 'upload', creationId: randomUUID() }
      },
      new AbortController().signal,
      Buffer.from('binary')
    );
  try {
    for (const [code, parameters, expected] of [
      ['REVISION_CONFLICT', { currentRevision: '2' }, { currentRevision: 2 }],
      ['APP_CONFLICT', { draftSnapshotId }, { draftSnapshotId, publishedSnapshotId: null }],
      ['APP_CONFLICT', { draftSnapshotId: 'invalid' }, {}],
      ['APP_NOT_FOUND', { currentRevision: 2 }, {}]
    ] as const) {
      fetch.mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code,
              requestId: 'req',
              message: 'Check current state.',
              parameters: { ...parameters, private: 'secret' }
            }
          },
          { status: 409 }
        )
      );
      const error = await invoke().catch((e) => e);
      expect(error.code).toBe(code);
      expect(error.details).toEqual({ requestId: 'req', ...expected });
    }
    fetch.mockRejectedValueOnce(Error('private'));
    await expect(invoke()).rejects.toMatchObject({ code: 'APP_OUTCOME_UNKNOWN' });
    expect(fetch).toHaveBeenCalledTimes(5);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reports incomplete write receipts as unknown without retrying or treating null results as missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'command-receipt-'));
  const socket = join(root, 'relay.sock');
  let reply = '{';
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.end(reply);
  });
  const run = (name: string, ...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('../../' + name + '/' + name, import.meta.url)), ...args],
      { env: { ...process.env, MARAPP_SOCKET: socket, MAR_WORKBENCH_SOCKET: socket } }
    );
  try {
    expect((await run('mar-workbench', '--help')).stdout).toContain('session title');
    await expect(run('marapp', 'list')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('MARAPP_UNAVAILABLE')
    });
    await expect(
      run('marapp', 'upload', join(root, 'absent.zip'), '--request-id', randomUUID())
    ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('MARAPP_INPUT_INVALID') });
    server.listen(socket);
    await once(server, 'listening');
    const publish = () =>
      run('marapp', 'publish', randomUUID(), '--snapshot', randomUUID(), '--published', 'null');
    await expect(publish()).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('APP_OUTCOME_UNKNOWN')
    });
    reply = '{}';
    await expect(publish()).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('APP_OUTCOME_UNKNOWN')
    });
    await expect(run('mar-workbench', 'click', '--ref', 'e1')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('OPERATOR_OUTCOME_UNKNOWN')
    });
    reply = '{"result":null}';
    expect((await run('mar-workbench', 'describe')).stdout.trim()).toBe('null');
    expect(requests).toBe(4);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
