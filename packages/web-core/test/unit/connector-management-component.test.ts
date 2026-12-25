import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import type { ResourceOwnership } from '@myagentroam/protocol';
import ConnectorManagement from '../../src/view/settings/ConnectorManagement.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';
import { i18n } from '../../src/service/locale-preference-service.js';

vi.mock('@myagentroam/mar-ui/select', () => import('./support/mar-select-stub.js'));

afterEach(() => vi.restoreAllMocks());

describe('Connector management component', () => {
  it('derives the owner picker state without serializing until a valid create submit', async () => {
    const context = reactive<Record<string, unknown>>({
      ownerType: 'PERSONAL',
      ownerOrganizationId: undefined
    });
    const ownership = vi.fn((): ResourceOwnership => {
      if (context['ownerType'] === 'ORGANIZATION') {
        const organizationId = context['ownerOrganizationId'];
        if (typeof organizationId !== 'number') throw new Error('MAR_AGENT_MODEL_CONFIG_INVALID');
        return { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationId };
      }
      return { ownerType: 'PERSONAL', ownerUserId: 4 };
    });
    const validateOwnership = vi.fn(
      async () =>
        context['ownerType'] !== 'ORGANIZATION' ||
        typeof context['ownerOrganizationId'] === 'number'
    );
    const instance = {
      id: 'imagegen-organization',
      packageId: 'imagegen',
      configVersion: 1,
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 },
      revision: 1,
      enabled: true,
      defaultEnabled: true,
      config: {},
      configured: {}
    };
    const personalInstance = {
      ...instance,
      id: 'imagegen-personal',
      ownership: { ownerType: 'PERSONAL', ownerUserId: 4 }
    };
    let storedInstances: Array<typeof instance | typeof personalInstance> = [personalInstance];
    const writes: unknown[] = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/connectors/catalog')
        return {
          catalog: [
            {
              id: 'imagegen',
              name: 'ImageGen',
              version: '1.0.0',
              configVersion: 1,
              scenes: ['RUN'],
              capabilities: ['SCRIPT']
            }
          ]
        };
      if (path === '/api/connectors/instances' && init?.method === undefined)
        return { instances: storedInstances };
      if (path === '/api/connectors/instances' && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        storedInstances = [...storedInstances, instance];
        return { instance };
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const view = renderComponent(
      ConnectorManagement,
      {
        request: request as never,
        writable: true,
        ownership,
        ownershipContext: context
      },
      {},
      { validate: validateOwnership }
    );
    try {
      await flushComponent();
      expect(ownership).not.toHaveBeenCalled();
      const button = (key: string) =>
        view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === i18n.global.t('marAgentModels.' + key))!;
      const table = () => view.findAll('MarTable')[0]!.props['data'];
      expect(table()).toHaveLength(1);
      expect(
        view
          .findAll('MarButton')
          .slice(0, 2)
          .map((node) => textContent(node).trim())
      ).toEqual([
        i18n.global.t('marAgentModels.refresh'),
        i18n.global.t('marAgentModels.connectorNew')
      ]);
      await trigger(button('connectorNew'), 'onClick');
      await trigger(view.findAll('MarSelect')[0]!, 'onUpdate:modelValue', 'imagegen');
      expect(button('connectorCreate').props['disabled']).toBe(true);
      await trigger(button('connectorCreate'), 'onClick');
      expect(ownership).not.toHaveBeenCalled();
      context['ownerType'] = 'ORGANIZATION';
      await flushComponent();
      expect(table()).toHaveLength(1);
      const save = button('connectorCreate');
      await trigger(save, 'onClick');
      await flushComponent();
      expect(validateOwnership).toHaveBeenCalledOnce();
      expect(ownership).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);

      context['ownerOrganizationId'] = 8;
      await trigger(save, 'onClick');
      await flushComponent();
      expect(ownership).toHaveBeenCalledOnce();
      expect(writes[0]).toMatchObject({
        packageId: 'imagegen',
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 }
      });
    } finally {
      view.unmount();
    }
  });
  it.each(['validation', 'write'])(
    'keeps a replacement editor open during delayed %s',
    async (stage) => {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const writes: string[] = [];
      const templates = ['alpha', 'beta'].map((id) => ({
        id,
        name: id,
        version: '1.0.0',
        configVersion: 1,
        scenes: ['RUN'],
        capabilities: ['SCRIPT']
      }));
      const request = async (path: string, init?: RequestInit) => {
        if (path.endsWith('/catalog')) return { catalog: templates };
        if (!init?.method) return { instances: [] };
        const input = JSON.parse(String(init.body));
        writes.push(input.packageId);
        if (stage === 'write') await wait;
        return {
          instance: {
            ...input,
            ownership: { ownerType: 'PERSONAL', ownerUserId: 4 },
            id: 'created',
            revision: 1,
            configured: {}
          }
        };
      };
      const view = renderComponent(
        ConnectorManagement,
        { request, writable: true },
        {},
        {
          validate: async () => {
            if (stage === 'validation') await wait;
            return true;
          }
        }
      );
      const buttons = (key: string) =>
        view
          .findAll('MarButton')
          .filter((node) => textContent(node).trim() === i18n.global.t('marAgentModels.' + key));
      try {
        await flushComponent();
        await trigger(buttons('connectorNew')[0]!, 'onClick');
        await trigger(view.findAll('MarSelect')[0]!, 'onUpdate:modelValue', 'alpha');
        const pending = trigger(buttons('connectorCreate')[0]!, 'onClick');
        await flushComponent();
        await trigger(buttons('cancel')[0]!, 'onClick');
        await trigger(buttons('connectorNew')[0]!, 'onClick');
        await trigger(view.findAll('MarSelect')[0]!, 'onUpdate:modelValue', 'beta');
        release();
        await pending;
        expect(buttons('connectorCreate')).toHaveLength(1);
        expect(writes).toEqual(stage === 'write' ? ['alpha'] : []);
        await trigger(buttons('connectorCreate')[0]!, 'onClick');
        expect(writes.at(-1)).toBe('beta');
      } finally {
        release();
        view.unmount();
      }
    }
  );
});
