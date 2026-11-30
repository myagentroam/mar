import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFilePreviewService, resolvePreviewKind } from '@myagentroam/mar-file-preview';

const { load } = vi.hoisted(() => ({ load: vi.fn(async () => ({ name: 'TestRenderer' })) }));
vi.mock('../../../mar-file-preview/src/providers/built-in-providers.js', () => ({
  builtInProviders: { image: { load }, pdf: { load }, markdown: { load } }
}));

afterEach(() => {
  vi.restoreAllMocks();
  load.mockClear();
});

describe('File Preview provider sessions', () => {
  it('routes known types and does not read or load unsupported formats', async () => {
    expect(resolvePreviewKind({ name: 'sound.WEBM' })).toBe('video');
    expect(resolvePreviewKind({ name: 'unknown', mimeType: 'application/pdf' })).toBe('pdf');
    expect(resolvePreviewKind({ name: 'notes.md', mimeType: 'text/plain' })).toBe('markdown');
    const preview = createFilePreviewService();
    const read = vi.fn(async () => new File(['text'], 'site.html', { type: 'text/html' }));
    await preview.open(read, { name: 'site.html' });
    expect(preview.state.value.status).toBe('unsupported');
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('owns local File object URLs, not caller-supplied URLs', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owned');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const preview = createFilePreviewService();
    const file = new File(['content'], 'manual.pdf');
    await preview.open(file);
    expect(create).toHaveBeenCalledWith(file);
    expect(preview.state.value.renderer?.content).toEqual({ type: 'url', url: 'blob:owned' });
    preview.ready(preview.state.value.renderer!.id);
    expect(preview.state.value.status).toBe('ready');
    await preview.open({ type: 'url', url: 'blob:borrowed' }, { name: 'other.pdf' });
    expect(preview.state.value.status).toBe('loading');
    preview.close();
    expect(revoke.mock.calls).toEqual([['blob:owned']]);
  });

  it('cancels a superseded read and ignores its late results', async () => {
    const preview = createFilePreviewService();
    const read = Promise.withResolvers<Blob>();
    let signal: AbortSignal | undefined;
    const previous = preview.open(
      (current) => {
        signal = current;
        return read.promise;
      },
      { name: 'previous.pdf' }
    );
    await preview.open({ type: 'url', url: '/photo.png' }, { name: 'photo.png' });
    expect(signal?.aborted).toBe(true);
    const renderer = preview.state.value.renderer!;
    read.resolve(new Blob(['late']));
    await previous;
    expect(preview.state.value.renderer).toBe(renderer);
    preview.fail(renderer.id - 1);
    expect(preview.state.value.renderer).toBe(renderer);
    preview.close();
    expect(renderer.signal.aborted).toBe(true);
  });

  it('retries a failed supplied source without any download operation', async () => {
    const preview = createFilePreviewService();
    const source = vi
      .fn<() => Promise<{ type: 'url'; url: string }>>()
      .mockRejectedValueOnce(new Error('source unavailable'))
      .mockResolvedValueOnce({ type: 'url', url: '/photo.png' });
    await preview.open(source, { name: 'photo.png' });
    expect(preview.state.value.status).toBe('error');
    preview.retry();
    await vi.waitFor(() => expect(preview.state.value.renderer?.kind).toBe('image'));
    expect(source).toHaveBeenCalledTimes(2);
    preview.close();
  });

  it('updates active Markdown text without remounting the reading surface', async () => {
    const preview = createFilePreviewService();
    const target = { name: 'notes.md' };
    await preview.open({ type: 'markdown', text: 'old' }, target);
    const previous = preview.state.value.renderer!;
    preview.ready(previous.id);
    await preview.open({ type: 'markdown', text: 'new' }, target);
    expect(preview.state.value.status).toBe('ready');
    expect(preview.state.value.renderer).toMatchObject({
      id: previous.id,
      signal: previous.signal,
      content: { type: 'markdown', text: 'new' }
    });
    expect(load).toHaveBeenCalledTimes(1);
    preview.close();
  });
});
