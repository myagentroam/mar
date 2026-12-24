import { HtmlPreviewPages } from '../../src/service/html-preview-site.js';
import { workspaceHtmlOperations } from '../../src/workspace/workspace-html-preview.js';
import { mkdtemp, mkdir, rm, symlink, writeFile, rename } from 'node:fs/promises';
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

it('isolates page subscriptions and releases their listeners independently of workbench watches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-site-'));
  directories.push(root);
  const outside = await mkdtemp(join(tmpdir(), 'workspace-other-'));
  directories.push(outside);
  await writeFile(join(root, 'index.html'), '<h1>Site</h1>');
  await writeFile(join(root, 'data.txt'), 'content');
  await writeFile(join(outside, 'outside.txt'), 'private');
  await symlink(join(outside, 'outside.txt'), join(root, 'escape.txt'));
  const pages = new HtmlPreviewPages();
  const site = workspaceHtmlOperations(
    { requireWorkspace: (id) => ({ id, path: root }) as never },
    pages
  );
  const read = {
    __requestUserId: 7,
    workspaceId: 'w',
    previewId: 'page-123',
    path: 'data.txt',
    offset: 1,
    limit: 3
  };
  try {
    await expect(site['workspace.html.read'](read)).resolves.toMatchObject({
      bytes: Buffer.from('ont')
    });
    await expect(site['workspace.html.read']({ ...read, path: 'escape.txt' })).rejects.toThrow(
      'FILE_PATH_ESCAPE'
    );
    expect(() => site['workspace.html.read']({ ...read, workspaceId: 'other' })).toThrow(
      'FILE_PREVIEW_UNAVAILABLE'
    );
    const other = { ...read, previewId: 'page-456' };
    await site['workspace.html.read'](other);
    // A reconnect can arrive before the previous long poll times out.
    const notifications = Promise.all(
      [read, read, other].map((input) => site['workspace.html.preview'](input))
    );
    await writeFile(join(root, 'temp'), 'changed');
    await rename(join(root, 'temp'), join(root, 'data.txt'));
    await expect(notifications).resolves.toEqual([
      { changed: true },
      { changed: true },
      { changed: true }
    ]);
    await expect(site['workspace.html.read'](read)).resolves.toMatchObject({
      bytes: Buffer.from('han')
    });
    pages.clear('w');
    await expect(site['workspace.html.preview'](read)).resolves.toEqual({ changed: true });
  } finally {
    pages.clear();
  }
});
