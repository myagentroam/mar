import { describe, expect, it, vi } from 'vitest';
import type { SystemStatusRequest } from '../../src/service/system-status-service.js';
import { createSystemStatusService } from '../../src/service/system-status-service.js';

describe('system status HTTP service', () => {
  it('does not issue any endpoint requests when status access is unavailable', async () => {
    const request = vi.fn();
    const service = createSystemStatusService(request, false);

    expect(service).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('uses typed summary, detail and page routes with the requested bounded window', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const request: SystemStatusRequest = async <T>(path: string, init?: RequestInit) => {
      calls.push([path, init]);
      return {} as T;
    };
    const service = createSystemStatusService(request, true)!;
    const signal = new AbortController().signal;

    await service.summary(90, signal);
    await service.detail('memoryPrepare', 30, signal);
    await service.nodes(2, 7, signal);

    expect(calls.map(([path]) => path)).toEqual([
      '/api/admin/system-status?days=90',
      '/api/admin/system-status/detail?days=30&key=memoryPrepare',
      '/api/admin/system-status/nodes?days=7&page=2'
    ]);
    expect(calls.every(([, init]) => init?.signal === signal)).toBe(true);
  });
});
