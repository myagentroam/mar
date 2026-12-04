import { expect, it, vi } from 'vitest';
import type { ConversationItem } from '../../src/model/workbench.js';
import { readCollaborationMessagePreview } from '../../src/service/collaboration-message-preview.js';

const sessionId = 'session-a';

function item(id: string, kind: string, text: string, parentItemId?: string): ConversationItem {
  return {
    id,
    kind,
    status: 'COMPLETED',
    payload: { text },
    ...(parentItemId && { parentItemId })
  };
}

function page(items: ConversationItem[], nextCursor: string | null, id = sessionId) {
  return {
    unit: 'SEGMENT',
    nextCursor,
    segments: [
      {
        id: 'segment',
        turnId: 'turn',
        sessionId: id,
        index: 0,
        runId: null,
        status: 'SUCCEEDED',
        startedAt: 777,
        items
      }
    ]
  };
}

it('reads only the selected session and uses history order to select the latest top-level Agent text', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(
      page(
        [
          { ...item('old', 'assistant_message', 'Old reply'), startedAt: 900 },
          item('latest', 'assistant_message', 'Latest reply'),
          item('reasoning', 'reasoning', 'Not a reply'),
          item('nested', 'assistant_message', 'Nested output', 'tool'),
          item('empty', 'assistant_message', '  '),
          item('user', 'user_message', 'User input'),
          item('tool', 'tool_call', 'Tool result')
        ],
        'before'
      )
    );
  const { signal } = new AbortController();
  await expect(
    readCollaborationMessagePreview(request, 'node-a', sessionId, signal)
  ).resolves.toEqual({
    kind: 'message',
    text: 'Latest reply',
    at: 777
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    '/api/agent-sessions/session-a/turns?nodeId=node-a&limit=6&unit=SEGMENT',
    { signal }
  );
});

it('looks back one bounded page and distinguishes empty history from an incomplete scan', async () => {
  const { signal } = new AbortController();
  const recent = page([item('tool', 'tool_call', 'Tool result')], 'opaque+cursor');
  const request = vi
    .fn()
    .mockResolvedValueOnce(recent)
    .mockResolvedValueOnce(page([item('reply', 'assistant_message', 'Earlier reply')], null))
    .mockResolvedValueOnce(recent)
    .mockResolvedValueOnce(page([], 'older'))
    .mockResolvedValueOnce(page([], null));
  const read = () => readCollaborationMessagePreview(request, 'node-a', sessionId, signal);
  await expect(read()).resolves.toMatchObject({ kind: 'message', text: 'Earlier reply' });
  expect(request).toHaveBeenNthCalledWith(
    2,
    '/api/agent-sessions/session-a/turns?nodeId=node-a&limit=3&unit=SEGMENT&cursor=opaque%2Bcursor',
    { signal }
  );
  await expect(read()).resolves.toEqual({ kind: 'window-exhausted' });
  expect(request).toHaveBeenCalledTimes(4);
  await expect(read()).resolves.toEqual({ kind: 'empty' });
});

it('rejects history for a different session and never reads another page after cancellation', async () => {
  const abort = new AbortController();
  const request = vi.fn().mockResolvedValue(page([], null, 'other-session'));
  await expect(
    readCollaborationMessagePreview(request, 'node-a', sessionId, abort.signal)
  ).rejects.toThrow(/selected history/);
  request.mockImplementationOnce(async () => {
    abort.abort();
    return page([], 'older');
  });
  await expect(
    readCollaborationMessagePreview(request, 'node-a', sessionId, abort.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(2);
});
