import { once } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  createEnvelope,
  decodeFileRelayFrame,
  encodeFileRelayFrame,
  type NodeCapabilities,
  type NodeEnvelope
} from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NodeControlChannel } from '../../src/service/node-control-channel.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';

describe('Node control authentication', () => {
  it('opens the independent file channel only after the current capability report is acknowledged', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const connector = new NodeConnector({
      database: new NodeDatabase(':memory:', 'node-1'),
      reconnect: false,
      config: {
        serverUrl: `http://127.0.0.1:${address.port}`,
        nodeId: 'node-1',
        credential: 'fixture',
        allowedRoots: []
      }
    });
    const owners = connector as unknown as {
      controlChannel: NodeControlChannel;
      fileChannel: { connect(binding: string): void };
      systemStatus: { setEnabled(enabled: boolean): void };
      automationSessionRemovals: { flush(force: boolean): void };
    };
    const openFile = vi.spyOn(owners.fileChannel, 'connect');
    const fileHandshake = vi.fn();
    let control: WebSocket | undefined;
    let report: NodeEnvelope | undefined;
    server.on('connection', (socket, request) => {
      if (request.url === '/api/node/connect') {
        control = socket;
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString()) as NodeEnvelope;
          if (message.type === 'authenticate') {
            socket.send(JSON.stringify(createEnvelope('authenticated', { nodeId: 'node-1' })));
          } else if (message.type === 'capabilities') report = message;
        });
      } else if (request.url === '/api/node/file-connect') {
        socket.once('message', (raw) => {
          fileHandshake(decodeFileRelayFrame(raw).metadata);
          socket.send(encodeFileRelayFrame({ type: 'file.authenticated' }));
        });
      }
    });
    try {
      owners.controlChannel.connect();
      await vi.waitFor(() => expect(report).toBeDefined());
      const ack = (type: string, replyTo: string, fileControlBinding?: string) =>
        control!.send(
          JSON.stringify(createEnvelope('ack', { type, fileControlBinding }, { replyTo }))
        );
      ack('heartbeat', report!.id, 'wrong-type-binding');
      ack('capabilities', 'other-report', 'stale-binding');
      ack('capabilities', report!.id);
      const pong = once(control!, 'pong');
      control!.ping();
      await pong;
      expect(openFile).not.toHaveBeenCalled();
      ack('capabilities', report!.id, 'current-binding');
      await vi.waitFor(() =>
        expect(fileHandshake).toHaveBeenCalledExactlyOnceWith({
          type: 'file.authenticate',
          nodeId: 'node-1',
          credential: 'fixture',
          controlBinding: 'current-binding'
        })
      );
      const enable = vi.spyOn(owners.systemStatus, 'setEnabled');
      const flush = vi.spyOn(owners.automationSessionRemovals, 'flush');
      const oldReport = report!.id;
      const latest = owners.controlChannel.send('capabilities', report!.payload)!;
      const confirm = (replyTo: string) =>
        control!.send(
          JSON.stringify(
            createEnvelope(
              'ack',
              { type: 'capabilities', systemStatus: { apiVersion: 1 } },
              { replyTo }
            )
          )
        );
      confirm(oldReport);
      const barrier = once(control!, 'pong');
      control!.ping();
      await barrier;
      expect(enable).not.toHaveBeenCalledWith(true);
      confirm(latest);
      await vi.waitFor(() => expect(enable).toHaveBeenCalledWith(true));
      expect(flush).not.toHaveBeenCalled();
      expect(openFile).toHaveBeenCalledOnce();
    } finally {
      await connector.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('mutes inbound work during cleanup while retaining the outgoing control channel', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const capabilities: NodeCapabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '1',
      nodeVersion: '1',
      codex: { available: false },
      claudeCode: { available: false }
    };
    const onMessage = vi.fn();
    const connection = once(server, 'connection');
    const channel = new NodeControlChannel({
      config: () => ({
        serverUrl: `http://127.0.0.1:${address.port}`,
        nodeId: 'node',
        credential: 'fixture',
        allowedRoots: []
      }),
      capabilities: () => capabilities,
      stopped: () => false,
      reconnect: false,
      reconnectDelay: () => 0,
      onConnecting: vi.fn(),
      onReconnectScheduled: vi.fn(),
      onMessage,
      onClose: vi.fn()
    });
    try {
      channel.connect();
      const [socket] = await connection;
      await once(socket, 'message'); // authenticate
      const capabilitiesMessage = once(socket, 'message');
      expect(channel.ready(capabilities)).toBe(true);
      await capabilitiesMessage;
      socket.send('before');
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith('before'));
      channel.muteInbound();
      socket.send('must-not-admit');
      const pong = once(socket, 'pong');
      socket.ping();
      await pong; // The prior frame was read on the same ordered connection.
      expect(onMessage).toHaveBeenCalledTimes(1);
      const closed = once(socket, 'message');
      channel.send('desktop.direct.closed', {
        attachmentId: 'test',
        code: 'DESKTOP_BACKEND_CLOSED'
      });
      const [raw] = await closed;
      expect(JSON.parse(raw.toString()).type).toBe('desktop.direct.closed');
    } finally {
      channel.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('closes a connection that accumulates too many frames before authentication', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const connection = once(server, 'connection');
    const channel = new NodeControlChannel({
      config: () => ({
        serverUrl: `http://127.0.0.1:${address.port}`,
        nodeId: 'node',
        credential: 'fixture',
        allowedRoots: []
      }),
      capabilities: () => ({
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.11.38',
        nodeVersion: 'v24',
        codex: { available: false },
        claudeCode: { available: false }
      }),
      stopped: () => false,
      reconnect: false,
      reconnectDelay: () => 0,
      onConnecting: vi.fn(),
      onReconnectScheduled: vi.fn(),
      onMessage: vi.fn(),
      onClose: vi.fn()
    });
    try {
      channel.connect();
      const [socket] = await connection;
      await once(socket, 'message');
      const closed = once(socket, 'close');
      for (let i = 0; i < 1025; i++) channel.send('heartbeat', {});
      const [code] = await closed;
      expect(code).toBe(1013);
      expect(channel.connected()).toBe(false);
    } finally {
      channel.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('holds heartbeat and business events until authentication and sends capabilities first', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const capabilities: NodeCapabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.11.38',
      nodeVersion: 'v24',
      codex: { available: false },
      claudeCode: { available: false }
    };
    const received: string[] = [];
    const connection = once(server, 'connection');
    const channel = new NodeControlChannel({
      config: () => ({
        serverUrl: `http://127.0.0.1:${address.port}`,
        nodeId: 'node',
        credential: 'fixture',
        allowedRoots: []
      }),
      capabilities: () => capabilities,
      stopped: () => false,
      reconnect: false,
      reconnectDelay: () => 0,
      onConnecting: vi.fn(),
      onReconnectScheduled: vi.fn(),
      onMessage: (raw: string) => {
        if (JSON.parse(raw).type === 'authenticated') channel.ready(capabilities);
      },
      onClose: vi.fn()
    });
    try {
      channel.connect();
      const [socket] = await connection;
      socket.on('message', (raw: Buffer) => received.push(JSON.parse(raw.toString()).type));
      await vi.waitFor(() => expect(received).toEqual(['authenticate']));
      channel.send('heartbeat', {});
      channel.send('workbench.event', { type: 'fixture' });
      channel.send('capabilities', { ...capabilities, nodeAppVersion: '0.11.36' });
      expect(
        channel.send('recent-runs', { kind: 'UPDATE', run: { targetType: 'CONVERSATION' } })
      ).toBeUndefined();
      expect(channel.connected()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toEqual(['authenticate']);
      socket.send(JSON.stringify(createEnvelope('authenticated', { nodeId: 'node' })));
      await vi.waitFor(() =>
        expect(received).toEqual(['authenticate', 'capabilities', 'heartbeat', 'workbench.event'])
      );
      expect(channel.send('recent-runs', { kind: 'SNAPSHOT', runs: [] })).toBeDefined();
      await vi.waitFor(() => expect(received.at(-1)).toBe('recent-runs'));
      expect(channel.connected()).toBe(true);
    } finally {
      channel.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
