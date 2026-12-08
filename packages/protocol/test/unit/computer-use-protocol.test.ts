import { describe, expect, it } from 'vitest';
import {
  computerUseCapabilitySchema,
  computerUseDisableInputSchema,
  computerUseEnableInputSchema,
  computerUseEnableResultSchema,
  nodeCapabilitiesSchema,
  workbenchNodeOperationSchema
} from '../../src/index.js';

const base = {
  apiVersion: 1 as const,
  enabled: false,
  state: 'DISABLED' as const,
  backend: 'PYAUTOGUI' as const,
  supportsScreenshot: false,
  supportsInput: false,
  supportsUnicodePaste: false,
  supportsPrimaryDisplay: false,
  measuredAt: 1
};

describe('Computer Use protocol', () => {
  it('accepts valid lifecycle states and fixed operations', () => {
    expect(computerUseCapabilitySchema.parse(base)).toEqual(base);
    expect(
      computerUseEnableResultSchema.parse({
        capability: {
          ...base,
          enabled: true,
          state: 'AVAILABLE',
          supportsScreenshot: true,
          supportsInput: true,
          supportsUnicodePaste: true,
          supportsPrimaryDisplay: true
        }
      }).capability
    ).toMatchObject({ state: 'AVAILABLE' });
    expect(computerUseEnableInputSchema.parse({ enabled: true })).toEqual({ enabled: true });
    expect(computerUseDisableInputSchema.parse({})).toEqual({});
    expect(workbenchNodeOperationSchema.parse('computer.use.enable')).toBe('computer.use.enable');
    expect(workbenchNodeOperationSchema.parse('computer.use.disable')).toBe('computer.use.disable');
  });

  it.each([true, false])('accepts a v3 switch and strips extensions (enabled: %s)', (enabled) => {
    const capability = { apiVersion: 3, enabled };
    expect(
      computerUseEnableResultSchema.parse({ capability: { ...capability, futureField: true } })
    ).toEqual({ capability });
    for (const apiVersion of [1, 2, 4]) {
      expect(computerUseCapabilitySchema.safeParse({ apiVersion, enabled }).success).toBe(false);
    }
  });

  it('rejects inconsistent capability data', () => {
    expect(
      computerUseCapabilitySchema.safeParse({ ...base, enabled: true, state: 'DISABLED' }).success
    ).toBe(false);
    expect(
      computerUseCapabilitySchema.safeParse({
        ...base,
        enabled: true,
        state: 'AVAILABLE',
        supportsScreenshot: true,
        supportsInput: true,
        supportsUnicodePaste: false,
        supportsPrimaryDisplay: true
      }).success
    ).toBe(false);
    expect(
      computerUseCapabilitySchema.safeParse({
        ...base,
        enabled: true,
        state: 'UNAVAILABLE'
      }).success
    ).toBe(false);
  });

  it('projects Computer Use through Node capabilities', () => {
    const result = nodeCapabilitiesSchema.parse({
      platform: 'windows',
      architecture: 'x64',
      nodeVersion: 'v22.13.0',
      codex: { available: false },
      claudeCode: { available: false },
      computerUse: { ...base, runtimeExecutable: 'C:\\private\\python.exe' }
    });
    expect(result.computerUse).toEqual(base);
  });

  it('accepts a Cua v2 capability without Unicode-paste facts', () => {
    const cua = {
      apiVersion: 2 as const,
      enabled: true,
      state: 'AVAILABLE' as const,
      backend: 'CUA' as const,
      supportsScreenshot: true,
      supportsInput: true,
      supportsPrimaryDisplay: true,
      runtimeVersion: '0.73.3',
      measuredAt: 2
    };
    expect(computerUseCapabilitySchema.parse(cua)).toEqual(cua);
    expect(
      computerUseCapabilitySchema.safeParse({ ...cua, supportsUnicodePaste: true }).success
    ).toBe(false);
    expect(
      computerUseCapabilitySchema.safeParse({ ...cua, apiVersion: 2, backend: 'PYAUTOGUI' }).success
    ).toBe(false);
  });

  it('keeps the v1 Unicode-paste lifecycle constraints while v2 is exempt', () => {
    // v1 DISABLED and INITIALIZING must not claim paste support.
    expect(
      computerUseCapabilitySchema.safeParse({
        ...base,
        enabled: true,
        state: 'INITIALIZING',
        supportsUnicodePaste: true
      }).success
    ).toBe(false);
    // v1 AVAILABLE must keep the historical assertion that paste works.
    expect(
      computerUseCapabilitySchema.safeParse({
        ...base,
        enabled: true,
        state: 'AVAILABLE',
        supportsScreenshot: true,
        supportsInput: true,
        supportsUnicodePaste: false,
        supportsPrimaryDisplay: true
      }).success
    ).toBe(false);
    // The same lifecycle shape is legal for v2 because it has no paste fact.
    expect(
      computerUseCapabilitySchema.safeParse({
        apiVersion: 2,
        enabled: true,
        state: 'INITIALIZING',
        backend: 'CUA',
        supportsScreenshot: false,
        supportsInput: false,
        supportsPrimaryDisplay: false,
        measuredAt: 3
      }).success
    ).toBe(true);
  });
});
