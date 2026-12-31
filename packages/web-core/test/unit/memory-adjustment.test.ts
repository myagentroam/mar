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
