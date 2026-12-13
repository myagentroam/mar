import { describe, expect, it } from 'vitest';
import {
  connectorCapabilitySchema,
  connectorConnectionDetailsSchema,
  connectorPackagesResponseSchema,
  connectorCredentialRequestSchema,
  connectorPatchSchema,
  executionPrepareResponseSchema,
  preparedExecutionSchema
} from '../../src/index.js';

const image = {
  packageId: 'imagegen',
  version: '1.0.0',
  configVersion: 1,
  instanceId: 'instance',
  bindingRevision: 1,
  config: { provider: 'OPENAI' },
  scenes: ['RUN'],
  credentialBindings: { apiKey: { type: 'API_KEY', ticket: 'signed' } }
};
describe('connector protocol', () => {
  it('limits editor connection details to a revision and named SOCKS5 URLs', () => {
    const details = { revision: 3, proxies: { outbound: 'socks5://example.test:1080' } };
    expect(connectorConnectionDetailsSchema.parse(details)).toEqual(details);
    expect(
      connectorConnectionDetailsSchema.safeParse({ ...details, apiKey: 'hidden' }).success
    ).toBe(false);
    expect(
      connectorConnectionDetailsSchema.safeParse({
        revision: 3,
        proxies: { outbound: 'https://example.test' }
      }).success
    ).toBe(false);
  });
  it('preserves the source name without trusting arbitrary preparation fields', () => {
    const item = { ...image, sourceId: 'office' };
    expect(preparedExecutionSchema.parse({ connectors: [{ ...item, future: true }] })).toEqual({
      connectors: [item]
    });
    expect(
      preparedExecutionSchema.safeParse({ connectors: [{ ...item, sourceId: '../office' }] })
        .success
    ).toBe(false);
  });
  it('projects the same bounded connector list for relay and background runs', () => {
    const input = { connectors: [{ ...image, future: true }] };
    expect(preparedExecutionSchema.parse(input)).toEqual({ connectors: [image] });
    expect(
      executionPrepareResponseSchema.parse({ context: { ...input, secretEnvironment: {} } })
    ).toMatchObject({ context: { connectors: [image] } });
    for (const connectors of [
      [image, image],
      [{ ...image, version: '../other' }],
      [{ ...image, credentialBindings: { apiKey: { type: 'API_KEY', value: 'inline' } } }],
      [{ ...image, config: { modelId: 'x'.repeat(70000) } }]
    ])
      expect(preparedExecutionSchema.safeParse({ connectors }).success).toBe(false);
  });
  it('negotiates unified execution without treating extra capability fields as grants', () => {
    const previous = { apiVersion: 1, packages: [] };
    expect(connectorCapabilitySchema.parse(previous)).toEqual(previous);
    const current = { ...previous, unifiedExecution: true };
    expect(connectorCapabilitySchema.parse({ ...current, futureField: true })).toEqual(current);
    expect(
      connectorCapabilitySchema.safeParse({ ...current, unifiedExecution: 'true' }).success
    ).toBe(false);
  });
  it('preserves an explicit empty capability and rejects ambiguous package reports', () => {
    const item = {
      id: 'imagegen',
      version: '1.0.0',
      runtimeApiVersion: 1,
      configVersion: 1,
      contentHash: 'a'.repeat(64),
      size: 1024
    };
    const packages = Array.from({ length: 131 }, (_, i) => ({ ...item, id: `custom-${i}` }));
    const failures = packages.map(({ id }) => ({ id: `${id}-failed`, code: 'SYNC_FAILED' }));
    expect(connectorPackagesResponseSchema.parse({ packages }).packages).toHaveLength(131);
    expect(connectorCapabilitySchema.parse({ apiVersion: 1, packages, failures })).toMatchObject({
      packages,
      failures
    });
    expect(connectorCapabilitySchema.parse({ apiVersion: 2, packages: [], future: 1 })).toEqual({
      apiVersion: 2,
      packages: []
    });
    expect(
      connectorCapabilitySchema.safeParse({ apiVersion: 1, packages: [item, item] }).success
    ).toBe(false);
  });
  it('keeps the target and identity out of name-based reads and config edits', () => {
    const read = { name: 'proxy', ticket: 'signed', runtimeScopeId: 'run', executionId: 'exec' };
    expect(connectorCredentialRequestSchema.parse(read)).toEqual(read);
    expect(connectorCredentialRequestSchema.safeParse({ ...read, userId: 1 }).success).toBe(false);
    const edit = { expectedRevision: 3, configVersion: 1, config: { socks5Url: null } };
    expect(connectorPatchSchema.parse(edit)).toEqual(edit);
    expect(connectorPatchSchema.safeParse({ ...edit, packageId: 'other' }).success).toBe(false);
  });
});
