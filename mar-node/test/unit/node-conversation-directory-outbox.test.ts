import type { ConversationDirectoryChange } from '@myagentroam/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationDirectoryOutbox } from '../../src/hosting/conversation-directory-outbox.js';
import type { ConversationStore } from '../../src/hosting/conversation-store.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Node conversation directory outbox', () => {
  it('retries an unacknowledged conversation without blocking other conversations and clears timers on disconnect or disposal', async () => {
    vi.useFakeTimers();
    const first = createdChange('conversation-a', 1, 'request-a');
    const second = { ...first, kind: 'activity', version: 2, lastActivityAt: 2_000 } as const;
    const other = createdChange('conversation-b', 1, 'request-b');
    const queue: ConversationDirectoryChange[] = [first, second, other];
    const store = {
      pendingDirectoryChanges() {
        const seen = new Set<string>();
        return queue.filter((change) => {
          if (seen.has(change.conversationId)) return false;
          seen.add(change.conversationId);
          return true;
        });
      },
      acknowledgeDirectoryChange(conversationId: string, version: number) {
        const index = queue.findIndex(
          (change) => change.conversationId === conversationId && change.version === version
        );
        if (index === -1) return false;
        queue.splice(index, 1);
        return true;
      }
    };
    let connected = true;
    let sequence = 0;
    const send = vi.fn((_type: string, _payload: unknown) => `request-${++sequence}`);
    const outbox = new ConversationDirectoryOutbox({
      store: store as unknown as ConversationStore,
      connected: () => connected,
      send
    });

    outbox.connected();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toEqual(first);
    expect(
      outbox.acknowledge({ conversationId: first.conversationId, version: 1 }, 'wrong-reply')
    ).toBe(false);
    expect(
      outbox.acknowledge({ conversationId: first.conversationId, version: 2 }, 'request-1')
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1]).toEqual(other);
    expect(
      outbox.acknowledge({ conversationId: other.conversationId, version: 1 }, 'request-2')
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[1]).toEqual(first);
    expect(
      outbox.acknowledge({ conversationId: first.conversationId, version: 1 }, 'request-3')
    ).toBe(true);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[3]?.[1]).toEqual(second);

    // A is deferred after the second missing ack; disconnect cancels that retry timer.
    await vi.advanceTimersByTimeAsync(5_000);
    outbox.disconnected();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(4);
    connected = true;
    outbox.connected();
    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls[4]?.[1]).toEqual(second);

    // The ack timer is also cancelled on disconnect, and disposal permanently releases timers.
    outbox.disconnected();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(5);
    outbox.connected();
    expect(send).toHaveBeenCalledTimes(6);
    expect(send.mock.calls[5]?.[1]).toEqual(second);
    outbox.dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    outbox.connected();
    expect(send).toHaveBeenCalledTimes(6);
    expect(queue).toEqual([second]);
  });

  it('advances only after the exact replyTo and matching conversation version are acknowledged', () => {
    const first = createdChange('conversation-ack', 1, 'request-ack');
    const second = { ...first, kind: 'activity', version: 2, lastActivityAt: 3_000 } as const;
    const queue: ConversationDirectoryChange[] = [first, second];
    const store = inMemoryStore(queue);
    let sequence = 0;
    const send = vi.fn((_type: string, _payload: unknown) => `reply-${++sequence}`);
    const outbox = new ConversationDirectoryOutbox({
      store: store as unknown as ConversationStore,
      connected: () => true,
      send
    });

    outbox.connected();
    expect(send).toHaveBeenCalledOnce();
    expect(
      outbox.acknowledge({ conversationId: 'other-conversation', version: 1 }, 'reply-1')
    ).toBe(false);
    expect(store.acknowledgeDirectoryChange).not.toHaveBeenCalled();
    expect(
      outbox.acknowledge({ conversationId: first.conversationId, version: 1 }, 'reply-1')
    ).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1]).toEqual(second);
    outbox.dispose();
  });
});

function createdChange(
  conversationId: string,
  version: number,
  clientRequestId: string
): ConversationDirectoryChange {
  return {
    kind: 'created',
    conversationId,
    version,
    userId: conversationId === 'conversation-b' ? 8 : 7,
    templateId: 'template-1',
    clientRequestId,
    createdAt: 1_000,
    templateName: 'Research'
  };
}

function inMemoryStore(queue: ConversationDirectoryChange[]) {
  return {
    pendingDirectoryChanges() {
      const seen = new Set<string>();
      return queue.filter((change) => {
        if (seen.has(change.conversationId)) return false;
        seen.add(change.conversationId);
        return true;
      });
    },
    acknowledgeDirectoryChange: vi.fn((conversationId: string, version: number) => {
      const index = queue.findIndex(
        (change) => change.conversationId === conversationId && change.version === version
      );
      if (index === -1) return false;
      queue.splice(index, 1);
      return true;
    })
  };
}
