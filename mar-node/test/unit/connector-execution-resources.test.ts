import { expect, it, vi } from 'vitest';
import {
  acquireConnectorVersions,
  connectorCredentialResolver
} from '../../src/connectors/execution-resources.js';
import type { ConnectorVersionReference } from '../../src/connectors/sync.js';

it('gives back acquired versions before rejecting the whole input', async () => {
  const release = vi.fn(async () => {});
  const acquire = vi
    .fn()
    .mockResolvedValueOnce({ release } as Partial<ConnectorVersionReference>)
    .mockRejectedValueOnce(new Error('CONNECTOR_VERSION_UNAVAILABLE'));
  await expect(
    acquireConnectorVersions({ acquire }, [
      { packageId: 'imagegen', version: '1' },
      { packageId: 'voice-asr', version: '2' }
    ])
  ).rejects.toThrow('CONNECTOR_VERSION_UNAVAILABLE');
  expect(acquire).toHaveBeenNthCalledWith(1, 'imagegen', '1');
  expect(acquire).toHaveBeenNthCalledWith(2, 'voice-asr', '2');
  expect(release).toHaveBeenCalledOnce();
});

it('uses registered Node credentials only for the fixed resolver and discards late values', async () => {
  const config = {
    serverUrl: 'http://localhost:1234/',
    nodeId: 'node-1',
    credential: 'node-proof',
    allowedRoots: []
  };
  const input = {
    ticket: 'signed',
    name: 'apiKey',
    runtimeScopeId: 'scope',
    executionId: 'execution'
  };
  const controller = new AbortController();
  const request = vi.fn(async () => Response.json({ type: 'API_KEY', value: 'fixture' }));
  const get = connectorCredentialResolver(() => config, request);
  await expect(get(input, controller.signal)).resolves.toEqual({
    type: 'API_KEY',
    value: 'fixture'
  });
  expect(request).toHaveBeenCalledWith(
    'http://localhost:1234/api/connectors/runtime/credentials/resolve',
    expect.objectContaining({
      redirect: 'error',
      method: 'POST',
      headers: expect.objectContaining({
        authorization: 'Bearer node-proof',
        'x-mar-node-id': 'node-1'
      }),
      body: JSON.stringify(input)
    })
  );
  const late = get(input, controller.signal);
  controller.abort();
  await expect(late).rejects.toMatchObject({ name: 'AbortError' });
  request.mockResolvedValueOnce(new Response('private diagnostic', { status: 403 }));
  await expect(get(input, new AbortController().signal)).rejects.toThrow(
    'CONNECTOR_CREDENTIAL_UNAVAILABLE'
  );
});
