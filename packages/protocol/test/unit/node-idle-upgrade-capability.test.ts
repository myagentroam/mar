import { describe, expect, it } from 'vitest';
import { nodeCapabilitiesSchema, normalizeNodeUpgradeRegistry } from '../../src/index.js';

const capabilities = {
  platform: 'linux',
  architecture: 'x64',
  nodeVersion: '0.11.39',
  nodeAppVersion: '0.10.1',
  metadata: {
    supervisedUpgrade: true,
    upgradeProgress: { apiVersion: 1 }
  },
  codex: { available: false },
  claudeCode: { available: false }
};

describe('idle-only upgrade negotiation', () => {
  it('strips unknown restart facts but rejects invalid attempt identities', () => {
    const recovery = {
      attemptId: '00000000-0000-4000-8000-000000000001',
      state: 'FAILED',
      errorCode: 'NODE_UPGRADE_INSTALL_TIMEOUT'
    };
    const metadata = {
      supervisorVersion: '0.17.12',
      upgradeRecovery: { ...recovery, ignored: true }
    };
    expect(nodeCapabilitiesSchema.parse({ ...capabilities, metadata }).metadata).toEqual({
      supervisorVersion: '0.17.12',
      upgradeRecovery: recovery
    });
    expect(
      nodeCapabilitiesSchema.safeParse({
        ...capabilities,
        metadata: { upgradeRecovery: { ...recovery, attemptId: 'bad' } }
      }).success
    ).toBe(false);
  });
  it('accepts the explicit metadata capability on the same connection', () => {
    const parsed = nodeCapabilitiesSchema.parse({
      ...capabilities,
      metadata: { ...capabilities.metadata, idleOnlyUpgrade: true }
    });
    expect(parsed.metadata?.idleOnlyUpgrade).toBe(true);
  });

  it('decodes idle support and a terminal legacy result without live progress', () => {
    const metadata = {
      idleOnlyUpgrade: true,
      legacyUpgradeResult: { attemptId: '00000000-0000-4000-8000-000000000001', state: 'SUCCEEDED' }
    };
    expect(nodeCapabilitiesSchema.parse({ ...capabilities, metadata }).metadata).toEqual(metadata);
    expect(
      nodeCapabilitiesSchema.safeParse({
        ...capabilities,
        metadata: {
          ...metadata,
          legacyUpgradeResult: { ...metadata.legacyUpgradeResult, state: 'FAILED' }
        }
      }).success
    ).toBe(false);
  });

  it('keeps the capability optional so manual-upgrade Nodes stay compatible', () => {
    const parsed = nodeCapabilitiesSchema.parse(capabilities);
    expect(parsed.metadata?.idleOnlyUpgrade).toBeUndefined();
  });

  it('rejects a non-boolean or structured value instead of silently enabling idle-only', () => {
    for (const invalid of [{ apiVersion: 1 }, 'true', 1])
      expect(
        nodeCapabilitiesSchema.safeParse({
          ...capabilities,
          metadata: { ...capabilities.metadata, idleOnlyUpgrade: invalid }
        }).success
      ).toBe(false);
  });
});

it('negotiates the npm registry independently and rejects invalid values', () => {
  const parse = (value: unknown) =>
    nodeCapabilitiesSchema.parse({
      ...capabilities,
      metadata: { upgradeRegistry: value, future: true }
    }).metadata;
  expect(parse(true)).toEqual({ upgradeRegistry: true });
  expect(() => parse('true')).toThrow();
  expect(normalizeNodeUpgradeRegistry('https://mirror.example/npm')).toBe(
    'https://mirror.example/npm/'
  );
  for (const bad of [
    'http://mirror.example',
    'https://user:pass@mirror.example',
    'https://a/?token=x',
    'https://a/#x',
    'https://a/ x',
    null
  ])
    expect(normalizeNodeUpgradeRegistry(bad)).toBeUndefined();
});
