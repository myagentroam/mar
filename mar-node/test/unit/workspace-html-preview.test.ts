import { WorkspaceWatchService } from '../../src/workspace/workspace-watch-service.js';
import { workspaceHtmlOperations } from '../../src/workspace/workspace-html-preview.js';
import { mkdtemp, mkdir, rm, symlink, writeFile, rename, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceFileService } from '../../src/workspace/workspace-file-service.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

describe('Workspace HTML preview physical directory boundary', () => {
  it('distinguishes names starting with two dots from parent segments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-html-preview-'));
    directories.push(root);
    await mkdir(join(root, '..assets'));
    await writeFile(join(root, '..assets/style.css'), 'body {}');
    const service = new WorkspaceFileService(() => undefined);
    await expect(
      service.readContent({ path: root } as never, {
        path: '..assets/style.css',
        previewDirectory: ''
      })
    ).resolves.toMatchObject({ bytes: Buffer.from('body {}') });
  });

  it('enforces the requested directory for nested resources and symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-html-preview-'));
    directories.push(root);
    await mkdir(join(root, 'pages/demo/js'), { recursive: true });
    await mkdir(join(root, 'private'));
    await writeFile(join(root, 'pages/demo/js/app.js'), 'export default 1');
    await writeFile(join(root, 'private/secret.js'), 'secret');
    await symlink(join(root, 'private/secret.js'), join(root, 'pages/demo/secret.js'));
    const outside = await mkdtemp(join(tmpdir(), 'mar-html-outside-'));
    directories.push(outside);
    await writeFile(join(outside, 'outside.js'), 'outside');
    await symlink(join(outside, 'outside.js'), join(root, 'pages/demo/outside.js'));
    const service = new WorkspaceFileService(() => undefined);
    const workspace = { path: root } as never;
    await expect(
      service.readContent(workspace, {
        path: 'pages/demo/js/app.js',
        previewDirectory: 'pages/demo',
        offset: 0,
        limit: 16
      })
    ).resolves.toMatchObject({ size: 16 });
    await expect(
      service.readContent(workspace, {
        path: 'pages/demo/secret.js',
        previewDirectory: 'pages/demo',
        offset: 0,
        limit: 16
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(
      service.readContent(workspace, { path: 'pages/demo/secret.js', previewDirectory: '' })
    ).resolves.toMatchObject({ size: 6 });
    await expect(
      service.readContent(workspace, { path: 'pages/demo/outside.js', previewDirectory: '' })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(
      service.readContent(workspace, {
        path: join(root, 'private/secret.js'),
        previewDirectory: 'pages/demo'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
  });
});

it('scopes each site to its Workspace Watch and releases it on replacement or removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-site-'));
  directories.push(root);
  const outside = await mkdtemp(join(tmpdir(), 'workspace-other-'));
  directories.push(outside);
  await writeFile(join(root, 'index.html'), '<h1>Site</h1>');
  await writeFile(join(root, 'data.txt'), 'content');
  await writeFile(join(outside, 'outside.txt'), 'private');
  await symlink(join(outside, 'outside.txt'), join(root, 'escape.txt'));
  const watch = new WorkspaceWatchService(
    () => undefined,
    () => undefined,
    () => undefined
  );
  const site = workspaceHtmlOperations({
    watch,
    nodeId: () => 'node',
    emitWatchEvent: () => undefined,
    requireWorkspace: () => ({ id: 'w', path: root }) as never
  });
  const identity = {
    workspaceId: 'w',
    watchId: 'watch-site',
    workbenchConnectionId: 'page-site',
    previewId: 'preview-site',
    __workspaceWatchSessionHash: 'actor',
    __requestUserId: 7
  };
  const page = { ...identity, action: 'open', path: 'index.html' };
  const read = { ...identity, path: 'data.txt', offset: 1, limit: 3 };
  const lease = watch.create(
    'w',
    identity.watchId,
    'actor',
    identity.workbenchConnectionId,
    'generation',
    { sessions: true, changes: false, files: undefined },
    false,
    7
  );
  try {
    await site['workspace.html.preview'](page);
    expect(() =>
      site['workspace.html.read']({ ...read, __workspaceWatchSessionHash: 'other' })
    ).toThrow('WORKSPACE_WATCH_NOT_FOUND');
    expect(() => site['workspace.html.read']({ ...read, __requestUserId: 8 })).toThrow(
      'WORKSPACE_WATCH_NOT_FOUND'
    );
    expect(() => site['workspace.html.read']({ ...read, workspaceId: 'other' })).toThrow(
      'WORKSPACE_WATCH_NOT_FOUND'
    );
    await expect(site['workspace.html.read']({ ...read, path: 'escape.txt' })).rejects.toThrow(
      'FILE_PATH_ESCAPE'
    );
    await expect(
      site['workspace.html.preview']({ ...page, path: 'missing.html', previewId: 'missing-site' })
    ).rejects.toThrow('FILE_NOT_FOUND');
    await expect(site['workspace.html.read'](read)).resolves.toMatchObject({
      bytes: Buffer.from('ont')
    });
    const resource = await lease.preview!.get(identity.previewId).resolve('data.txt');
    await writeFile(join(root, 'replacement.txt'), 'changed');
    await utimes(join(root, 'replacement.txt'), 1000, 1000);
    await rename(join(root, 'replacement.txt'), join(root, 'data.txt'));
    await expect(resource.read(0, 7)).rejects.toThrow('FILE_PREVIEW_UNAVAILABLE');
    const next = 'preview-next';
    await site['workspace.html.preview']({ ...page, previewId: next });
    await site['workspace.html.preview']({ ...identity, action: 'close' });
    expect(() => site['workspace.html.read'](read)).toThrow('FILE_PREVIEW_UNAVAILABLE');
    await expect(site['workspace.html.read']({ ...read, previewId: next })).resolves.toMatchObject({
      bytes: Buffer.from('han')
    });
    const slot = lease.preview!;
    const handover = (
      id: string,
      user = 7,
      generation = 'generation',
      receipt = identity.watchId
    ) =>
      watch.create(
        'w',
        id,
        'actor',
        identity.workbenchConnectionId,
        generation,
        lease.topics,
        false,
        user,
        receipt
      );
    handover('watch-two');
    const current = handover('watch-three');
    expect(current.preview).toBe(slot);
    await expect(site['workspace.html.read']({ ...read, previewId: next })).resolves.toMatchObject({
      bytes: Buffer.from('han')
    });
    watch.remove('w', watch.key(identity));
    expect(() => slot.get(next)).toThrow('FILE_PREVIEW_UNAVAILABLE');
    for (const reason of ['user', 'generation', 'expiry', 'receipt']) {
      const original = handover(identity.watchId);
      await site['workspace.html.preview'](page);
      const old = original.preview!;
      if (reason === 'expiry') original.expiresAt = 0;
      const replacement = handover(
        'watch-other',
        reason === 'user' ? 8 : 7,
        reason === 'generation' ? 'new' : 'generation',
        reason === 'receipt' ? 'unrelated' : identity.watchId
      );
      expect(replacement.preview).toBeUndefined();
      expect(() => old.get(identity.previewId)).toThrow('FILE_PREVIEW_UNAVAILABLE');
      expect(() => site['workspace.html.read'](read)).toThrow('WORKSPACE_WATCH_NOT_FOUND');
    }
  } finally {
    watch.clearAll();
  }
});
