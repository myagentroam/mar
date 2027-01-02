import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { createEnvelope, NODE_PROTOCOL_VERSION } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NodeIdentityControl } from '../../src/node-identity-control.js';
import { publicNode } from '../../src/node-projection.js';

class Socket extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
    this.emit('close');
  });
  terminate = vi.fn(() => this.close());
  receive(type: string, payload: unknown) {
    this.emit('message', JSON.stringify(createEnvelope(type, payload)));
  }
}

function fixture(status?: ConstructorParameters<typeof NodeIdentityControl>[2]) {
  const store = {
    registerNode: vi.fn(
      async (): Promise<{ nodeId: string; credential: string } | undefined> => undefined
    ),
    authenticateNode: vi.fn(async () => ({
      id: 'node-1',
      ownerUserId: 1,
      displayName: null,
      registeredAddress: 'unknown',
      metadata: '{}',
      disabled: false,
      lastHeartbeatAt: null
    })),
    updateNodeHeartbeat: vi.fn(
      async (_nodeId: string, _capabilities?: { readonly metadata: string }) => undefined
    )
  };
  const control = new NodeIdentityControl(store, undefined, status);
  const attach = () => {
    const socket = new Socket();
    control.attach(socket as unknown as WebSocket);
    return socket;
  };
  return { store, control, attach };
}

describe('public Node identity connection lifecycle', () => {
  it('accepts only bounded deltas from the reconciled connection and tracks sequence gaps', async () => {
    const status = {
      enabled: true,
      hosting: vi.fn(),
      connected: vi.fn(),
      support: vi.fn(),
      delta: vi.fn()
    };
    const { control, attach, store } = fixture(status);
    const cap = {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: 'v24',
      nodeAppVersion: '0.16.69',
      codex: { available: false },
      claudeCode: { available: false },
      conversationHosting: {
        state: 'UNAVAILABLE',
        apiVersion: 1,
        acceptsNewConversations: false,
        supportsExistingConversations: false,
        capacity: 'AVAILABLE',
        reasonCode: 'NOT_READY'
      },
      systemStatus: { apiVersion: 1 }
    };
    const metric = { success: 1, failure: 0, skip: 0 };
    const value = { sequence: 1, gap: false, metrics: { compact: metric, title: metric } };
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      const gate = Promise.withResolvers<void>();
      store.updateNodeHeartbeat.mockImplementationOnce(async () => {
        await gate.promise;
        return undefined;
      });
      socket.receive('capabilities', cap);
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
      socket.receive('system.status.delta', value);
      expect(status.delta).not.toHaveBeenCalled();
      gate.resolve();
      await vi.waitFor(() => expect(status.support).toHaveBeenCalledWith('node-1', true));
      expect(status.hosting).toHaveBeenCalledWith('node-1', cap.conversationHosting);
      expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({
        payload: { systemStatus: { apiVersion: 1 } }
      });
      socket.receive('system.status.delta', { ...value, padding: 'x'.repeat(2048) });
      socket.receive('system.status.delta', value);
      socket.receive('system.status.delta', value);
      socket.receive('system.status.delta', { ...value, sequence: 3 });
      expect(status.delta.mock.calls.map(([d]) => d.gap)).toEqual([false, true]);
      socket.receive('capabilities', { ...cap, systemStatus: undefined });
      socket.receive('system.status.delta', { ...value, sequence: 4 });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(3));
      expect(status.delta).toHaveBeenCalledTimes(2);
    } finally {
      control.close();
    }
  });
  it('does not restore stale reporting after overlapping refresh, failed coordination or a changed application version', async () => {
    const status = {
      enabled: true,
      hosting: vi.fn(),
      connected: vi.fn(),
      support: vi.fn(),
      delta: vi.fn()
    };
    const { control, attach, store } = fixture(status);
    const cap = {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: 'v24',
      nodeAppVersion: '0.16.69',
      codex: { available: false },
      claudeCode: { available: false },
      systemStatus: { apiVersion: 1 }
    };
    const metric = { success: 1, failure: 0, skip: 0 };
    const sendDelta = () =>
      socket.receive('system.status.delta', {
        sequence: 1,
        gap: false,
        metrics: { compact: metric, title: metric }
      });
    const socket = attach();
    const gate = Promise.withResolvers<void>();
    try {
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('capabilities', cap);
      await vi.waitFor(() => expect(status.support).toHaveBeenLastCalledWith('node-1', true));
      status.support.mockClear();
      socket.send.mockClear();
      store.updateNodeHeartbeat
        .mockImplementationOnce(async () => {
          await gate.promise;
          return undefined;
        })
        .mockRejectedValueOnce(new Error('failed refresh'));
      socket.receive('capabilities', cap);
      socket.receive('capabilities', cap);
      gate.resolve();
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
      expect(JSON.parse(socket.send.mock.calls[0]![0]).payload).not.toHaveProperty('systemStatus');
      expect(status.support).not.toHaveBeenCalledWith('node-1', true);
      sendDelta();
      expect(status.delta).not.toHaveBeenCalled();
      socket.receive('capabilities', { ...cap, nodeAppVersion: '0.11.38' });
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(3));
      sendDelta();
      await vi.waitFor(() => expect(status.delta).toHaveBeenCalledTimes(1));
    } finally {
      gate.resolve();
      control.close();
    }
  });
  it.each(['0.15.99', '0.16.0', '0.16.1', '0.16.0-beta.1', 'unknown'])(
    'admits business for %s only after this connection reports capabilities',
    async (nodeAppVersion) => {
      const { control, store, attach } = fixture();
      try {
        const socket = attach();
        socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
        await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
        expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(false);
        socket.receive('capabilities', {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24',
          nodeAppVersion,
          codex: { available: false },
          claudeCode: { available: false }
        });
        await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
        expect(
          JSON.parse(store.updateNodeHeartbeat.mock.calls[1]![1]!.metadata).nodeAppVersion
        ).toBe(nodeAppVersion);
        expect(control.nodeCapabilities('node-1')?.nodeAppVersion).toBe(nodeAppVersion);
        expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(true);
        expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({
          version: NODE_PROTOCOL_VERSION,
          type: 'workbench.request'
        });
      } finally {
        control.close();
      }
    }
  );

  it('serializes a previous connection metadata write with replacement authentication and current capabilities', async () => {
    const { control, store, attach } = fixture();
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let metadata = '{}';
    store.updateNodeHeartbeat.mockImplementation(async (_id, capabilities) => {
      if (capabilities?.metadata.includes('0.11.39')) {
        started();
        await blocked;
      }
      if (capabilities) metadata = capabilities.metadata;
    });
    const old = attach();
    const replacement = attach();
    try {
      old.emit(
        'message',
        JSON.stringify({
          version: NODE_PROTOCOL_VERSION,
          id: 'old-auth',
          type: 'authenticate',
          payload: { nodeId: 'node-1', credential: 'fixture' }
        })
      );
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      old.emit(
        'message',
        JSON.stringify({
          version: NODE_PROTOCOL_VERSION,
          id: 'old-cap',
          type: 'capabilities',
          payload: {
            platform: 'linux',
            architecture: 'x64',
            nodeVersion: 'v24',
            nodeAppVersion: '0.11.39',
            codex: { available: false },
            claudeCode: { available: false }
          }
        })
      );
      await entered;
      replacement.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(replacement.send).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(replacement.send).toHaveBeenCalled());
      replacement.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        nodeAppVersion: '0.11.40',
        codex: { available: false },
        claudeCode: { available: false }
      });
      await vi.waitFor(() => expect(JSON.parse(metadata).nodeAppVersion).toBe('0.11.40'));
      expect(control.nodeCapabilities('node-1')?.nodeAppVersion).toBe('0.11.40');
    } finally {
      release();
      control.close();
    }
  });
  it('does not admit a reconnect from the previous connection’s persisted version', async () => {
    const { control, store, attach } = fixture();
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: 'v24.15.0',
      nodeAppVersion: '0.11.39',
      codex: { available: false },
      claudeCode: { available: false }
    };
    store.authenticateNode.mockResolvedValue({
      ...(await store.authenticateNode()),
      metadata: JSON.stringify(capabilities)
    });
    const socket = attach();
    try {
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      expect(control.nodeCapabilities('node-1')).toBeUndefined();
      socket.receive('capabilities', { ...capabilities, nodeAppVersion: '0.11.36' });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
      expect(control.nodeCapabilities('node-1')).toBeDefined();
    } finally {
      control.close();
    }
  });
  it('terminates sockets that cannot close and retains failed terminations for retry', () => {
    const { control, attach } = fixture();
    const first = attach();
    const second = attach();
    const closeFailure = new Error('CLOSE_FAILED');
    const terminateFailure = new Error('TERMINATE_FAILED');
    first.close.mockImplementationOnce(() => {
      throw closeFailure;
    });
    first.terminate.mockImplementationOnce(() => {
      throw terminateFailure;
    });

    let failure: unknown;
    try {
      control.close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([closeFailure, terminateFailure]);
    expect((failure as AggregateError).cause).toBe(closeFailure);
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    control.close();
    expect(first.close).toHaveBeenCalledTimes(2);
    expect(first.readyState).toBe(3);
  });

  it('closes every socket even when a Node disconnect callback fails', async () => {
    const { control, store, attach } = fixture();
    const first = attach();
    const second = attach();
    first.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
    await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
    const node = await store.authenticateNode();
    store.authenticateNode.mockResolvedValue({ ...node, id: 'node-2' });
    second.receive('authenticate', { nodeId: 'node-2', credential: 'fixture' });
    await vi.waitFor(() => expect(control.isNodeConnected('node-2')).toBe(true));
    const failure = new Error('DISCONNECT_FAILED');
    const disconnected = vi.spyOn(
      control as unknown as { onNodeDisconnected(nodeId: string): void },
      'onNodeDisconnected'
    );
    disconnected.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => control.close()).toThrow(failure);
    expect(disconnected).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalledWith(1001, 'SERVER_SHUTDOWN');
    expect(second.close).toHaveBeenCalledWith(1001, 'SERVER_SHUTDOWN');
    expect(control.isNodeConnected('node-1')).toBe(false);
    expect(control.isNodeConnected('node-2')).toBe(false);
  });

  it.each([NODE_PROTOCOL_VERSION - 1, NODE_PROTOCOL_VERSION + 1])(
    'authenticates wire v%i and acknowledges heartbeat without switching its output version',
    async (version) => {
      const { control, store, attach } = fixture();
      try {
        const socket = attach();
        socket.emit(
          'message',
          JSON.stringify({
            version,
            id: 'auth',
            type: 'authenticate',
            payload: { nodeId: 'node-1', credential: 'fixture' }
          })
        );
        const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)?.[0] ?? 'null');
        await vi.waitFor(() =>
          expect(lastSent()).toMatchObject({
            type: 'authenticated',
            version: NODE_PROTOCOL_VERSION,
            replyTo: 'auth'
          })
        );
        socket.emit(
          'message',
          JSON.stringify({ ...createEnvelope('heartbeat', {}, { id: 'heartbeat' }), version })
        );
        await vi.waitFor(() =>
          expect(lastSent()).toMatchObject({
            type: 'ack',
            version: NODE_PROTOCOL_VERSION,
            replyTo: 'heartbeat'
          })
        );
        expect(store.authenticateNode).toHaveBeenCalledExactlyOnceWith('node-1', 'fixture');
        expect(control.isNodeConnected('node-1')).toBe(true);
        expect(socket.close).not.toHaveBeenCalled();
      } finally {
        control.close();
      }
    }
  );

  it('preserves known capabilities through storage and projection without retaining extensions', async () => {
    const { control, store, attach } = fixture();
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.15.0',
        nodeAppVersion: '0.16.2',
        codex: { available: false },
        claudeCode: { available: false },
        promptCompletion: { apiVersion: 1, futureFlag: true },
        marAgentRuntimeCredentials: {
          apiVersion: 1,
          websocket: true,
          httpVersions: ['1.1', '2'],
          smartCompactControl: true
        },
        metadata: { osRelease: '6.8.0', desktopSession: 'AVAILABLE', futureField: true }
      });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
      const metadata = store.updateNodeHeartbeat.mock.calls[1]![1]!.metadata;
      expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(true);
      expect(JSON.parse(metadata)).toEqual({
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.15.0',
        nodeAppVersion: '0.16.2',
        codex: { available: false },
        claudeCode: { available: false },
        promptCompletion: { apiVersion: 1 },
        marAgentRuntimeCredentials: {
          apiVersion: 1,
          websocket: true,
          httpVersions: ['1.1', '2']
        },
        osRelease: '6.8.0',
        desktopSession: 'AVAILABLE'
      });
      const node = { ...(await store.authenticateNode()), metadata };
      expect(publicNode({ ...node, connected: true })).toMatchObject({
        capabilities: { promptCompletion: { apiVersion: 1 } },
        metadata: { desktopSession: 'AVAILABLE' }
      });
      socket.close();
      store.authenticateNode.mockResolvedValue(node);
      const next = attach();
      next.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      expect(control.nodeCapabilities('node-1')).toBeUndefined();
      next.receive('capabilities', JSON.parse(metadata));
      await vi.waitFor(() =>
        expect(control.nodeCapabilities('node-1')?.promptCompletion).toEqual({ apiVersion: 1 })
      );
    } finally {
      control.close();
    }
  });

  it('projects only known runtime credential capability fields from older stored metadata', async () => {
    const { control, store } = fixture();
    try {
      const node = { ...(await store.authenticateNode()), connected: false };
      const capability = {
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1', '2']
      };
      const metadata = {
        nodeAppVersion: '0.16.2',
        osRelease: '6.8.0',
        ownerType: 'PERSONAL',
        automationExecution: { apiVersion: 1 }
      };
      const project = (value: unknown) =>
        publicNode({
          ...node,
          metadata: JSON.stringify({
            ...metadata,
            automationExecution: { ...metadata.automationExecution, futureField: true },
            marAgentRuntimeCredentials: value,
            futureField: true
          })
        });
      const valid = project({ ...capability, smartCompactControl: true });
      expect(valid.capabilities.marAgentRuntimeCredentials).toEqual(capability);
      expect(valid.metadata).toEqual({ ...metadata, marAgentRuntimeCredentials: capability });
      const unsupported = project({ ...capability, apiVersion: 2 });
      expect(unsupported.capabilities).toEqual({
        automationExecution: metadata.automationExecution
      });
      expect(unsupported.metadata).toEqual(metadata);
    } finally {
      control.close();
    }
  });

  it('projects only valid Remote Desktop capability from Node metadata', async () => {
    const { control, store, attach } = fixture();
    const remoteDesktop = {
      apiVersion: 1,
      available: false,
      nodeGeneration: 'generation-123',
      reasonCode: 'DESKTOP_UNAVAILABLE'
    };
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.15.0',
        nodeAppVersion: '0.11.39',
        codex: { available: false },
        claudeCode: { available: false },
        remoteDesktop
      });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
      const metadata = store.updateNodeHeartbeat.mock.calls[1]![1]!.metadata;
      const node = { ...(await store.authenticateNode()), metadata, connected: true };
      expect(publicNode(node).capabilities.remoteDesktop).toEqual(remoteDesktop);
      expect(
        publicNode({
          ...node,
          metadata: JSON.stringify({ remoteDesktop: { ...remoteDesktop, available: true } })
        }).capabilities.remoteDesktop
      ).toBeUndefined();
      const available = {
        apiVersion: 1,
        available: true,
        nodeGeneration: 'generation-123',
        backend: 'TIGERVNC_X0',
        supportsView: true,
        supportsControl: true,
        supportsMultiDisplay: true,
        supportsUnicodePaste: true,
        transports: ['DIRECT', 'RELAY']
      };
      socket.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.15.0',
        nodeAppVersion: '0.11.39',
        codex: { available: false },
        claudeCode: { available: false },
        remoteDesktop: available
      });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(3));
      const updated = store.updateNodeHeartbeat.mock.calls[2]![1]!.metadata;
      expect(publicNode({ ...node, metadata: updated }).capabilities.remoteDesktop).toEqual(
        available
      );
    } finally {
      control.close();
    }
  });

  it('accepts registration with an incompatible capability without enabling it', async () => {
    const { control, store, attach } = fixture();
    try {
      store.registerNode.mockResolvedValueOnce({ nodeId: 'node-1', credential: 'fixture' });
      const socket = attach();
      socket.receive('register', {
        registrationToken: 'fixture',
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24',
          codex: { available: false },
          claudeCode: { available: false },
          sessionAside: { apiVersion: 99 },
          sessionGroups: { apiVersion: 1 }
        }
      });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      expect(control.nodeCapabilities('node-1')?.sessionAside).toBeUndefined();
      expect(control.nodeCapabilities('node-1')?.sessionGroups).toEqual({ apiVersion: 1 });
      expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(true);
    } finally {
      control.close();
    }
  });

  it.each([1, 2, 3, 4])(
    'admits ordinary traffic across reconnection with ChatGPT login v%i',
    async (apiVersion) => {
      const { control, store, attach } = fixture();
      const chatgptLogin = { apiVersion, loopback: true };
      const supported = apiVersion === 3 ? chatgptLogin : undefined;
      try {
        const socket = attach();
        socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
        await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
        expect(
          control.sendAuthenticatedNode('node-1', 'node.request', { operation: 'node.metrics' })
        ).toBe(false);
        socket.receive('capabilities', {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24.15.0',
          nodeAppVersion: '0.11.39',
          codex: { available: false },
          claudeCode: { available: false },
          chatgptLogin
        });
        await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
        expect(
          control.sendAuthenticatedNode('node-1', 'node.request', { operation: 'node.metrics' })
        ).toBe(true);
        const metadata = store.updateNodeHeartbeat.mock.calls[1]![1]!.metadata;
        expect(JSON.parse(metadata).chatgptLogin).toEqual(supported);
        const node = { ...(await store.authenticateNode()), metadata };
        expect(publicNode({ ...node, connected: true }).capabilities.chatgptLogin).toEqual(
          supported
        );
        socket.close();
        const readSnapshot = vi.fn(() => metadata);
        store.authenticateNode.mockResolvedValue({
          ...node,
          get metadata() {
            return readSnapshot();
          }
        });
        const next = attach();
        next.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
        await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
        expect(readSnapshot).not.toHaveBeenCalled();
        expect(control.nodeCapabilities('node-1')).toBeUndefined();
        next.receive('capabilities', { ...JSON.parse(metadata), chatgptLogin });
        await vi.waitFor(() => expect(control.nodeCapabilities('node-1')).toBeDefined());
        expect(
          control.sendAuthenticatedNode('node-1', 'node.request', { operation: 'node.metrics' })
        ).toBe(true);
        expect(control.nodeCapabilities('node-1')?.chatgptLogin).toEqual(supported);
        expect(
          publicNode({
            ...node,
            metadata: JSON.stringify({ ...JSON.parse(metadata), chatgptLogin: undefined }),
            connected: true
          })
        ).not.toHaveProperty('capabilities.chatgptLogin');
      } finally {
        control.close();
      }
    }
  );

  it('isolates incompatible declarations and replaces the entire effective snapshot on each report', async () => {
    const { control, store, attach } = fixture();
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      const base = {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        codex: { available: true },
        claudeCode: { available: false },
        sessionGroups: { apiVersion: 1 }
      };
      const valid = {
        ...base,
        promptCompletion: { apiVersion: 1 },
        metadata: { desktopSession: 'AVAILABLE', upgradeProgress: { apiVersion: 1 } }
      };
      socket.receive('capabilities', valid);
      await vi.waitFor(() => expect(control.nodeCapabilities('node-1')).toEqual(valid));
      socket.receive('capabilities', {
        ...base,
        codex: { available: 'bad' },
        marAgent: { available: 1 },
        promptCompletion: { apiVersion: 9 },
        systemStatus: { apiVersion: 99 },
        terminalDirect: { apiVersion: 99 },
        metadata: {
          desktopSession: 'AVAILABLE',
          upgradeProgress: { apiVersion: 2 },
          marAgent: { available: true }
        },
        conversationHosting: {
          state: 'AVAILABLE',
          apiVersion: 1,
          sandboxBackend: 'BUBBLEWRAP',
          sandboxPolicyVersion: 1,
          acceptsNewConversations: true,
          supportsExistingConversations: true,
          capacity: 'AVAILABLE'
        }
      });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(3));
      const effective = control.nodeCapabilities('node-1')!;
      expect(effective).toMatchObject({
        codex: { available: false },
        sessionGroups: { apiVersion: 1 },
        metadata: { desktopSession: 'AVAILABLE' }
      });
      for (const key of [
        'marAgent',
        'promptCompletion',
        'conversationHosting',
        'systemStatus',
        'terminalDirect'
      ])
        expect(effective).not.toHaveProperty(key);
      const saved = JSON.parse(store.updateNodeHeartbeat.mock.calls.at(-1)![1]!.metadata);
      expect(saved).not.toHaveProperty('marAgent');
      expect(saved).not.toHaveProperty('upgradeProgress');
      expect(saved).not.toHaveProperty('promptCompletion');
      expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(true);
      socket.receive('capabilities', valid);
      await vi.waitFor(() => expect(control.nodeCapabilities('node-1')).toEqual(valid));
    } finally {
      control.close();
    }
  });

  it('keeps incomplete identity envelopes pending but accepts a subsequent valid report', async () => {
    const { control, attach } = fixture();
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('capabilities', { platform: 'linux', systemStatus: { apiVersion: 99 } });
      await vi.waitFor(() =>
        expect(socket.send.mock.calls.at(-1)![0]).toContain('MESSAGE_INVALID')
      );
      expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(false);
      socket.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        metadata: 'bad',
        browserSettings: 'bad'
      });
      await vi.waitFor(() =>
        expect(control.nodeCapabilities('node-1')).toMatchObject({
          codex: { available: false },
          claudeCode: { available: false }
        })
      );
      expect(control.sendAuthenticatedNode('node-1', 'workbench.request', {})).toBe(true);
    } finally {
      control.close();
    }
  });

  it('atomically replaces the old connection and ignores all later messages from it', async () => {
    const { control, store, attach } = fixture();
    try {
      const old = attach();
      old.emit(
        'message',
        JSON.stringify({
          version: NODE_PROTOCOL_VERSION,
          id: 'older-node-auth',
          type: 'authenticate',
          payload: { nodeId: 'node-1', credential: 'fixture' }
        })
      );
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      expect(JSON.parse(old.send.mock.calls[0]![0])).toMatchObject({
        version: NODE_PROTOCOL_VERSION,
        type: 'authenticated',
        replyTo: 'older-node-auth'
      });
      const next = attach();
      next.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() =>
        expect(old.close).toHaveBeenCalledWith(4000, 'NODE_CONNECTION_REPLACED')
      );
      const writes = store.updateNodeHeartbeat.mock.calls.length;
      old.receive('heartbeat', {});
      await Promise.resolve();
      expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(writes);
      expect(control.isNodeConnected('node-1')).toBe(true);
      next.close();
      expect(control.isNodeConnected('node-1')).toBe(false);
    } finally {
      control.close();
    }
  });

  it.each([
    {
      apiVersion: 1,
      enabled: true,
      state: 'AVAILABLE',
      backend: 'PYAUTOGUI',
      supportsScreenshot: true,
      supportsInput: true,
      supportsUnicodePaste: true,
      supportsPrimaryDisplay: true,
      measuredAt: 1
    },
    { apiVersion: 3, enabled: true },
    { apiVersion: 3, enabled: false }
  ])('persists Computer Use capability updates in Node metadata (%j)', async (computerUse) => {
    const { control, store, attach } = fixture();
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('capabilities', {
        platform: 'windows',
        architecture: 'x64',
        nodeAppVersion: '0.9.95',
        nodeVersion: 'v24.15.0',
        codex: { available: false },
        claudeCode: { available: false },
        computerUse
      });
      await vi.waitFor(() => expect(store.updateNodeHeartbeat).toHaveBeenCalledTimes(2));
      const capabilityCall = store.updateNodeHeartbeat.mock.calls[1];
      expect(capabilityCall).toBeDefined();
      const persisted = JSON.parse(capabilityCall![1]!.metadata);
      expect(persisted.computerUse).toEqual(computerUse);
    } finally {
      control.close();
    }
  });

  it('never binds a socket that closed while authentication was awaiting storage', async () => {
    const { control, store, attach } = fixture();
    let finish!: (value: Awaited<ReturnType<typeof store.authenticateNode>>) => void;
    const original = await store.authenticateNode();
    store.authenticateNode.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      socket.close();
      finish(original);
      await Promise.resolve();
      await Promise.resolve();
      expect(control.isNodeConnected('node-1')).toBe(false);
    } finally {
      control.close();
    }
  });

  it('allows only one identity per socket and catches storage failures', async () => {
    const { control, store, attach } = fixture();
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(control.isNodeConnected('node-1')).toBe(true));
      socket.receive('authenticate', { nodeId: 'other-node', credential: 'fixture' });
      await Promise.resolve();
      expect(store.authenticateNode).toHaveBeenCalledTimes(1);
      store.authenticateNode.mockRejectedValueOnce(new Error('DATABASE_UNAVAILABLE'));
      const failing = attach();
      failing.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      await vi.waitFor(() => expect(failing.send).toHaveBeenCalled());
      expect(JSON.parse(failing.send.mock.calls[0]![0]).type).toBe('error');
    } finally {
      control.close();
    }
  });

  it('cancels authentication already in flight when that Node is revoked', async () => {
    const { control, store, attach } = fixture();
    const identity = await store.authenticateNode();
    let finish!: (value: typeof identity) => void;
    store.authenticateNode.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    try {
      const socket = attach();
      socket.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      control.closeNode('node-1', 4003, 'NODE_DISABLED');
      finish(identity);
      await Promise.resolve();
      await Promise.resolve();
      expect(socket.close).toHaveBeenCalledWith(4003, 'NODE_DISABLED');
      expect(control.isNodeConnected('node-1')).toBe(false);
    } finally {
      control.close();
    }
  });

  it('refuses new attachments after shutdown and correlates storage failures', async () => {
    const { control, store, attach } = fixture();
    try {
      store.authenticateNode.mockRejectedValueOnce(new Error('DATABASE_UNAVAILABLE'));
      const socket = attach();
      const envelope = createEnvelope('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      socket.emit('message', JSON.stringify(envelope));
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
      expect(JSON.parse(socket.send.mock.calls[0]![0]).replyTo).toBe(envelope.id);
      control.close();
      const late = attach();
      late.receive('authenticate', { nodeId: 'node-1', credential: 'fixture' });
      expect(store.authenticateNode).toHaveBeenCalledTimes(1);
      expect(late.close).toHaveBeenCalledWith(1001, 'SERVER_SHUTDOWN');
    } finally {
      control.close();
    }
  });
});
