import { ApiError } from '../../src/util/api-error.js';
import { effectScope } from 'vue';
import { AuthenticationContextChangedError } from '../../src/service/workbench-http-service.js';
import { createMemoryAdjustment } from '../../src/service/memory-adjustment-service.js';
import { expect, it, vi } from 'vitest';
import { readAdjustment, summaryDelta } from '../../src/service/memory-adjustment-service.js';
function response(text: string) {
  const stream = new ReadableStream({
    start(c) {
      for (const byte of new TextEncoder().encode(text)) c.enqueue(new Uint8Array([byte]));
      c.close();
    }
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
}
it('reports actual phases and requires the terminal result even across split UTF-8 frames', async () => {
  const progress = vi.fn();
  const text = '{"phase":"reviewing"}\n';
  await expect(
    readAdjustment(
      response(
        text +
          '{"result":{"revision":2,"personalEnabled":true,"systemEnabled":true,"summary":"中文"}}\n'
      ),
      progress
    )
  ).resolves.toMatchObject({ summary: '中文' });
  expect(progress).toHaveBeenCalledWith('reviewing');
  await expect(readAdjustment(response(text), progress)).rejects.toThrow('MEMORY_RESULT_MISSING');
  await expect(
    readAdjustment(response('{"error":{"code":"MEMORY_TIMEOUT","status":504}}\n'), progress)
  ).rejects.toMatchObject({ code: 'MEMORY_TIMEOUT' });
});
it('counts changes by final section and topic, ignoring bullet order', () => {
  expect(
    summaryDelta('# About me\n- A\n- B\n\n## X\n- C', '# About me\n- B\n- A\n\n## Y\n- C')
  ).toEqual({ added: 1, removed: 1 });
});
it('rejects incomplete snapshots before clearing the request', async () => {
  for (const res of [response('{"result":{"revision":2}}\n'), Response.json({ revision: 2 })])
    await expect(readAdjustment(res, vi.fn())).rejects.toThrow('MEMORY_RESULT_MISSING');
});
const snapshot = { systemEnabled: true, personalEnabled: true, revision: 1, summary: 'old' };
it.each([undefined, 'pine'])(
  'reconciles an uncertain write via GET only, preserving input and preventing concurrent writes (%s)',
  async (project) => {
    vi.useFakeTimers();
    const scope = effectScope();
    try {
      const request = vi
        .fn()
        .mockResolvedValueOnce(snapshot)
        .mockRejectedValueOnce(new TypeError('lost response'))
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockResolvedValueOnce({ ...snapshot, revision: 2, summary: 'saved' });
      const editor = scope.run(() => createMemoryAdjustment(request, project))!;
      await editor.load();
      editor.draft.value = 'change';
      await Promise.all([editor.send(), editor.send()]);
      expect(editor.data.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3000);
      expect(editor.data.value?.summary).toBe('saved');
      expect(editor.draft.value).toBe('change');
      expect(editor.notice.value).toBe('reconciled');
      expect(request.mock.calls.map(([path, init]) => [path, init.method ?? 'GET'])).toEqual(
        ['GET', 'POST', 'GET', 'GET'].map((method) => [
          project ? '/api/conversation-projects/pine/memory' : '/api/memory',
          method
        ])
      );
      await vi.advanceTimersByTimeAsync(60000);
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      scope.stop();
      vi.useRealTimers();
    }
  }
);
it('recovers a stalled saving response without retrying the adjustment', async () => {
  vi.useFakeTimers();
  const scope = effectScope();
  try {
    const request = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(
        (_path, init) =>
          new Promise((_, reject) =>
            init.signal.addEventListener('abort', () => reject(init.signal.reason))
          )
      )
      .mockResolvedValueOnce(snapshot);
    const editor = scope.run(() => createMemoryAdjustment(request))!;
    await editor.load();
    editor.draft.value = 'change';
    const pending = editor.send();
    await vi.advanceTimersByTimeAsync(160000);
    await pending;
    expect(editor.busy.value).toBe(false);
    expect(editor.notice.value).toBe('reconciled');
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    scope.stop();
    vi.useRealTimers();
  }
});
it('does not recover under a different account or after leaving the page', async () => {
  vi.useFakeTimers();
  const scope = effectScope();
  try {
    const request = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new AuthenticationContextChangedError());
    const editor = scope.run(() => createMemoryAdjustment(request))!;
    await editor.load();
    editor.draft.value = 'test';
    await editor.send();
    expect(request).toHaveBeenCalledTimes(2);
    scope.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
    vi.useRealTimers();
  }
});

it('cancels pending recovery on identity change and does not retry missing projects', async () => {
  vi.useFakeTimers();
  const scope = effectScope();
  try {
    const user = new AbortController();
    const request = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(
        new ApiError(
          'CONVERSATION_PROJECT_NOT_FOUND',
          'missing',
          {},
          undefined,
          undefined,
          undefined,
          404
        )
      );
    const personal = scope.run(() => createMemoryAdjustment(request, undefined, user.signal))!;
    await personal.load();
    user.abort();
    const project = scope.run(() => createMemoryAdjustment(request, 'gone'))!;
    await project.load();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
    vi.useRealTimers();
  }
});
