import { describe, expect, it, vi } from 'vitest';
import type { NodeCapabilities } from '@myagentroam/protocol';
import type { NodeMetrics } from '../../src/operational.js';
import type { NodeControlChannel } from '../../src/service/node-control-channel.js';
import { NodeConnectionLifecycleService } from '../../src/service/node-connection-lifecycle-service.js';

describe('NodeConnectionLifecycleService', () => {
  it('merges the latest connector snapshot after an asynchronous capability probe', async () => {
    let complete!: (capabilities: NodeCapabilities) => void;
    const detected = new Promise<NodeCapabilities>((resolve) => {
      complete = resolve;
    });
    let current: NodeCapabilities = { platform: 'linux' } as NodeCapabilities;
    const send = vi.fn();
    const service = new NodeConnectionLifecycleService({
      config: () => undefined,
      setConfig: vi.fn(),
      configPath: undefined,
      capabilities: () => current,
      detectCapabilities: () => detected,
      capabilitiesProvided: false,
      stopped: () => false,
      setCapabilities: (value) => (current = value),
      mergeCapabilities: (probe, latest) => ({
        ...probe,
        connectors: latest.connectors
      }),
      control: { send } as unknown as NodeControlChannel,
      metrics: {} as NodeMetrics,
      heartbeatMs: 1000,
      refreshMs: 1000
    });

    const refresh = service.refreshCapabilities();
    const connectors = { apiVersion: 1, packages: [] };
    current = { ...current, connectors } as NodeCapabilities;
    complete({ platform: 'windows' } as NodeCapabilities);
    await refresh;

    expect(current.platform).toBe('windows');
    expect(current.connectors).toEqual(connectors);
    expect(send).toHaveBeenCalledWith('capabilities', current);
  });
});
