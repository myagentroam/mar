import { describe, expect, it, vi } from 'vitest';
import {
  encodeNodeStreamFrame,
  NODE_RELAY_WINDOW_BYTES as expanded,
  type NodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';
import { NodeStreamRelay } from '../../src/node-stream-relay.js';

describe('Node stream relay', () => {
  it('reserves extra credit across clients, falls back without rejection and reuses released capacity', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const relay = new NodeStreamRelay(node, { perClient: 2, perNode: 4 }, 1);
    const open = async (adaptive: boolean) => {
      const client = vi.fn<(frame: NodeStreamFrame) => void>();
      const port = relay.attachClient(client, async () => ({ grant: 'admitted' }), adaptive);
      port.receive(
        encodeNodeStreamFrame({ type: 'OPEN', streamId: 1, kind: 'file', grant: 'client' })
      );
      await Promise.resolve();
      return { client, port, request: node.mock.calls.at(-1)![0] };
    };
    const legacy = await open(false);
    expect(legacy.request).not.toHaveProperty('relayWindow');
    const a = await open(true);
    expect(a.request).toMatchObject({ type: 'OPEN', relayWindow: expanded, streamId: 2 });
    relay.receiveNode(
      encodeNodeStreamFrame({ type: 'OPENED', streamId: 2, relayWindow: expanded })
    );
    const b = await open(true);
    expect(b.request).not.toHaveProperty('relayWindow');
    relay.receiveNode(
      encodeNodeStreamFrame({ type: 'OPENED', streamId: 3, relayWindow: expanded })
    );
    expect(b.client).toHaveBeenCalledExactlyOnceWith({
      type: 'RESET',
      streamId: 1,
      code: 'NODE_STREAM_STATE_INVALID'
    });
    const data = encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: new Uint8Array(32768) });
    for (let n = 0; n < 32; n++) a.port.receive(data);
    expect(a.client).toHaveBeenCalledOnce();
    a.port.receive(data);
    expect(a.client).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'RESET' }));
    const c = await open(true);
    expect(c.request).toMatchObject({ relayWindow: expanded });
    relay.close();
  });

  it('holds only consumed credit under pressure, splitting it on drain and dropping it on reset', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const client = vi.fn<(frame: NodeStreamFrame) => void>();
    const relay = new NodeStreamRelay(node, { perClient: 1, perNode: 1 }, 1);
    const port = relay.attachClient(client, async () => ({ grant: 'grant' }), true);
    port.receive(
      encodeNodeStreamFrame({ type: 'OPEN', streamId: 1, kind: 'file', grant: 'client' })
    );
    await Promise.resolve();
    relay.receiveNode(
      encodeNodeStreamFrame({ type: 'OPENED', streamId: 1, relayWindow: expanded })
    );
    relay.setNodePressure(true);
    const data = encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: new Uint8Array(32768) });
    const feedback = encodeNodeStreamFrame({ type: 'WINDOW', streamId: 1, bytes: 131072 });
    for (let i = 0; i < 12; i++) port.receive(data);
    for (let i = 0; i < 3; i++) relay.receiveNode(feedback);
    expect(client).toHaveBeenCalledOnce();
    relay.setNodePressure(false);
    expect(client.mock.calls.slice(1).map(([f]) => f)).toEqual(
      [262144, 131072].map((bytes) => ({ type: 'WINDOW', streamId: 1, bytes }))
    );
    port.setPressure(true);
    for (let i = 0; i < 4; i++) relay.receiveNode(data);
    port.receive(feedback);
    port.receive(feedback);
    expect(client).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'RESET' }));
    port.setPressure(false);
    expect(node.mock.calls.some(([f]) => f.type === 'WINDOW')).toBe(false);
    relay.close();
  });

  it('rejects a Direct-only expanded window on Relay before forwarding OPENED', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const client = vi.fn<(frame: NodeStreamFrame) => void>();
    const relay = new NodeStreamRelay(node, { perClient: 1, perNode: 1 });
    const port = relay.attachClient(client, async () => ({ grant: 'grant' }));
    port.receive(
      encodeNodeStreamFrame({ type: 'OPEN', streamId: 1, kind: 'file', grant: 'ticket' })
    );
    await vi.waitFor(() => expect(node).toHaveBeenCalledOnce());
    relay.receiveNode(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1, adaptive: true }));
    expect(client).toHaveBeenCalledExactlyOnceWith({
      type: 'RESET',
      streamId: 1,
      code: 'NODE_STREAM_STATE_INVALID'
    });
    relay.close();
  });

  it('forwards the final FIN before the authorization owner can observe it as revocation', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const client = vi.fn<(frame: NodeStreamFrame) => void>();
    const onEnd = vi.fn();
    const owner = new AbortController();
    const relay = new NodeStreamRelay(node, { perClient: 1, perNode: 1 });
    const port = relay.attachClient(client, async (_request, signal) => {
      signal.addEventListener('abort', () => owner.abort(), { once: true });
      return { grant: 'node-grant', revoked: owner.signal, onEnd };
    });
    port.receive(
      encodeNodeStreamFrame({ type: 'OPEN', kind: 'file-upload', grant: 'ticket', streamId: 1 })
    );
    await vi.waitFor(() =>
      expect(node).toHaveBeenCalledWith({
        type: 'OPEN',
        kind: 'file-upload',
        grant: 'node-grant',
        streamId: 1
      })
    );
    relay.receiveNode(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }));
    port.receive(encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }));
    relay.receiveNode(encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }));
    expect(owner.signal.aborted).toBe(true);
    expect(client.mock.calls.map(([frame]) => frame.type)).toEqual(['OPENED', 'FIN']);
    expect(node.mock.calls.map(([frame]) => frame.type)).toEqual(['OPEN', 'FIN']);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(undefined);
    relay.close();
  });

  it('resets only the revoked stream, leaving the carrier usable', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const client = vi.fn<(frame: NodeStreamFrame) => void>();
    const owner = new AbortController();
    const relay = new NodeStreamRelay(node, { perClient: 2, perNode: 2 });
    const port = relay.attachClient(client, async ({ grant }) =>
      grant === 'revocable' ? { grant, revoked: owner.signal } : { grant }
    );
    port.receive(
      encodeNodeStreamFrame({
        type: 'OPEN',
        kind: 'file-download',
        grant: 'revocable',
        streamId: 1
      })
    );
    port.receive(
      encodeNodeStreamFrame({ type: 'OPEN', kind: 'terminal', grant: 'terminal', streamId: 2 })
    );
    await vi.waitFor(() => expect(node).toHaveBeenCalledTimes(2));
    relay.receiveNode(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }));
    relay.receiveNode(encodeNodeStreamFrame({ type: 'OPENED', streamId: 2 }));
    owner.abort();
    const reset = { type: 'RESET', streamId: 1, code: 'RESOURCE_DENIED' };
    expect(node).toHaveBeenLastCalledWith(reset);
    expect(client).toHaveBeenLastCalledWith(reset);
    const data = { type: 'DATA', streamId: 2, bytes: Uint8Array.of(1) } as const;
    relay.receiveNode(encodeNodeStreamFrame(data));
    expect(client).toHaveBeenLastCalledWith(data);
    relay.close();
  });

  it('maps the same stream ID from two client carriers to distinct Node IDs', async () => {
    const node = vi.fn<(frame: NodeStreamFrame) => void>();
    const first = vi.fn<(frame: NodeStreamFrame) => void>();
    const second = vi.fn<(frame: NodeStreamFrame) => void>();
    const relay = new NodeStreamRelay(node, { perClient: 1, perNode: 2 });
    const authorize = async () => ({ grant: 'node-grant' });
    const request = encodeNodeStreamFrame({
      type: 'OPEN',
      kind: 'file-download',
      grant: 'ticket',
      streamId: 1
    });
    relay.attachClient(first, authorize).receive(request);
    relay.attachClient(second, authorize).receive(request);
    await vi.waitFor(() => expect(node).toHaveBeenCalledTimes(2));
    expect(node.mock.calls.map(([frame]) => frame.streamId)).toEqual([1, 2]);
    relay.receiveNode(encodeNodeStreamFrame({ type: 'OPENED', streamId: 2 }));
    expect(second).toHaveBeenCalledExactlyOnceWith({ type: 'OPENED', streamId: 1 });
    expect(first).not.toHaveBeenCalled();
    relay.close();
  });
});
