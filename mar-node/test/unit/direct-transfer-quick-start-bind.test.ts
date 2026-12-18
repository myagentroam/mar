import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RTCPeerConnection } from 'node-datachannel/polyfill';
import { DirectTransferService } from '../../src/connection/direct-transfer-service.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Quick Start direct transfer peers', () => {
  it.each([
    ['win32', '1', '0.0.0.0'],
    ['win32', undefined, undefined],
    ['linux', '1', undefined]
  ])('uses the intended bind for %s and owner %s', async (platform, owner, address) => {
    vi.stubEnv('MAR_QUICK_START_OWNER', owner);
    vi.stubGlobal(
      'process',
      new Proxy(process, {
        get: (target, key, receiver) =>
          key === 'platform' ? platform : Reflect.get(target, key, receiver)
      })
    );
    const createPeerConnection = vi.fn(() => ({ close: vi.fn() }) as unknown as RTCPeerConnection);
    const service = await DirectTransferService.create({
      nodeGeneration: () => 'generation',
      send: () => {},
      udpPortRange: () => ({ begin: 50_000, end: 50_000 }),
      createPeerConnection
    });
    try {
      expect(
        service.handle({
          type: 'direct.prepare',
          directSessionId: 'transport-0001',
          workbenchConnectionId: 'connection-0001',
          nodeGeneration: 'generation',
          purpose: 'TRANSPORT',
          expiresAt: Date.now() + 60_000,
          fileTicketKey: Buffer.alloc(32, 7).toString('base64url'),
          userAuthorization: {}
        })
      ).toBe(true);
      expect(createPeerConnection).toHaveBeenCalledExactlyOnceWith({
        iceServers: [],
        enableIceUdpMux: false,
        portRangeBegin: 50_000,
        portRangeEnd: 50_000,
        ...(address ? { bindAddress: address } : {})
      });
    } finally {
      service.dispose();
    }
  });
});
