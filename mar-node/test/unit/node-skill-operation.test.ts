import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeDatabase } from '../../src/database.js';
import { SkillNodeOperationService } from '../../src/service/skill-node-operation-service.js';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Node Skill async operation', () => {
  it('uses canonical Workspace inspection for effective lists without changing management inspection', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'mar-skill-operation-'));
    roots.push(workspace);
    for (const [root, name] of [
      ['.agents', 'review'],
      ['.claude', 'claude-only']
    ]) {
      const directory = path.join(workspace, root!, 'skills', name!);
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\n---\n`
      );
    }
    const service = new SkillNodeOperationService(
      () =>
        ({
          getWorkspace: () => ({ path: workspace }),
          getWorkspaceByPath: () => ({ includeParentRepository: false })
        }) as unknown as NodeDatabase,
      () => ({ serverUrl: 'https://server.test', allowedRoots: [] })
    );
    const inspect = service.operations()['workspace.skills.inspect'];
    const effective = await inspect({
      workspaceId: 'workspace-1',
      includeClaudeCompatibility: false
    });
    expect(effective.skills).toEqual([
      expect.objectContaining({ name: 'review', localStatus: 'UNKNOWN_VERSION' })
    ]);
    const managed = await inspect({ workspaceId: 'workspace-1' });
    expect(managed.skills.map((skill) => skill.name)).toEqual(['claude-only', 'review']);
  });

  it('returns a job before download completes and exposes the final directory result through job status', async () => {
    const { workspace, operations, releaseDownload, request } = await setupInstall();
    const accepted = await operations['workspace.skills.install'](request);
    expect(accepted.installJobId).toEqual(expect.any(String));
    expect(
      await operations['skill.install.job.get']!({ installJobId: accepted.installJobId })
    ).toMatchObject({ status: 'RUNNING' });

    releaseDownload();
    await expect
      .poll(async () =>
        operations['skill.install.job.get']!({ installJobId: accepted.installJobId })
      )
      .toMatchObject({ status: 'SUCCEEDED' });
    await expect(
      readFile(path.join(workspace, '.agents', 'skills', 'review', 'SKILL.md'), 'utf8')
    ).resolves.toContain('name: review');

    const rejected = await operations['workspace.skills.install']({
      ...request,
      name: 'review-copy',
      artifactTicket: 'ticket-2',
      metadata: { ...request.metadata, contentHash: 'c'.repeat(64) }
    });
    await expect
      .poll(async () =>
        operations['skill.install.job.get']!({ installJobId: rejected.installJobId })
      )
      .toMatchObject({ status: 'FAILED', errorCode: 'SKILL_CONTENT_INVALID' });

    const retried = await operations['workspace.skills.install']({
      ...request,
      name: 'review-copy',
      artifactTicket: 'ticket-3',
      metadata: { ...request.metadata, installedAt: 2 }
    });
    await expect
      .poll(async () =>
        operations['skill.install.job.get']!({ installJobId: retried.installJobId })
      )
      .toMatchObject({ status: 'SUCCEEDED' });
  });

  it('preserves a Skill tracked during download until the user explicitly confirms replacement', async () => {
    const { workspace, operations, releaseDownload, request } = await setupInstall();
    const git = promisify(execFile);
    await git('git', ['init', workspace]);
    const file = path.join(workspace, '.agents', 'skills', 'review', 'SKILL.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'local content');

    const install = operations['workspace.skills.install'];
    const job = operations['skill.install.job.get'];
    const pending = await install({ ...request, confirmTracked: false });
    await git('git', ['-C', workspace, 'add', '-f', '.agents/skills/review/SKILL.md']);
    releaseDownload();
    await expect
      .poll(() => job(pending))
      .toMatchObject({
        status: 'FAILED',
        errorCode: 'WORKSPACE_SKILL_TRACKED_CONFIRM_REQUIRED'
      });
    await expect(readFile(file, 'utf8')).resolves.toBe('local content');
    await expect(install(request)).rejects.toThrow('WORKSPACE_SKILL_TRACKED_CONFIRM_REQUIRED');

    const confirmed = await install({
      ...request,
      artifactTicket: 'ticket-2',
      confirmTracked: true
    });
    await expect.poll(() => job(confirmed)).toMatchObject({ status: 'SUCCEEDED' });
    await expect(readFile(file, 'utf8')).resolves.toContain('name: review');
  });
});

async function setupInstall() {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mar-skill-operation-'));
  roots.push(workspace);
  let releaseDownload!: () => void;
  const downloadReady = new Promise<void>((resolve) => (releaseDownload = resolve));
  const skillContentBase64 = Buffer.from(
    '---\nname: review\ndescription: Review code\n---\n'
  ).toString('base64');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      await downloadReady;
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          files: [{ path: 'SKILL.md', contentBase64: skillContentBase64 }]
        }),
        { status: 200 }
      );
    })
  );
  const service = new SkillNodeOperationService(
    () =>
      ({
        getWorkspace: () => ({ path: workspace }),
        getWorkspaceByPath: () => ({ path: workspace, includeParentRepository: true })
      }) as unknown as NodeDatabase,
    () => ({
      serverUrl: 'https://server.test',
      allowedRoots: [],
      nodeId: 'node-1',
      credential: 'secret'
    })
  );
  const contentHash = createHash('sha256').update(`SKILL.md\0${skillContentBase64}`).digest('hex');
  const operations = service.operations();
  const request = {
    workspaceId: 'workspace-1',
    name: 'review',
    artifactTicket: 'ticket-1',
    metadata: {
      schemaVersion: 1,
      favoriteId: 'favorite-1',
      versionId: 'version-1',
      commitSha: 'a'.repeat(40),
      contentHash,
      installedAt: 1
    }
  };
  return { workspace, operations, releaseDownload, request };
}
