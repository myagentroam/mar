import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readWorkspaceDirectFileMetadata,
  readGitDirectFileMetadata,
  readWorkspaceDirectFileRange
} from '../../src/service/workspace-direct-file-read-service.js';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl
} from '../../src/service/workspace-direct-object-url-service.js';
import { downloadWorkspaceFileToBrowser } from '../../src/service/workspace-direct-download-stream-service.js';

const resource = {
  kind: 'WORKSPACE_FILE' as const,
  workspaceId: 'workspace/one',
  path: 'assets/image.bin',
  repositoryPath: '',
  worktreePath: '/linked tree'
};
const identity = { size: 3, revision: 'revision-7' };

function stubPreviewStorage(getFile: () => Promise<File>) {
  const removeEntry = vi.fn(async () => undefined);
  const writable = {
    write: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined)
  };
  const managed = {
    entries: () => [],
    removeEntry,
    getFileHandle: async () => ({ createWritable: async () => writable, getFile })
  };
  vi.stubGlobal('navigator', {
    locks: { request: async (_name: string, run: () => Promise<void>) => run() },
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => ({ getDirectoryHandle: async () => managed })
      })
    }
  });
  return { removeEntry, writable };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Workspace direct file operations', () => {
  it('passes preview cancellation through metadata and prevents a transfer after late metadata', async () => {
    const controller = new AbortController();
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ file: identity }));
    await readWorkspaceDirectFileMetadata({
      request,
      nodeId: 'node',
      resource,
      signal: controller.signal
    });
    expect(request.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    let release!: (value: typeof identity) => void;
    const direct = { download: vi.fn() };
    const reading = readWorkspaceDirectFileRange({
      direct,
      nodeId: 'node',
      nodeGeneration: 'generation',
      resource,
      fileName: 'image.bin',
      offset: 0,
      length: 3,
      signal: controller.signal,
      metadata: () =>
        new Promise((resolve) => {
          release = resolve;
        })
    });
    controller.abort();
    release(identity);
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(direct.download).not.toHaveBeenCalled();
  });

  it('preserves explicit Workspace targets and parses the same metadata body as standalone', async () => {
    const request = vi.fn(async (_path: string) => ({ file: identity }));
    await expect(
      readWorkspaceDirectFileMetadata({ request, nodeId: 'node-1', resource })
    ).resolves.toEqual(identity);
    const url = new URL(request.mock.calls[0]![0]!, 'http://test.local');
    expect(url.pathname).toBe('/api/workspaces/workspace%2Fone/files/direct-metadata');
    expect([...url.searchParams]).toEqual([
      ['nodeId', 'node-1'],
      ['path', resource.path],
      ['repositoryPath', ''],
      ['worktreePath', '/linked tree']
    ]);
  });

  it('keeps Git commit and refs distinct from the Workspace resource', async () => {
    const request = vi.fn(async (_path: string) => ({ file: identity }));
    const gitResource = {
      kind: 'GIT_COMMIT_BLOB' as const,
      workspaceId: resource.workspaceId,
      path: resource.path,
      commit: 'branch/topic',
      repositoryPath: 'nested/repo'
    };
    await expect(
      readGitDirectFileMetadata({
        request,
        nodeId: 'node-2',
        resource: gitResource,
        refs: ['refs/heads/main', 'refs/tags/v1']
      })
    ).resolves.toEqual(identity);
    const url = new URL(request.mock.calls[0]![0], 'http://test.local');
    expect(url.pathname).toBe(
      '/api/workspaces/workspace%2Fone/git/commits/branch%2Ftopic/files/direct-metadata'
    );
    expect(url.searchParams.get('repositoryPath')).toBe('nested/repo');
    expect(url.searchParams.getAll('refs')).toEqual(['refs/heads/main', 'refs/tags/v1']);
    expect(url.searchParams.get('nodeId')).toBe('node-2');
    expect(url.searchParams.get('path')).toBe(resource.path);
  });

  it.each([{}, { file: { size: '3', revision: 'r' } }, { file: { size: 3 } }])(
    'returns unavailable for malformed metadata %j without swallowing request errors',
    async (body) => {
      await expect(
        readWorkspaceDirectFileMetadata({ request: async () => body, nodeId: 'node', resource })
      ).resolves.toBeUndefined();
      await expect(
        readWorkspaceDirectFileMetadata({
          request: async () => {
            throw new Error('HTTP_403');
          },
          nodeId: 'node',
          resource
        })
      ).rejects.toThrow('HTTP_403');
    }
  );

  it('binds late metadata and Range bytes to the captured resource and generation', async () => {
    let release!: (value: typeof identity) => void;
    const metadata = () =>
      new Promise<typeof identity>((resolve) => {
        release = resolve;
      });
    const direct = {
      download: vi.fn(async (input) => {
        expect(input).toMatchObject({
          nodeId: 'node-old',
          nodeGeneration: 'generation-old',
          descriptor: {
            resource,
            revision: identity.revision,
            size: 3,
            range: { offset: 1, length: 2 }
          }
        });
        await input.sink.write(new Uint8Array([8, 9]));
        await input.sink.close();
      })
    };
    const read = readWorkspaceDirectFileRange({
      direct,
      nodeId: 'node-old',
      nodeGeneration: 'generation-old',
      resource,
      fileName: 'image.bin',
      offset: 1,
      length: 20,
      metadata
    });
    expect(direct.download).not.toHaveBeenCalled();
    release(identity);
    await expect(read).resolves.toEqual({
      ...identity,
      offset: 1,
      nextOffset: null,
      bytes: new Uint8Array([8, 9])
    });
  });

  it('does not keep partial Range output after a body failure or integrity failure', async () => {
    for (const fail of [true, false]) {
      const direct = {
        download: vi.fn(async (input) => {
          await input.sink.write(new Uint8Array([1]));
          if (fail) throw new Error('BODY_FAILED');
        })
      };
      await expect(
        readWorkspaceDirectFileRange({
          direct,
          nodeId: 'node',
          nodeGeneration: 'old',
          resource,
          fileName: 'image.bin',
          offset: 0,
          length: 3,
          metadata: async () => identity
        })
      ).rejects.toThrow(fail ? 'BODY_FAILED' : 'DIRECT_INTEGRITY_FAILED');
    }
  });

  it('retains preview ownership on success and removes temporary output on body failure', async () => {
    const { removeEntry, writable } = stubPreviewStorage(
      async () => new File(['abc'], 'image.bin')
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owned-preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const download = vi.fn<Parameters<typeof readWorkspaceFileObjectUrl>[2]>((sink) =>
      sink.close()
    );
    const read = () => readWorkspaceFileObjectUrl('image.bin', undefined, download);
    await expect(read()).resolves.toBe('blob:owned-preview');
    expect(removeEntry).not.toHaveBeenCalled();
    revokeWorkspaceDirectObjectUrl('blob:owned-preview');
    await Promise.resolve();
    expect(removeEntry).toHaveBeenCalledOnce();
    download.mockRejectedValueOnce(new Error('BODY_FAILED'));
    await expect(read()).rejects.toThrow('BODY_FAILED');
    expect(writable.abort).toHaveBeenCalledOnce();
    expect(removeEntry).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'removes cancelled staging before publishing a URL (closed=%s)',
    async (closed) => {
      const controller = new AbortController();
      const getFile = vi.fn(async () => new File(['abc'], 'image.png'));
      const { removeEntry, writable } = stubPreviewStorage(getFile);
      const createUrl = vi.spyOn(URL, 'createObjectURL');
      await expect(
        readWorkspaceFileObjectUrl('image.png', controller.signal, async (sink) => {
          await sink.write(Uint8Array.of(1, 2, 3));
          if (closed) await sink.close();
          controller.abort();
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(writable.abort).toHaveBeenCalledTimes(closed ? 0 : 1);
      expect(removeEntry).toHaveBeenCalledOnce();
      expect(getFile).not.toHaveBeenCalled();
      expect(createUrl).not.toHaveBeenCalled();
    }
  );

  it.each([
    'before-start',
    'after-start',
    'cancel',
    'cancel-at-close',
    'window-close',
    'not-started',
    'success'
  ] as const)('does not replay the browser download at %s', async (phase) => {
    const onStarted = vi.fn();
    const ports: MessagePort[] = [];
    const owner = new AbortController();
    const click = vi.fn();
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: {
          postMessage(_value: unknown, transferred: MessagePort[]) {
            const port = transferred[0]!;
            ports.push(port);
            port.onmessage = (event) => {
              if (event.data.type !== 'close') return;
              if (phase === 'window-close') return owner.abort();
              if (phase === 'success') port.postMessage({ type: 'finished' });
              else
                port.postMessage({
                  type: 'cancel',
                  reason:
                    phase === 'not-started'
                      ? 'DIRECT_DOWNLOAD_NOT_STARTED'
                      : 'DIRECT_DOWNLOAD_CANCELLED'
                });
            };
            port.postMessage({ type: 'created' });
            port.postMessage({ type: 'pull' });
          }
        }
      }
    });
    vi.stubGlobal('document', {
      body: { append: vi.fn() },
      createElement: () => ({
        style: {},
        click,
        remove: vi.fn()
      })
    });
    const download = vi.fn<Parameters<typeof downloadWorkspaceFileToBrowser>[0]['download']>(
      async (sink, signal) => {
        if (phase === 'before-start') throw new Error('PREPARE_FAILED');
        if (phase === 'cancel') {
          const cancelled = new Promise<void>((resolve) =>
            signal!.addEventListener('abort', () => resolve(), { once: true })
          );
          ports[0]!.postMessage({ type: 'cancel', reason: 'DIRECT_DOWNLOAD_CANCELLED' });
          await cancelled;
          throw new Error('CANCELLED');
        }
        if (phase !== 'not-started') await sink.write(new Uint8Array([1, 2, 3]));
        if (phase === 'after-start') throw new Error('CONSUMER_FAILED');
        await sink.close();
      }
    );
    try {
      const result = downloadWorkspaceFileToBrowser({
        fileName: 'image.bin',
        onStarted,
        signal: owner.signal,
        size: phase === 'not-started' ? 0 : identity.size,
        activeWorker: async () => navigator.serviceWorker.controller ?? undefined,
        download
      });
      if (phase === 'before-start') await expect(result).rejects.toThrow('PREPARE_FAILED');
      else if (phase === 'after-start') await expect(result).rejects.toThrow('CONSUMER_FAILED');
      else if (phase === 'window-close')
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      else if (phase === 'not-started')
        await expect(result).rejects.toMatchObject({
          name: 'Error',
          message: 'DIRECT_DOWNLOAD_NOT_STARTED'
        });
      else await expect(result).resolves.toBe(phase === 'success' ? 'COMPLETED' : 'CANCELLED');
      expect(onStarted).toHaveBeenCalledTimes(
        ['before-start', 'cancel', 'not-started'].includes(phase) ? 0 : 1
      );
      expect(click).toHaveBeenCalledTimes(phase === 'before-start' || phase === 'cancel' ? 0 : 1);
      expect(download).toHaveBeenCalledOnce();
    } finally {
      for (const port of ports) port.close();
    }
  });
});
