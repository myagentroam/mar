import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { UltraVncManagedProcess } from '../../src/remote-desktop/ultravnc-managed-process.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

// Substitute only the native process, exercising TCP and the actual RFB reader.
async function fixture() {
  const peers: Socket[] = [];
  const server = createServer((peer) => {
    peers.push(peer);
    peer.on('error', () => {});
    peer.resume();
    const init = Buffer.alloc(24);
    init.writeUInt16BE(800, 0);
    init.writeUInt16BE(600, 2);
    init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0], 4);
    peer.write(
      Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 2]), Buffer.alloc(20), init])
    );
  });
  spawn.mockImplementationOnce((_: string, args: string[]) => {
    const config = readFileSync(args.at(-1)!, 'utf8');
    server.listen(Number(/PortNumber=(\d+)/.exec(config)![1]), '127.0.0.1');
    const child = new EventEmitter();
    return Object.assign(child, {
      kill() {
        // Let server.close wait for the managed process to release its own sockets.
        server.close(() => child.emit('close'));
      }
    });
  });
  const signal = AbortSignal.timeout(4000);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let starting;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    starting = UltraVncManagedProcess.start(
      { binaryPath: process.execPath, onUnexpectedExit: vi.fn() },
      signal
    );
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  return { backend: await starting, peers, signal };
}

it('hands off the authenticated startup socket once and isolates later attachments', async () => {
  const { backend, peers, signal } = await fixture();
  try {
    const first = await backend.connect(480000, signal);
    expect(peers).toHaveLength(1);
    expect(first.socket.localPort).toBe(peers[0]!.remotePort);
    const second = await backend.connect(480000, signal);
    expect(second.socket.localPort).toBe(peers[1]!.remotePort);
    expect(first.socket.destroyed).toBe(false);
  } finally {
    await backend.stop();
  }
});

it('enforces cancellation and the caller pixel budget on handoff', async () => {
  const { backend, peers, signal } = await fixture();
  try {
    await expect(backend.connect(480000, AbortSignal.abort())).rejects.toMatchObject({
      code: 'DESKTOP_SETUP_CANCELLED'
    });
    await expect(backend.connect(479999, signal)).rejects.toMatchObject({
      code: 'DESKTOP_RFB_INVALID'
    });
    expect(peers).toHaveLength(1);
  } finally {
    await backend.stop();
  }
});

it('reconnects if the backend closes the unclaimed startup socket', async () => {
  const { backend, peers, signal } = await fixture();
  try {
    const closed = once(peers[0]!, 'close', { signal });
    peers[0]!.end();
    await closed;
    const next = await backend.connect(480000, signal);
    expect(next.socket.localPort).toBe(peers[1]!.remotePort);
  } finally {
    await backend.stop();
  }
});

it('closes an unclaimed authenticated socket when startup is cancelled before handoff', async () => {
  const { backend, peers, signal } = await fixture();
  const peer = peers[0]!;
  try {
    const closed = once(peer, 'close', { signal });
    await Promise.all([backend.stop(), closed]);
    expect(peer.destroyed).toBe(true);
    await expect(backend.connect(480000, signal)).rejects.toMatchObject({
      code: 'DESKTOP_BACKEND_CLOSED'
    });
  } finally {
    peer.destroy();
    await backend.stop();
  }
});
