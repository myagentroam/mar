import { createEnvelope } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NodeControlMessageService } from '../../src/service/node-control-message-service.js';

describe('Node system status capability ACK', () => {
  it('delivers the exact confirmed API capability even without file or relay bindings', () => {
    const capabilitiesAck = vi.fn();
    const service = new NodeControlMessageService({
      capabilitiesAck,
      handleRuntimeCredentialResponse: () => false
    } as never);
    service.dispatch(
      createEnvelope(
        'ack',
        { type: 'capabilities', systemStatus: { apiVersion: 1 } },
        { replyTo: 'cap-1' }
      )
    );
    expect(capabilitiesAck).toHaveBeenCalledOnce();
    expect(capabilitiesAck).toHaveBeenCalledWith('cap-1', { systemStatus: { apiVersion: 1 } });
  });

  it('does not enable unsupported capability ACK values', () => {
    const capabilitiesAck = vi.fn();
    const service = new NodeControlMessageService({
      capabilitiesAck,
      handleRuntimeCredentialResponse: () => false
    } as never);
    service.dispatch(
      createEnvelope(
        'ack',
        { type: 'capabilities', systemStatus: { apiVersion: 2 } },
        { replyTo: 'cap-2' }
      )
    );
    expect(capabilitiesAck).toHaveBeenCalledWith('cap-2', {});
  });
});
