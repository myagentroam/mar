import { workspaceTargetRef } from './support/workspace-fixture.js';
import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import {
  createSelectedNodeStatus,
  createWorkbenchCapabilityService
} from '../../src/service/workbench-capability-service.js';
import type { NodeSummary, NodeWorkbenchManifest } from '../../src/model/workbench.js';

function state(
  request: ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>>,
  onNodeConnected = vi.fn<(nodeId: string) => void>()
) {
  const selectedNodeId = ref<string | undefined>('node');
  const service = createWorkbenchCapabilityService({
    workspaceTarget: workspaceTargetRef(selectedNodeId),
    onNodeConnected,
    isNetworkUnavailable: () => true,
    request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T,
    notice: vi.fn(),
    errorMessage: String
  });
  return {
    service,
    nodes: service.nodes,
    onNodeConnected,
    manifest: service.manifest,
    manifestLoading: service.manifestLoading,
    serverVersion: service.serverVersion,
    selectedNodeId
  };
}

describe('Public workbench capabilities', () => {
  it('only enables configured prediction from the latest Server snapshot', async () => {
    const request = vi.fn();
    const { service } = state(request);
    expect(service.promptCompletionConfigured.value).toBe(false);
    request.mockResolvedValueOnce({
      promptCompletionConfigured: true,
      promptCompletionEligible: true
    });
    await service.refreshServerCapabilities();
    expect(service.promptCompletionConfigured.value).toBe(true);
    let resolve!: (value: unknown) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    const stale = service.refreshServerCapabilities(true);
    expect(service.promptCompletionConfigured.value).toBe(false);
    request.mockResolvedValueOnce({ promptCompletionConfigured: false });
    await service.refreshServerCapabilities();
    resolve({ promptCompletionConfigured: true, promptCompletionEligible: true });
    await stale;
    expect(service.promptCompletionConfigured.value).toBe(false);
    for (const response of [
      {},
      { promptCompletionConfigured: true },
      { promptCompletionConfigured: true, promptCompletionEligible: false },
      { promptCompletionConfigured: 'true' },
      new Error('offline')
    ]) {
      request.mockResolvedValueOnce({
        promptCompletionConfigured: true,
        promptCompletionEligible: true
      });
      await service.refreshServerCapabilities();
      if (response instanceof Error) request.mockRejectedValueOnce(response);
      else request.mockResolvedValueOnce(response);
      await service.refreshServerCapabilities();
      expect(service.promptCompletionConfigured.value).toBe(false);
    }
  });

  it('does not present an unread manifest as a persistent restriction', () => {
    const host = ref<NodeSummary>({
      id: 'node',
      displayName: null,
      registeredAddress: 'localhost',
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.13.10',
      nodeVersion: 'v24.0.0',
      connected: true,
      disabled: false,
      capabilities: {}
    });
    const manifest = ref<NodeWorkbenchManifest>();
    const status = createSelectedNodeStatus({
      host,
      manifest,
      loading: ref(false)
    });
    expect(status.value).toBeUndefined();
    manifest.value = {
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: false, reasonCode: 'INCOMPATIBLE_VERSION' }
    };
    expect(status.value).toContain('INCOMPATIBLE_VERSION');
    host.value = { ...host.value, disabled: true };
    expect(status.value).toContain('disabled');
  });

  it('returns manifest errors to the activation feedback owner without retaining stale capabilities', async () => {
    const error = new Error('Manifest unavailable');
    const current = state(vi.fn().mockRejectedValue(error));
    await expect(current.service.refreshNodeManifest('node', true)).rejects.toBe(error);
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(false);
  });
  it('reconciles a missed offline-to-online transition from the authoritative Node list', async () => {
    const node: NodeSummary = {
      id: 'node',
      displayName: null,
      registeredAddress: 'localhost',
      platform: 'linux',
      architecture: 'x64',
      nodeAppVersion: '0.9.73',
      nodeVersion: '0.9.73',
      connected: true,
      disabled: false,
      capabilities: {}
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ nodes: [{ ...node, connected: false }] })
      .mockResolvedValue({ nodes: [node] });
    const current = state(request);
    await current.service.refreshNodes();

    await current.service.refreshNodes();
    expect(current.nodes.value[0]).toMatchObject({ connected: true, nodeAppVersion: '0.9.73' });
    expect(current.onNodeConnected).toHaveBeenCalledExactlyOnceWith('node');
    await current.service.refreshNodes();
    expect(current.onNodeConnected).toHaveBeenCalledTimes(1);
  });

  it('ignores an older Node list arriving after reconnect reconciliation', async () => {
    let resolveOld!: (value: unknown) => void;
    const request = vi
      .fn()
      .mockResolvedValueOnce({ nodes: [] })
      .mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValueOnce({ nodes: [] });
    const current = state(request);
    await current.service.refreshNodes();
    const old = current.service.refreshNodes();
    await current.service.refreshNodes();
    resolveOld({
      nodes: [{ id: 'node', connected: false }]
    });
    await old;
    expect(current.nodes.value).toEqual([]);
    expect(current.onNodeConnected).not.toHaveBeenCalled();
  });

  it('keeps a newer disconnect when a background inventory completes late', async () => {
    const inventory = { nodes: [{ id: 'node', connected: true }] };
    const { service, onNodeConnected } = state(vi.fn().mockResolvedValue(inventory));
    await service.refreshNodes();
    const pending = service.refreshNodes();
    service.setNodeConnection('node', false);
    await pending;
    expect(service.nodes.value[0]?.connected).toBe(false);
    expect(onNodeConnected).not.toHaveBeenCalled();
    await service.refreshNodes();
    expect(onNodeConnected).toHaveBeenCalledExactlyOnceWith('node');
  });

  it('shares the first Node read and only confirms a successful response', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('Node inventory unavailable'))
      .mockResolvedValueOnce({ nodes: [] })
      .mockRejectedValueOnce(new Error('Background refresh failed'));
    const { service } = state(request);
    const first = service.refreshNodes();
    expect(service.refreshNodes()).toBe(first);
    await first;
    expect(service.nodeListConfirmed.value).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    await service.refreshNodes();
    expect(service.nodeListConfirmed.value).toBe(true);
    expect(service.nodes.value).toEqual([]);
    await service.refreshNodes();
    expect(service.nodeListStatus.value).toBe('ready');
    service.resetResources();
    expect(service.nodeListStatus.value).toBe('loading');
    expect(service.nodeListConfirmed.value).toBe(false);
  });

  it('preserves a realtime disconnect received while the first Node read is pending', async () => {
    let finish!: (value: unknown) => void;
    const request = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const { service } = state(request);
    const initial = service.refreshNodes();
    service.setNodeConnection('node', false);
    finish({ nodes: [{ id: 'node', connected: true }] });
    await initial;

    expect(service.nodeListConfirmed.value).toBe(true);
    expect(service.nodes.value).toEqual([{ id: 'node', connected: false }]);
  });

  it('restores each Node manifest independently during background revalidation and prunes closed tabs', async () => {
    let completeRefresh!: (value: { manifest: NodeWorkbenchManifest }) => void;
    const request = vi.fn();
    const current = state(request);
    const first = { manifestVersion: 1 } as NodeWorkbenchManifest;
    const other = { manifestVersion: 1, files: { available: true } } as NodeWorkbenchManifest;
    const second = { manifestVersion: 1, files: { available: false } } as NodeWorkbenchManifest;
    request.mockResolvedValueOnce({ manifest: first });
    await current.service.refreshNodeManifest('node');
    current.selectedNodeId.value = 'other';
    request.mockResolvedValueOnce({ manifest: other });
    await current.service.refreshNodeManifest('other');
    current.selectedNodeId.value = 'node';
    current.service.selectNode('node');
    expect(current.manifest.value).toEqual(first);
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeRefresh = resolve;
        })
    );
    const pending = current.service.refreshNodeManifest('node');
    expect(current.manifestLoading.value).toBe(false);
    expect(current.manifest.value).toEqual(first);
    completeRefresh({ manifest: second });
    await pending;
    expect(current.manifest.value).toEqual(second);
    expect(current.service.restoreNodeManifest('other')).toEqual(other);
    current.service.retainNodeManifests(new Set(['node']));
    expect(current.service.restoreNodeManifest('other')).toBeUndefined();
    expect(current.service.restoreNodeManifest('node')).toEqual(second);
  });

  it('discards a failed authoritative refresh and the selected cached manifest', async () => {
    const request = vi.fn().mockResolvedValueOnce({ manifest: { manifestVersion: 1 } });
    const current = state(request);
    await current.service.refreshNodeManifest('node');
    expect(current.service.restoreNodeManifest('node')).toBeDefined();
    request.mockRejectedValueOnce(new Error('offline'));
    await current.service.refreshNodeManifest('node');
    expect(current.service.restoreNodeManifest('node')).toBeUndefined();
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(false);
  });

  it('does not discard a newer cached manifest when an older refresh fails', async () => {
    let rejectOld!: (error: Error) => void;
    const request = vi.fn(
      () =>
        new Promise<unknown>((_resolve, reject) => {
          rejectOld = reject;
        })
    );
    const current = state(request);
    const oldRequest = current.service.refreshNodeManifest('node');
    const latest = { manifestVersion: 1 } as NodeWorkbenchManifest;
    request.mockResolvedValueOnce({ manifest: latest });
    await current.service.refreshNodeManifest('node');
    rejectOld(new Error('stale'));
    await oldRequest;
    expect(current.service.restoreNodeManifest('node')).toEqual(latest);
    expect(current.manifest.value).toEqual(latest);
    expect(current.manifestLoading.value).toBe(false);
  });

  it.each([false, true])('ignores an old manifest response (failure: %s)', async (failure) => {
    const pendingRequests: Array<{
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }> = [];
    const request = vi.fn(
      () =>
        new Promise((yes, no) => {
          pendingRequests.push({ resolve: yes, reject: no });
        })
    );
    const current = state(request);
    const pending = current.service.refreshNodeManifest('node');
    expect(current.manifestLoading.value).toBe(true);
    const latest = current.service.refreshNodeManifest('node');
    if (failure) pendingRequests[0]?.reject(new Error('offline'));
    else pendingRequests[0]?.resolve({ manifest: { manifestVersion: 1 } });
    await pending;
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(true);
    pendingRequests[1]?.resolve({ manifest: { manifestVersion: 1 } });
    await latest;
    expect(current.manifest.value).toEqual({ manifestVersion: 1 });
    expect(current.manifestLoading.value).toBe(false);
  });

  it('uses the in-flight or current Workspace manifest for transport discovery, never an invalidated reply', async () => {
    const first = { manifestVersion: 1, nodeGeneration: 'first' } as NodeWorkbenchManifest;
    const request = vi.fn().mockResolvedValue({ manifest: first });
    const { service } = state(request);
    const refresh = service.refreshNodeManifest('node');
    const discovery = service.discoverNodeManifest('node');
    await refresh;
    expect(await discovery).toEqual(first);
    expect(await service.discoverNodeManifest('node')).toEqual(first);
    expect(request).toHaveBeenCalledOnce();
    const stale = service.refreshNodeManifest('node');
    const waiting = service.discoverNodeManifest('node');
    service.invalidateNodeManifest('node');
    await stale;
    expect(await waiting).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cached generation for a disconnected peer without changing Workspace state', async () => {
    const first = { manifestVersion: 1, nodeGeneration: 'first' };
    const current = { manifestVersion: 1, nodeGeneration: 'new' };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ manifest: first })
      .mockResolvedValueOnce({ manifest: current });
    const { service } = state(request);
    await service.refreshNodeManifest('node');
    expect(await service.discoverNodeManifest('node', true)).toEqual(current);
    expect(service.restoreNodeManifest('node')).toEqual(first);
  });
  it('does not restore a manifest from a request invalidated by Node disconnection', async () => {
    let resolveRequest!: (value: unknown) => void;
    const current = state(
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRequest = resolve;
          })
      )
    );
    const pending = current.service.refreshNodeManifest('node');
    expect(current.manifestLoading.value).toBe(true);

    current.service.invalidateNodeManifest('node');
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(false);

    resolveRequest({ manifest: { manifestVersion: 1 } });
    await pending;
    expect(current.service.restoreNodeManifest('node')).toBeUndefined();
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(false);
  });

  it('settles the current failed manifest request without stale capabilities', async () => {
    const current = state(
      vi
        .fn()
        .mockResolvedValueOnce({ manifest: { manifestVersion: 1 } })
        .mockRejectedValue(new Error('offline'))
    );
    await current.service.refreshNodeManifest('node');
    await current.service.refreshNodeManifest('node');
    expect(current.manifest.value).toBeUndefined();
    expect(current.manifestLoading.value).toBe(false);
  });

  it.each([
    ['0.9.63', 'v0.9.63'],
    ['V0.9.63', 'v0.9.63'],
    ['', ''],
    [42, '']
  ])('normalizes Server version %s', async (serverVersion, expected) => {
    const current = state(vi.fn().mockResolvedValue({ serverVersion }));
    await current.service.refreshServerCapabilities();
    expect(current.serverVersion.value).toBe(expected);
  });
});
