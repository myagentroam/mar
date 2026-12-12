import { describe, expect, it, vi } from 'vitest';
import type { PreparedConnector } from '@myagentroam/protocol';
import type { ConnectorVersionReference } from '../../src/connectors/store.js';
import {
  connectorBindingsForScene,
  connectorReferencesMatch,
  sameConnectorBindings,
  connectorsForScene
} from '../../src/connectors/version-reference.js';

function prepared(packageId: string, version: string): PreparedConnector {
  return {
    packageId,
    version,
    instanceId: `${packageId}-instance`,
    bindingRevision: 1,
    scenes: ['RUN', 'PLAN']
  } as PreparedConnector;
}

function reference(packageId: string, version: string): ConnectorVersionReference {
  return {
    package: { id: packageId, version } as ConnectorVersionReference['package'],
    manifest: {} as ConnectorVersionReference['manifest'],
    directory: '/connectors/package/version',
    installedAt: 1,
    release: vi.fn(async () => undefined)
  };
}

describe('connector admission version references', () => {
  it('requires an exact one-to-one match for every prepared package version', () => {
    expect(
      connectorReferencesMatch(
        [prepared('imagegen', '1.2.0'), prepared('voiceasr', '2.0.0')],
        [reference('voiceasr', '2.0.0'), reference('imagegen', '1.2.0')]
      )
    ).toBe(true);
    expect(
      connectorReferencesMatch([prepared('imagegen', '1.2.0')], [reference('imagegen', '1.1.0')])
    ).toBe(false);
    expect(
      connectorReferencesMatch(
        [prepared('imagegen', '1.2.0'), prepared('imagegen', '1.2.0')],
        [reference('imagegen', '1.2.0')]
      )
    ).toBe(false);
  });

  it('filters the prepared instance set by the actual runner scene before pinning', () => {
    const imagegen = prepared('imagegen', '1.2.0');
    const voice = {
      ...prepared('voiceasr', '2.0.0'),
      scenes: ['RUN']
    } as PreparedConnector;
    expect(connectorsForScene([imagegen, voice], 'PLAN')).toEqual([imagegen]);
    expect(connectorsForScene([imagegen, voice], 'RUN')).toEqual([imagegen, voice]);
  });

  it('accepts renewed tickets but never added, removed or rebound connectors', () => {
    const image = prepared('imagegen', '1');
    const signature = (ticket: string) =>
      connectorBindingsForScene(
        [{ ...image, credentialBindings: { apiKey: { type: 'API_KEY', ticket } } }],
        'RUN'
      );
    const active = signature('a');
    expect(sameConnectorBindings(active, signature('b'))).toBe(true);
    expect(sameConnectorBindings(active, [])).toBe(false);
    expect(sameConnectorBindings([], active)).toBe(false);
    for (const changed of [
      { packageId: 'other' },
      { version: '2' },
      { instanceId: 'other' },
      { bindingRevision: 2 }
    ])
      expect(sameConnectorBindings(active, [{ ...image, ...changed }])).toBe(false);
  });

  it('builds a sorted non-secret binding signature for the selected scene', () => {
    const b = { ...prepared('imagegen', '1.2.0'), instanceId: 'b' };
    const a = { ...prepared('imagegen', '1.2.0'), instanceId: 'a' };
    const script = { ...prepared('voiceasr', '2.0.0'), scenes: ['RUN'] } as PreparedConnector;
    expect(connectorBindingsForScene([b, script, a], 'PLAN')).toEqual([
      {
        packageId: 'imagegen',
        version: '1.2.0',
        instanceId: 'a',
        bindingRevision: 1
      },
      {
        packageId: 'imagegen',
        version: '1.2.0',
        instanceId: 'b',
        bindingRevision: 1
      }
    ]);
  });
});
