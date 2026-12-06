import { describe, expect, it } from 'vitest';
import { upgradeFailureDiagnostic } from '../../src/service/node-idle-upgrade-service.js';

describe('upgrade failure diagnostics', () => {
  it('keeps the stable code plus bounded message and details', () => {
    expect(
      upgradeFailureDiagnostic({
        code: 'NODE_UPGRADE_HANDOFF_UNAVAILABLE',
        message: 'The Node could not hand off the upgrade to its Supervisor.',
        details: 'handoff channel unavailable',
        step: 'CLOSING_NODE',
        kind: 'INSTALL'
      })
    ).toBe(
      'NODE_UPGRADE_HANDOFF_UNAVAILABLE: The Node could not hand off the upgrade to its Supervisor. — handoff channel unavailable'
    );
  });

  it('falls back to the code when the attempt has no diagnostic and skips missing failures', () => {
    expect(
      upgradeFailureDiagnostic({
        code: 'INSTALL_FAILED',
        message: '',
        step: 'INSTALLING',
        kind: 'INSTALL'
      })
    ).toBe('INSTALL_FAILED');
    expect(upgradeFailureDiagnostic(undefined)).toBeUndefined();
  });
});
