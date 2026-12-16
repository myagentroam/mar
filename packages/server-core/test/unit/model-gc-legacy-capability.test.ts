import { describe, expect, it } from 'vitest';
import { runtimeModelPayload } from '../../src/run-model-payload.js';
import { conversationRuntimeModels } from '../../src/conversation-context.js';
import { preparedSessionResources } from '../../src/session-execution-context.js';

describe('legacy model delivery without Node capability evidence', () => {
  it('threads connector selections through ordinary prepared execution resources', async () => {
    const connectors = [
      {
        packageId: 'voice-asr',
        version: '1.0.0',
        configVersion: 1,
        instanceId: 'instance-1',
        bindingRevision: 1,
        config: {},
        scenes: ['RUN']
      }
    ];
    const payload = await runtimeModelPayload({
      userId: 1,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: 'model',
      marAgentRuntimeModels: {
        prepare: async () => ({ runtimeScopeId: 'scope', models: [], connectors })
      } as never
    });
    expect(payload).toMatchObject({ connectors });
    expect(preparedSessionResources(payload)).toMatchObject({ connectors });
  });

  it.each(['selected', 'catalog'])(
    'refuses a SOCKS5 proxy on the %s model without capability evidence',
    async (location) => {
      const direct = { id: 'direct', contextGcMode: 'auto' };
      const proxied = { id: 'proxied', socks5Url: 'socks5://proxy.invalid:1080' };
      const models = {
        runtimeForUser: async () => (location === 'selected' ? proxied : direct),
        runtimeConfigurationsForUser: async () =>
          location === 'catalog' ? [direct, proxied] : [direct]
      };
      await expect(
        runtimeModelPayload({
          userId: 1,
          nodeId: 'node',
          workspaceId: 'workspace',
          selectedModelId: 'direct',
          marAgentModels: models as never
        })
      ).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED');
      await expect(
        conversationRuntimeModels({
          userId: 1,
          nodeId: 'node',
          workspaceId: 'workspace',
          selectedModelId: 'direct',
          models: models as never
        })
      ).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED');
    }
  );
  it.each([undefined, 'auto', 'off', 'with_thought'] as const)(
    'permits only the legacy runtime auto value without capability evidence: %s',
    async (contextGcMode) => {
      const selected = contextGcMode === undefined ? { id: 'm' } : { id: 'm', contextGcMode };
      const models = {
        runtimeForUser: async () => selected,
        runtimeConfigurationsForUser: async () => [selected]
      };
      const workspace = runtimeModelPayload({
        userId: 1,
        nodeId: 'node',
        workspaceId: 'workspace',
        selectedModelId: 'm',
        marAgentModels: models as never
      });
      const hosted = conversationRuntimeModels({
        userId: 1,
        nodeId: 'node',
        workspaceId: 'workspace',
        selectedModelId: 'm',
        models: models as never
      });
      if (contextGcMode !== 'auto') {
        await Promise.all([
          expect(workspace).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED'),
          expect(hosted).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED')
        ]);
      } else {
        await expect(workspace).resolves.toMatchObject({ marAgentModel: selected });
        await expect(hosted).resolves.toMatchObject({ model: selected });
      }
    }
  );
});
