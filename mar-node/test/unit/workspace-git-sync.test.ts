import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gitCommands from '../../src/workspace/git.js';
import { afterEach, expect, it, vi } from 'vitest';
import { GitExecutionService } from '../../src/service/git-execution-service.js';
import { GitOperationService } from '../../src/service/git-operation-service.js';
import {
  GitHttpTestServer,
  createGitEnvironment,
  randomSecret
} from './support/git-test-server.js';
import { syncGitRepository } from '../../src/workspace/git-sync.js';
import type { NodeWorkspace } from '../../src/workspace/contracts.js';

// Each case creates a bare remote and two clones, then runs real Git child processes.
const gitCase = { timeout: 30_000 };
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mar-sync-'));
  dirs.push(dir);
  const git = async (cwd: string, ...args: string[]) =>
    (
      await promisify(execFile)('git', args, {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, 'empty'), GIT_CONFIG_NOSYSTEM: '1' }
      })
    ).stdout.trim();
  const remote = join(dir, 'remote.git'),
    local = join(dir, 'local'),
    peer = join(dir, 'peer');
  await git(dir, 'init', '--bare', '-b', 'main', remote);
  async function clone(path: string) {
    await git(dir, 'clone', remote, path);
    await git(path, 'config', 'user.name', 'Sync Test');
    await git(path, 'config', 'user.email', 'sync@example.invalid');
    await git(path, 'config', 'commit.gpgSign', 'false');
  }
  async function commit(path: string, name: string) {
    await writeFile(join(path, name), path);
    await git(path, 'add', name);
    await git(path, 'commit', '-m', name);
    if (path === peer) await git(peer, 'push', 'origin', 'main');
  }
  await clone(local);
  await commit(local, 'base');
  await git(local, 'push', '-u', 'origin', 'main');
  await clone(peer);
  async function selection() {
    await git(local, 'fetch');
    const summary = await gitCommands.readCurrentChangesSummary(local);
    return {
      repositoryPath: '',
      branch: 'main',
      head: summary.head!,
      ...summary.tracking!,
      upstreamHead: summary.tracking!.upstreamHead!
    };
  }
  const head = (path: string) => git(path, 'rev-parse', 'HEAD');
  return { git, remote, local, peer, head, commit, selection };
}
it(
  'pushes only the approved commit with dirty files, then detects an already synchronized remote',
  gitCase,
  async () => {
    const { local, remote, commit, selection, head } = await fixture();
    await commit(local, 'a');
    const request = await selection();
    await writeFile(join(local, 'a'), 'dirty');
    expect(await syncGitRepository(local, request)).toEqual({ outcome: 'pushed', count: 1 });
    expect(await head(remote)).toBe(request.head);
    expect(await readFile(join(local, 'a'), 'utf8')).toBe('dirty');
    expect(await syncGitRepository(local, request)).toEqual({ outcome: 'current' });
  }
);
it('requires a clean index and working tree before fast forwarding', gitCase, async () => {
  const { local, peer, git, commit, selection, head } = await fixture();
  await commit(peer, 'incoming');
  const request = await selection();
  await writeFile(join(local, 'base'), 'dirty');
  await git(local, 'add', 'base');
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'dirty' });
  expect(await head(local)).toBe(request.head);
  await git(local, 'restore', '--staged', '--worktree', 'base');
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'pulled', count: 1 });
  expect(await head(local)).toBe(await head(peer));
});
it.each([true, false])(
  'retains the two-parent merge when remote rejection is %s',
  gitCase,
  async (reject) => {
    const { local, remote, peer, git, commit, selection, head } = await fixture();
    await commit(local, 'a');
    await commit(peer, 'b');
    const request = await selection();
    if (reject)
      await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(await syncGitRepository(local, request)).toEqual({
      outcome: reject ? 'mergedPushFailed' : 'merged'
    });
    expect(await git(local, 'show', '-s', '--format=%P', 'HEAD')).toBe(
      `${request.head} ${await head(peer)}`
    );
    expect(await head(remote)).toBe(await head(reject ? peer : local));
    expect(await git(local, 'status', '--porcelain')).toBe('');
  }
);
it(
  'never leaves conflict markers or a pending merge, and does not expand push consent',
  gitCase,
  async () => {
    const { local, peer, git, commit, selection, head } = await fixture();
    await commit(local, 'same');
    const request = await selection();
    await commit(peer, 'same');
    expect(await syncGitRepository(local, request)).toEqual({ outcome: 'changed' });
    expect(await syncGitRepository(local, await selection())).toEqual({ outcome: 'conflict' });
    expect(await head(local)).toBe(request.head);
    expect(await git(local, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(local, 'same'), 'utf8')).toBe(local);
  }
);
it(
  'rejects concurrent requests and changed HEAD without updating the remote',
  gitCase,
  async () => {
    const { local, remote, head, commit, selection } = await fixture();
    const before = await head(remote);
    await commit(local, 'a');
    const request = await selection();
    await commit(local, 'b');
    const first = syncGitRepository(local, request);
    expect(await syncGitRepository(local, request)).toEqual({ outcome: 'busy' });
    expect(await first).toEqual({ outcome: 'changed' });
    expect(await head(remote)).toBe(before);
  }
);

it('uses the authenticated HTTPS lease for sync and its commit identity for the merge', async () => {
  const { local, git, commit, selection, head } = await fixture();
  const directory = dirs[0]!;
  const secret = randomSecret();
  const server = await GitHttpTestServer.createHttps([{ username: 'sync-user', secret }]);
  const execution = new GitExecutionService({ directory: join(directory, 'runtime') });
  try {
    const remote = await server.createRepository('team/sync');
    const bare = join(server.root, 'repositories', 'team', 'sync.git');
    await git(local, 'remote', 'set-url', 'origin', bare);
    await git(local, 'fetch');
    await git(local, 'checkout', '-B', 'main', 'origin/main');
    await commit(local, 'outgoing');
    const seed = join(server.root, 'seed', 'team-sync');
    await commit(seed, 'incoming');
    await git(seed, 'push', 'origin', 'main');
    const request = await selection();
    await git(local, 'remote', 'set-url', 'origin', remote);
    const operations = new GitOperationService({
      git: () => execution,
      workspace: async () =>
        ({
          id: 'workspace',
          path: local,
          kind: 'GIT_WORKSPACE'
        }) as NodeWorkspace,
      runActive: () => false
    });
    const environment = await createGitEnvironment(directory, {
      GIT_SSL_CAINFO: server.certificateAuthority
    });
    const sync = (password: string) =>
      operations.execute(
        'workspace.git.sync',
        {
          workspaceId: 'workspace',
          __requestUserId: 1,
          secretEnvironment: environment,
          gitConfiguration: {
            credentials: [
              {
                id: 'sync-user',
                name: 'sync-user',
                protocol: 'HTTPS',
                host: '127.0.0.1',
                port: server.port,
                pathPrefix: '',
                username: 'sync-user',
                commitName: 'Sync Identity',
                commitEmail: 'sync-user@example.invalid',
                secret: password
              }
            ]
          }
        },
        () => syncGitRepository(local, request)
      );
    expect(await sync(randomSecret())).toEqual({ outcome: 'fetchFailed' });
    expect(await sync(secret)).toEqual({ outcome: 'merged' });
    expect(await head(bare)).toBe(await head(local));
    expect(await git(local, 'show', '-s', '--format=%an <%ae>', 'HEAD')).toBe(
      'Sync Identity <sync-user@example.invalid>'
    );
  } finally {
    await execution.close();
    await server.close();
  }
}, 60_000);

it('stops before touching the index when Git lacks merge-tree --write-tree', gitCase, async () => {
  const { local, peer, git, commit, selection, head } = await fixture();
  await commit(local, 'a');
  await commit(peer, 'b');
  const request = await selection();
  const run = gitCommands.runGitAllowFailure;
  vi.spyOn(gitCommands, 'runGitAllowFailure').mockImplementation((path, args, opts) =>
    args[0] === 'merge-tree'
      ? Promise.resolve({
          code: 129,
          output: Buffer.alloc(0),
          text: '',
          stderr: '',
          truncated: false
        })
      : run(path, args, opts)
  );
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'unsupported' });
  expect(await head(local)).toBe(request.head);
  expect(await git(local, 'status', '--porcelain')).toBe('');
});

it('requires confirmation again after a same-count upstream rewrite', gitCase, async () => {
  const { local, peer, commit, selection, head, git } = await fixture();
  await commit(peer, 'incoming');
  const request = await selection();
  await git(peer, 'commit', '--amend', '-m', 'replacement');
  await git(peer, 'push', '--force-with-lease', 'origin', 'main');
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'changed' });
  expect(await head(local)).toBe(request.head);
  expect(await git(local, 'rev-parse', 'origin/main')).toBe(await head(peer));
  // A second window may still hold the old confirmation after the tracking ref has refreshed.
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'changed' });
  expect(await head(local)).toBe(request.head);
  expect(await syncGitRepository(local, await selection())).toEqual({
    outcome: 'pulled',
    count: 1
  });
});

it(
  'does not publish to a differently named branch hidden behind a custom fetch mapping',
  gitCase,
  async () => {
    const { local, remote, commit, selection, head, git } = await fixture();
    const before = await head(remote);
    await git(
      local,
      'config',
      'remote.origin.fetch',
      '+refs/heads/main:refs/remotes/origin/review'
    );
    await commit(local, 'outgoing');
    const request = await selection();
    expect(request.upstream).toBe('origin/review');
    expect(await syncGitRepository(local, request)).toEqual({ outcome: 'changed' });
    expect(await head(remote)).toBe(before);
  }
);

it('reports the saved merge when the push times out', gitCase, async () => {
  const { local, peer, remote, commit, selection, head } = await fixture();
  await commit(local, 'a');
  await commit(peer, 'b');
  const request = await selection();
  const run = gitCommands.runGitAllowFailure;
  vi.spyOn(gitCommands, 'runGitAllowFailure').mockImplementation((path, args, opts) =>
    args[0] === 'push' ? Promise.reject(new Error('timeout')) : run(path, args, opts)
  );
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'mergedPushFailed' });
  expect(await head(local)).not.toBe(request.head);
  expect(await head(remote)).toBe(await head(peer));
});

it('does not follow a changed remote URL from fetch to push', gitCase, async () => {
  const { local, peer, remote, commit, selection, head, git } = await fixture();
  await git(peer, 'checkout', '--detach');
  await commit(local, 'outgoing');
  const request = await selection();
  const before = await head(remote);
  const run = gitCommands.runGitAllowFailure;
  vi.spyOn(gitCommands, 'runGitAllowFailure').mockImplementation(async (path, args, opts) => {
    const result = await run(path, args, opts);
    if (args[0] === 'fetch') await git(local, 'remote', 'set-url', 'origin', peer);
    return result;
  });
  expect(await syncGitRepository(local, request)).toEqual({ outcome: 'changed' });
  expect(await git(peer, 'rev-parse', 'main')).toBe(before);
  expect(await head(remote)).toBe(before);
});

it.each(['deleted', 'rewound', 'deleted after merge'] as const)(
  'rejects a remote branch %s just before push',
  gitCase,
  async (race) => {
    const { local, peer, remote, commit, selection, head, git } = await fixture();
    const base = await head(remote);
    const merged = race === 'deleted after merge';
    if (race === 'rewound') {
      await commit(peer, 'shared');
      await git(local, 'pull', '--ff-only');
    }
    await commit(local, 'outgoing');
    if (merged) await commit(peer, 'incoming');
    const request = await selection();
    const run = gitCommands.runGitAllowFailure;
    let pushes = 0;
    vi.spyOn(gitCommands, 'runGitAllowFailure').mockImplementation(async (path, args, opts) => {
      if (args[0] === 'push' && ++pushes === 1) {
        if (race === 'rewound')
          await git(remote, 'update-ref', 'refs/heads/main', base, request.upstreamHead);
        else await git(remote, 'update-ref', '-d', 'refs/heads/main', request.upstreamHead);
      }
      return run(path, args, opts);
    });
    const result = await syncGitRepository(local, request);
    expect(pushes).toBe(1);
    expect(await git(remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main')).toBe(
      race === 'rewound' ? base : ''
    );
    expect(result).toEqual({ outcome: merged ? 'mergedPushFailed' : 'pushFailed' });
    if (merged)
      expect(await git(local, 'show', '-s', '--format=%P', 'HEAD')).toBe(
        `${request.head} ${request.upstreamHead}`
      );
    else expect(await head(local)).toBe(request.head);
  }
);

it('refuses a non-fast-forward even when the upstream lease matches', gitCase, async () => {
  const { local, peer, remote, commit, selection, head } = await fixture();
  await commit(local, 'local');
  await commit(peer, 'remote');
  const request = await selection();
  // Simulate an incorrect earlier classification; the final publication guard must be independent.
  const run = gitCommands.runGitAllowFailure;
  const calls = vi
    .spyOn(gitCommands, 'runGitAllowFailure')
    .mockImplementation(async (path, args, opts) => {
      const result = await run(path, args, opts);
      return args[0] === 'rev-list' ? { ...result, text: '1\t0\n' } : result;
    });
  const result = await syncGitRepository(local, { ...request, behind: 0 });
  expect(calls.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
  expect(result).toEqual({ outcome: 'changed' });
  expect(await head(remote)).toBe(request.upstreamHead);
});

it(
  'does not publish divergent history disguised as a fast-forward by local grafts',
  gitCase,
  async () => {
    const { local, peer, remote, commit, selection, head } = await fixture();
    await commit(local, 'local');
    await commit(peer, 'remote');
    const request = await selection();
    await writeFile(
      join(local, '.git', 'info', 'grafts'),
      `${request.head} ${request.upstreamHead}\n`
    );
    const result = await syncGitRepository(local, { ...request, behind: 0 });
    expect(await head(remote)).toBe(request.upstreamHead);
    expect(result).toEqual({ outcome: 'changed' });
  }
);

it(
  'publishes the approved object even if a branch is named after its full ID',
  gitCase,
  async () => {
    const { local, remote, git, commit, selection, head } = await fixture();
    await commit(local, 'outgoing');
    const request = await selection();
    const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
    await git(local, 'update-ref', `refs/heads/${request.head}`, other);
    const result = await syncGitRepository(local, request);
    expect(await head(remote)).toBe(request.head);
    expect(result).toEqual({ outcome: 'pushed', count: 1 });
  }
);
