import type { WorkspaceGitSync, WorkspaceGitSyncResult } from '@myagentroam/protocol';
import { lstat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { runGitAllowFailure } from './git.js';
import { normalizeWorkspacePath } from './path-access.js';

const syncing = new Set<string>();

/** Only the resolved working tree and the branch's own upstream participate in a sync. */
export async function syncGitRepository(
  repository: string,
  selection: WorkspaceGitSync
): Promise<WorkspaceGitSyncResult> {
  const key = normalizeWorkspacePath(repository);
  if (syncing.has(key)) return { outcome: 'busy' };
  syncing.add(key);
  try {
    return await synchronize(repository, selection);
  } catch {
    return { outcome: 'unknown' };
  } finally {
    syncing.delete(key);
  }
}

async function synchronize(
  repository: string,
  selection: WorkspaceGitSync
): Promise<WorkspaceGitSyncResult> {
  const deadline = performance.now() + 45_000;
  async function run(...args: string[]) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error('GIT_SYNC_TIMEOUT');
    return runGitAllowFailure(repository, args, {
      timeoutMs: remaining,
      includeStderrInTimeout: false,
      processGroup: true,
      environment: {
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        // Fast-forward checks must use real parents, not local replacements or legacy grafts.
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_GRAFT_FILE: devNull
      }
    });
  }
  async function read(...args: string[]) {
    const result = await run(...args);
    if (result.code !== 0 || result.truncated) throw new Error('GIT_SYNC_UNVERIFIED');
    return result.text.trimEnd();
  }
  const branch = 'refs/heads/' + selection.branch;
  const upstream = 'refs/remotes/' + selection.upstream;
  const describe = () =>
    read(
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)',
      '--',
      branch
    );
  if ((await read('symbolic-ref', 'HEAD')) !== branch) return { outcome: 'changed' };
  const snapshot = await describe();
  const [ref, head, tracking, remote, destination] = snapshot.split('\0');
  if (
    ref !== branch ||
    head !== selection.head ||
    tracking !== upstream ||
    !remote ||
    remote === '.' ||
    remote.startsWith('-') ||
    !destination?.startsWith('refs/heads/') ||
    destination.includes('\n') ||
    upstream !== `refs/remotes/${remote}/${destination.slice('refs/heads/'.length)}`
  )
    return { outcome: 'changed' };
  const unchanged = async (expected: string) =>
    (await read('symbolic-ref', 'HEAD')) === branch &&
    (await describe()) === [branch, expected, upstream, remote, destination].join('\0');
  const gitDir = await read('rev-parse', '--absolute-git-dir');
  for (const marker of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_START'
  ]) {
    try {
      await lstat(join(gitDir, marker));
      return { outcome: 'busy' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Only refresh a direct remote-tracking ref, never a symbolic alias to another branch.
  if ((await run('symbolic-ref', '-q', upstream)).code !== 1) return { outcome: 'changed' };
  const trackingHead = () => read('rev-parse', '--verify', `${upstream}^{commit}`);
  // Compare locally only: remote URLs may contain credentials and must never leave this operation.
  const fetchUrl = () => read('remote', 'get-url', '--all', remote);
  const remoteUrl = await fetchUrl();
  if (!remoteUrl || remoteUrl.includes('\n')) return { outcome: 'changed' };
  // As in a normal clone, allow rewritten history only on the local remote-tracking ref.
  // Require a new confirmation if its tip changed, even when the counts stayed the same.
  const fetch = await run(
    'fetch',
    '--no-prune',
    '--no-tags',
    '--no-recurse-submodules',
    '--refmap=',
    '--',
    remote,
    `+${destination}:${upstream}`
  );
  if (fetch.code !== 0) return { outcome: 'fetchFailed' };
  if (!(await unchanged(head)) || (await fetchUrl()) !== remoteUrl) return { outcome: 'changed' };
  const incoming = await trackingHead();
  if (incoming === head) return { outcome: 'current' };
  if (incoming !== selection.upstreamHead) return { outcome: 'changed' };
  const [ahead, behind] = (
    await read('rev-list', '--count', '--left-right', `${head}...${incoming}`)
  )
    .split(/\s+/)
    .map(Number);
  if (
    ahead === undefined ||
    behind === undefined ||
    !Number.isSafeInteger(ahead) ||
    !Number.isSafeInteger(behind)
  )
    return { outcome: 'unknown' };
  if (ahead !== selection.ahead || behind !== selection.behind) return { outcome: 'changed' };
  const validPushTarget = async () =>
    (await read('remote', 'get-url', '--push', '--all', remote)) === remoteUrl &&
    (await read('config', '--default', 'false', '--bool', `remote.${remote}.mirror`)) === 'false';
  if (ahead && !(await validPushTarget())) return { outcome: 'changed' };
  let publish = head;
  if (behind) {
    const dirty = async () => {
      const status = await run(
        'status',
        '--porcelain=v1',
        '--untracked-files=normal',
        '--ignore-submodules=none'
      );
      return status.code !== 0 || status.truncated || status.output.length > 0;
    };
    if (await dirty()) return { outcome: 'dirty' };
    let next = incoming;
    if (ahead) {
      // Build the exact two-parent commit off the index. A conflict never starts a worktree merge.
      const merge = await run('merge-tree', '--write-tree', head, incoming);
      if (merge.code === 129) return { outcome: 'unsupported' };
      if (merge.code === 1) return { outcome: 'conflict' };
      if (merge.code !== 0 || merge.truncated || !/^[a-f0-9]{40,64}$/u.test(merge.text.trim()))
        return { outcome: 'mergeFailed' };
      const commit = await run(
        'commit-tree',
        merge.text.trim(),
        '-p',
        head,
        '-p',
        incoming,
        '-m',
        `Merge ${selection.upstream} into ${selection.branch}`
      );
      if (commit.code !== 0 || !/^[a-f0-9]{40,64}$/u.test(commit.text.trim()))
        return { outcome: 'mergeFailed' };
      next = commit.text.trim();
      if (await dirty()) return { outcome: 'dirty' };
    }
    if (!(await unchanged(head))) return { outcome: 'changed' };
    const advance = await run(
      '-c',
      'submodule.recurse=false',
      '-c',
      `branch.${selection.branch}.mergeOptions=`,
      '-c',
      'merge.autoStash=false',
      'merge',
      '--ff-only',
      '--no-overwrite-ignore',
      '--',
      next
    );
    if (advance.code !== 0 || !(await unchanged(next))) return { outcome: 'mergeFailed' };
    if (!ahead) return { outcome: 'pulled', count: behind };
    publish = next;
  }
  // A transport timeout does not undo a completed local merge. Never retry the push here.
  try {
    // A matching lease alone permits history rewrites. Independently require a fast-forward
    // between the exact objects used for the lease and the source refspec.
    const ancestry = await run('merge-base', '--is-ancestor', incoming, publish);
    if (ancestry.code !== 0 || !(await validPushTarget()) || !(await unchanged(publish)))
      return { outcome: behind ? 'mergedPushFailed' : 'changed' };
    // Never recreate a deleted branch or follow a tracking ref moved by a background fetch.
    const push = await run(
      'push',
      `--force-with-lease=${destination}:${incoming}`,
      '--no-follow-tags',
      '--recurse-submodules=no',
      '--',
      remote,
      // A bare hex source can resolve to a same-named branch before the object ID.
      `${publish}^{commit}:${destination}`
    );
    if (push.code !== 0) return { outcome: behind ? 'mergedPushFailed' : 'pushFailed' };
    return behind ? { outcome: 'merged' } : { outcome: 'pushed', count: ahead };
  } catch {
    return { outcome: behind ? 'mergedPushFailed' : 'pushFailed' };
  }
}
