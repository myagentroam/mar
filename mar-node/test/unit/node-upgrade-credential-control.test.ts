import { describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@myagentroam/protocol';
import { NodeUpgradeCredentialControl } from '../../src/service/node-upgrade-credential-control.js';

describe('upgrade report credential control', () => {
  it('requires a correlated legacy authorization rather than a progress token', async () => {
    const send = vi.fn();
    const control = new NodeUpgradeCredentialControl(send);
    control.setFeatures({ nodeUpgradeProgress: { apiVersion: 1 } });
    const rejected = control.authorizeLegacy('attempt');
    const first = send.mock.calls[0]![0];
    expect(first.payload).toEqual({ attemptId: 'attempt', legacy: true });
    control.handle(
      createEnvelope(
        'node.upgrade.credential.response',
        { token: 'x'.repeat(43) },
        { replyTo: first.id }
      )
    );
    await expect(rejected).rejects.toThrow('NODE_UPGRADE_CREDENTIAL_REJECTED');
    const authorized = control.authorizeLegacy('attempt');
    control.handle(
      createEnvelope(
        'node.upgrade.credential.response',
        { authorized: true },
        { replyTo: send.mock.calls[1]![0].id }
      )
    );
    await expect(authorized).resolves.toBeUndefined();
  });

  it('requires the server feature and correlates the response on the authenticated channel', async () => {
    const send = vi.fn();
    const control = new NodeUpgradeCredentialControl(send);
    await expect(control.request('attempt')).rejects.toThrow('NODE_UPGRADE_CREDENTIAL_UNAVAILABLE');
    control.setFeatures({ nodeUpgradeProgress: { apiVersion: 1 } });
    const pending = control.request('attempt');
    const request = send.mock.calls[0]![0];
    expect(request.type).toBe('node.upgrade.credential.request');
    control.handle(
      createEnvelope(
        'node.upgrade.credential.response',
        { token: 'x'.repeat(43) },
        { replyTo: 'other' }
      )
    );
    control.handle(
      createEnvelope(
        'node.upgrade.credential.response',
        { token: 'x'.repeat(43) },
        { replyTo: request.id }
      )
    );
    await expect(pending).resolves.toBe('x'.repeat(43));
  });

  it('does not expose rejection details from a credential response', async () => {
    const send = vi.fn();
    const control = new NodeUpgradeCredentialControl(send);
    control.setFeatures({ nodeUpgradeProgress: { apiVersion: 1 } });
    const pending = control.request('attempt');
    control.handle(
      createEnvelope(
        'node.upgrade.credential.response',
        { error: { code: 'UNKNOWN_PEER_ERROR', message: 'The Server refused the request.' } },
        { replyTo: send.mock.calls[0]![0].id }
      )
    );
    await expect(pending).rejects.toThrow('NODE_UPGRADE_CREDENTIAL_REJECTED');
  });

  it('rejects a pending request on disconnect and disables the feature', async () => {
    const control = new NodeUpgradeCredentialControl(() => undefined);
    control.setFeatures({ nodeUpgradeProgress: { apiVersion: 1 } });
    const pending = control.request('attempt');
    control.disconnect();
    await expect(pending).rejects.toThrow('NODE_UPGRADE_CREDENTIAL_UNAVAILABLE');
    await expect(control.request('attempt')).rejects.toThrow('NODE_UPGRADE_CREDENTIAL_UNAVAILABLE');
  });
});
