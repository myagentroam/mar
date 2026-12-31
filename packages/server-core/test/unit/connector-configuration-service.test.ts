import { ConnectorUploadService } from '../../src/connector-upload-service.js';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import type { ConnectorManifest } from '@myagentroam/protocol';
import {
  ConnectorConfigurationService,
  type ConnectorExecutionScope
} from '../../src/connector-configuration-service.js';
import type { NetworkProxyResolver } from '../../src/network-proxy-service.js';

const manifest: ConnectorManifest = {
  id: 'imagegen',
  name: 'ImageGen',
  version: '1.0.0',
  configVersion: 1,
  manifestVersion: 1,
  runtimeApiVersion: 1,
  scenes: ['RUN', 'HOSTED'],
  tools: ['imagegen'],
  configSchema: {
    type: 'object',
    additionalProperties: false,
    oneOf: [
      {
        properties: {
          provider: { type: 'string', const: 'OPENAI', 'x-labelKey': 'connectors.provider' },
          authType: { type: 'string', const: 'API_KEY', 'x-labelKey': 'connectors.authType' },
          modelId: { type: 'string', 'x-labelKey': 'connectors.model' },
          apiKey: {
            type: 'string',
            writeOnly: true,
            minLength: 1,
            'x-labelKey': 'connectors.apiKey'
          },
          socks5Url: {
            type: 'string',
            format: 'socks5-url',
            writeOnly: true,
            'x-labelKey': 'connectors.proxy'
          }
        },
        required: ['provider', 'authType', 'modelId', 'apiKey']
      },
      {
        properties: {
          provider: { type: 'string', const: 'OPENAI', 'x-labelKey': 'connectors.provider' },
          authType: { type: 'string', const: 'CODEX_OAUTH', 'x-labelKey': 'connectors.authType' },
          modelId: { type: 'string', 'x-labelKey': 'connectors.model' },
          credentialId: {
            type: 'string',
            format: 'codex-credential',
            'x-labelKey': 'connectors.credential'
          }
        },
        required: ['provider', 'authType', 'modelId', 'credentialId']
      }
    ]
  },
  credentials: {
    auth: { type: 'API_KEY', field: 'apiKey' },
    proxy: { type: 'SOCKS5_URL', field: 'socks5Url' },
    codex: { type: 'CODEX_OAUTH', field: 'credentialId' }
  }
};

function setup(input?: {
  instances?: Array<Record<string, unknown>>;
  node?: Array<Record<string, unknown>>;
  workspace?: Array<Record<string, unknown>>;
  allow?: boolean;
  networkProxies?: Pick<NetworkProxyResolver, 'resolveForOwner' | 'describe' | 'assertBinding'>;
}) {
  const instances = input?.instances ?? [];
  const node = input?.node ?? [];
  const workspace = input?.workspace ?? [];
  const execute = vi.fn(async (sql: string, args?: readonly unknown[]) => {
    if (sql.includes('FROM mar_agent_image_models')) {
      if (sql.includes('WHERE id=?'))
        return [instances.filter((row) => row['id'] === args?.[0]), []];
      if (sql.includes("m.owner_user_id=? OR m.owner_type='ORGANIZATION'")) {
        const field = sql.includes('AND u.source_id=?')
          ? 'source_id'
          : sql.includes('AND m.package_id=?')
            ? 'package_id'
            : undefined;
        const user = args?.at(field ? -2 : -1);
        const rows = instances.filter(
          (row) =>
            (row['owner_user_id'] === user || row['owner_type'] === 'ORGANIZATION') &&
            (!field || row[field] === args?.at(-1))
        );
        return [
          rows.map((row) => {
            const n = sql.includes('JOIN connector_node_overrides')
              ? node.find((o) => o['instance_id'] === row['id'] && o['node_id'] === args?.[0])
              : undefined;
            const w = sql.includes('JOIN connector_workspace_overrides')
              ? workspace.find(
                  (o) =>
                    o['instance_id'] === row['id'] &&
                    o['node_id'] === args?.[1] &&
                    o['workspace_id'] === args?.[2]
                )
              : undefined;
            return {
              ...row,
              node_mode: n?.['mode'],
              node_revision: n?.['revision'],
              workspace_mode: w?.['mode'],
              workspace_revision: w?.['revision']
            };
          }),
          []
        ];
      }
      return [instances, []];
    }
    if (sql.includes('FROM connector_node_overrides'))
      return [
        node.filter((row) => row['instance_id'] === args?.[0] && row['node_id'] === args?.[1]),
        []
      ];
    if (sql.includes('FROM connector_workspace_overrides'))
      return [
        workspace.filter(
          (row) =>
            row['instance_id'] === args?.[0] &&
            row['node_id'] === args?.[1] &&
            row['workspace_id'] === args?.[2]
        ),
        []
      ];
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  const access = {
    distributionTargets: vi.fn(
      async () => 'SELECT NULL AS instance_id,NULL AS workspace_id WHERE FALSE'
    ),
    organizationAncestors: vi.fn(
      async (_ids: readonly number[]): Promise<ReadonlyMap<number, ReadonlySet<number>>> =>
        new Map()
    ),
    canManageInstance: vi.fn(async () => input?.allow ?? true),
    canUseInstance: vi.fn(async () => input?.allow ?? true),
    assertOwnershipSelection: vi.fn(async () => undefined),
    assertTargetAccess: vi.fn(async () => undefined),
    canManageTarget: vi.fn(async () => input?.allow ?? true),
    lockOverrideTarget: vi.fn(async () => undefined),
    lockConnectorCredentialDocument: vi.fn(async () => undefined),
    lockOwnership: vi.fn(async () => undefined),
    cleanupInstance: vi.fn(async () => undefined),
    isPersonalTarget: vi.fn(async () => true),
    assertCodexBinding: vi.fn(async () => undefined)
  };
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
    execute: vi.fn(async (sql: string, args?: readonly unknown[]) => {
      if (sql.includes('JOIN connector_node_overrides')) return execute(sql, args);
      if (sql.includes('FROM mar_agent_image_models')) {
        if (sql.includes('WHERE id=?'))
          return [instances.filter((row) => row['id'] === args?.[0]), []];
        return [instances, []];
      }
      if (sql.includes('FROM connector_node_overrides'))
        return [
          node.filter((row) => row['instance_id'] === args?.[0] && row['node_id'] === args?.[1]),
          []
        ];
      if (sql.includes('FROM connector_workspace_overrides'))
        return [
          workspace.filter(
            (row) =>
              row['instance_id'] === args?.[0] &&
              row['node_id'] === args?.[1] &&
              row['workspace_id'] === args?.[2]
          ),
          []
        ];
      if (sql.startsWith('INSERT INTO connector_node_overrides')) {
        const [instanceId, nodeId, mode, revision] = args ?? [];
        const existing = node.find(
          (row) => row['instance_id'] === instanceId && row['node_id'] === nodeId
        );
        const saved = { instance_id: instanceId, node_id: nodeId, mode, revision };
        if (existing) Object.assign(existing, saved);
        else node.push(saved);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('INSERT INTO connector_workspace_overrides')) {
        const [instanceId, nodeId, workspaceId, mode, revision] = args ?? [];
        const existing = workspace.find(
          (row) =>
            row['instance_id'] === instanceId &&
            row['node_id'] === nodeId &&
            row['workspace_id'] === workspaceId
        );
        const saved = {
          instance_id: instanceId,
          node_id: nodeId,
          workspace_id: workspaceId,
          mode,
          revision
        };
        if (existing) Object.assign(existing, saved);
        else workspace.push(saved);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('UPDATE mar_agent_image_models')) {
        const [packageId, configVersion, config, enabled, defaultEnabled, bindingBump, , id] =
          args ?? [];
        const existing = instances.find((row) => row['id'] === id);
        if (existing)
          Object.assign(existing, {
            package_id: packageId,
            config_version: configVersion,
            config: String(config),
            enabled: enabled ? 1 : 0,
            default_enabled: defaultEnabled ? 1 : 0,
            revision: Number(existing['revision']) + 1,
            binding_revision: Number(existing['binding_revision']) + Number(bindingBump)
          });
        return [{ affectedRows: existing ? 1 : 0 }, []];
      }
      throw new Error(`Unexpected connection SQL: ${sql}`);
    })
  };
  const raw = { execute, getConnection: async () => connection } as unknown as Pool;
  const service = new ConnectorConfigurationService(
    { raw },
    {
      catalog: [manifest],
      access,
      ...(input?.networkProxies ? { networkProxies: input.networkProxies } : {})
    }
  );
  return { service, access, execute, raw };
}

function storedRow(
  id: string,
  config: Record<string, unknown>,
  options: Record<string, unknown> = {}
) {
  return {
    id,
    name: 'ImageGen',
    owner_type: 'PERSONAL',
    owner_user_id: 7,
    owner_organization_id: null,
    package_id: 'imagegen',
    config_version: 1,
    config: JSON.stringify(config),
    enabled: 1,
    default_enabled: 1,
    revision: 1,
    binding_revision: 1,
    created_by: 7,
    created_at: 1,
    updated_at: 1,
    ...options
  };
}

const scope: ConnectorExecutionScope = {
  userId: 7,
  nodeId: 'node-a',
  workspaceId: 'ws-a',
  scene: 'RUN'
};

describe('ConnectorConfigurationService', () => {
  const valid = { provider: 'OPENAI', authType: 'API_KEY', modelId: 'image', apiKey: 'secret' };
  it('locks creator and personal owner before built-in and ZIP writes after admission', async () => {
    const { service, access, raw } = setup();
    const upload = new ConnectorUploadService(raw, access);
    const connection = await raw.getConnection();
    const execute = vi.mocked(connection.execute);
    for (const ownership of [
      { ownerType: 'PERSONAL', ownerUserId: 7 },
      { ownerType: 'ORGANIZATION', ownerOrganizationId: 9 }
    ] as const) {
      for (const create of [
        () =>
          service.create(7, {
            ownership,
            packageId: 'imagegen',
            configVersion: 1,
            enabled: true,
            defaultEnabled: true,
            config: valid
          }),
        () => upload.publish(7, Buffer.alloc(0), ownership)
      ]) {
        execute.mockResolvedValueOnce([[], []]);
        await expect(create()).rejects.toThrow('USER_NOT_FOUND');
        expect(execute).toHaveBeenLastCalledWith(
          expect.stringMatching(/SELECT id FROM users .*FOR SHARE/u),
          [7]
        );
      }
    }
    expect(connection.rollback).toHaveBeenCalledTimes(4);
    expect(connection.commit).not.toHaveBeenCalled();
  });
  it('prefilters unrelated personal rows before parsing and still lists disabled candidates', async () => {
    const { service, access } = setup({
      instances: [
        storedRow('my', valid, { enabled: 0 }),
        storedRow('other', {}, { owner_user_id: 8, config: '[]' }),
        storedRow('org', valid, {
          owner_type: 'ORGANIZATION',
          owner_user_id: null,
          owner_organization_id: 9
        })
      ]
    });
    expect((await service.getInstances(7)).map((x) => x.id)).toEqual(['my', 'org']);
    expect((await service.getOverrides(7, { nodeId: 'node-a' })).map((x) => x.instanceId)).toEqual([
      'my',
      'org'
    ]);
    expect(access.canManageInstance).toHaveBeenCalledTimes(2);
    await expect(service.getInstances(8)).rejects.toThrow('CONNECTOR_CONFIG_STORED_INVALID');
  });
  it.each([{ modelId: '' }, { apiKey: '  ' }, { socks5Url: 'socks5://proxy.example:0' }])(
    'rejects invalid fields %j on writes and skips stale rows',
    async (patch) => {
      const { service } = setup({ instances: [storedRow('i1', { ...valid, ...patch })] });
      await expect(
        service.update(7, 'i1', { configVersion: 1, expectedRevision: 1, config: patch })
      ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
      expect(await service.selectForExecution(scope)).toEqual([]);
    }
  );
  it('isolates unavailable templates and checks permissions before merging a patch', async () => {
    const instances = [storedRow('i1', valid, { config_version: 2 }), storedRow('ok', valid)];
    const { service } = setup({ instances });
    expect((await service.getInstances(7))[0]).toMatchObject({
      unavailable: true,
      config: {},
      configured: {}
    });
    expect((await service.selectForExecution(scope)).map((s) => s.instanceId)).toEqual(['ok']);
    await expect(
      setup({ instances, allow: false }).service.update(8, 'ok', {
        configVersion: 1,
        expectedRevision: 1,
        config: { bad: 'field' }
      })
    ).rejects.toThrow('CONNECTOR_INSTANCE_NOT_FOUND');
  });
  it('projects catalog capabilities and hides write-only fields and static credentials from instance reads', async () => {
    const { service } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'key-sentinel',
          socks5Url: 'socks5://proxy.example:1080'
        })
      ]
    });
    expect(service.getCatalog()).toEqual([
      expect.objectContaining({ id: 'imagegen', capabilities: ['TOOL'] })
    ]);
    const instance = await service.getInstance(7, 'i1');
    expect(instance.config).toEqual({
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-1'
    });
    expect(instance.configured).toEqual({ auth: true, proxy: true, codex: false });
    expect(JSON.stringify(instance)).not.toContain('key-sentinel');
    expect(await service.connectionDetails(7, 'i1')).toEqual({
      revision: 1,
      proxies: { socks5Url: 'socks5://proxy.example:1080' }
    });
  });

  it('checks instance management and active bindings before returning a saved proxy', async () => {
    const instances = [
      storedRow('oauth', {
        provider: 'OPENAI',
        authType: 'CODEX_OAUTH',
        credentialId: 'cred',
        socks5Url: 'socks5://inactive.example:1080'
      })
    ];
    await expect(
      setup({ instances, allow: false }).service.connectionDetails(8, 'oauth')
    ).rejects.toThrow('CONNECTOR_INSTANCE_NOT_FOUND');
    await expect(setup({ instances }).service.connectionDetails(7, 'oauth')).resolves.toEqual({
      revision: 1,
      proxies: {}
    });
  });

  it('reads target state once per request without caching instance grants or personal eligibility', async () => {
    const instances = Array.from({ length: 64 }, (_, index) =>
      storedRow(`script-${index}`, valid, { package_id: `script-${index}`, default_enabled: 0 })
    );
    const catalog = instances.map(({ id }) => ({
      ...manifest,
      id,
      scripts: [{ name: 'run', file: 'run.sh', credentials: [] }]
    }));
    const { raw, access, execute } = setup({
      instances,
      node: [{ instance_id: 'script-0', node_id: 'node-a', mode: 'ON', revision: 'n0' }],
      workspace: [
        {
          instance_id: 'script-1',
          node_id: 'node-a',
          workspace_id: 'other',
          mode: 'ON',
          revision: 'other'
        }
      ]
    });
    const service = new ConnectorConfigurationService({ raw }, { catalog, access });
    const target = { nodeId: 'node-a', workspaceId: 'ws-a' };
    const rows = await service.getOverrides(7, target);
    expect(rows).toHaveLength(64);
    expect(rows[0]).toMatchObject({
      mode: 'INHERIT',
      source: 'NODE',
      revision: null,
      effectiveEnabled: true
    });
    expect(access.canManageTarget).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await service.selectForExecution(scope)).toMatchObject([{ instanceId: 'script-0' }]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(access.canUseInstance).toHaveBeenCalledTimes(128);
    expect(access.isPersonalTarget).toHaveBeenCalledTimes(2);
    access.isPersonalTarget.mockResolvedValue(false);
    expect(await service.selectForExecution(scope)).toEqual([]);
    expect(await service.getOverrides(7, target)).toEqual([]);
    expect(access.isPersonalTarget).toHaveBeenCalledTimes(4);
    access.canManageTarget.mockResolvedValue(false);
    expect(await service.getOverrides(7, target)).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('keeps shared instances visible on managed non-personal targets and rechecks their grants', async () => {
    const { service, access } = setup({
      instances: [
        storedRow('private', valid),
        storedRow('shared', valid, {
          owner_type: 'ORGANIZATION',
          owner_user_id: null,
          owner_organization_id: 17
        })
      ]
    });
    access.isPersonalTarget.mockResolvedValue(false);
    const target = { nodeId: 'node-a' };
    expect(await service.selectForExecution(scope)).toMatchObject([{ instanceId: 'private' }]);
    expect(await service.getOverrides(7, target)).toMatchObject([
      { instanceId: 'shared', shadowed: true }
    ]);
    access.canUseInstance.mockResolvedValue(false);
    expect(await service.getOverrides(7, target)).toEqual([]);
  });

  it('ignores former personal overrides once a node is shared, without masking a live organization setting', async () => {
    const node = [{ instance_id: 'mine', node_id: 'node-a', mode: 'ON', revision: 'old' }];
    const { service, access } = setup({
      node,
      instances: [
        storedRow('mine', valid, { default_enabled: 0 }),
        storedRow('org', valid, {
          owner_type: 'ORGANIZATION',
          owner_user_id: null,
          owner_organization_id: 17
        })
      ]
    });
    access.isPersonalTarget.mockResolvedValue(false);
    expect((await service.selectForExecution(scope)).map((row) => row.instanceId)).toEqual(['org']);
    const rows = await service.getOverrides(7, scope);
    expect(rows.map((row) => row.instanceId)).toEqual(['org']);
    expect(rows[0]?.shadowed).toBeUndefined();
    access.isPersonalTarget.mockResolvedValue(true);
    expect((await service.selectForExecution(scope)).map((row) => row.instanceId)).toEqual([
      'mine'
    ]);
  });

  it('uses the most specific explicit override and sends only public config plus binding descriptions', async () => {
    const { service } = setup({
      instances: [
        storedRow('default', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'secret-a'
        }),
        storedRow('node', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'secret-b'
        })
      ],
      node: [{ instance_id: 'node', node_id: 'node-a', mode: 'ON', revision: 'node-r' }],
      workspace: [
        {
          instance_id: 'default',
          node_id: 'node-a',
          workspace_id: 'ws-a',
          mode: 'ON',
          revision: 'ws-r'
        }
      ]
    });
    const selected = await service.selectForExecution(scope);
    expect(selected.map(({ instanceId }) => instanceId)).toEqual(['default']);
    expect(JSON.stringify(selected)).not.toContain('secret');
  });

  it('chooses workspace over node for ordinary and hosted execution', async () => {
    const { service } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'secret-a'
        })
      ],
      node: [{ instance_id: 'i1', node_id: 'node-a', mode: 'OFF', revision: 'n-1' }],
      workspace: [
        { instance_id: 'i1', node_id: 'node-a', workspace_id: 'ws-a', mode: 'ON', revision: 'w-1' }
      ]
    });
    const run = await service.selectForExecution(scope);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({
      instanceId: 'i1',
      config: { modelId: 'gpt-image-1' },
      bindings: [{ name: 'auth', type: 'API_KEY' }]
    });
    expect(run[0]?.config).not.toHaveProperty('apiKey');
    expect(await service.selectForExecution({ ...scope, scene: 'HOSTED' })).toHaveLength(1);
    expect(
      await service.selectForExecution({ ...scope, workspaceId: 'other', scene: 'HOSTED' })
    ).toEqual([]);
  });

  it('resolves exactly one static binding only for an authorized, enabled, unchanged instance', async () => {
    const { service, access } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'key-sentinel'
        })
      ]
    });
    const resolved = await service.resolveCredentialBinding({
      ...scope,
      instanceId: 'i1',
      bindingRevision: 1,
      name: 'auth',
      type: 'API_KEY'
    });
    expect(resolved).toEqual({ type: 'API_KEY', value: 'key-sentinel' });
    expect(access.assertTargetAccess).toHaveBeenCalledOnce();
    await expect(
      service.resolveCredentialBinding({
        ...scope,
        instanceId: 'i1',
        bindingRevision: 2,
        name: 'auth',
        type: 'API_KEY'
      })
    ).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    await expect(
      service.resolveCredentialBinding({
        ...scope,
        name: 'auth',
        instanceId: 'i1',
        bindingRevision: 1,
        type: 'SOCKS5_URL'
      })
    ).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
  });

  it('stores connector proxy references, projects them safely, and resolves them only through the resolver', async () => {
    const networkProxies: Pick<
      NetworkProxyResolver,
      'resolveForOwner' | 'describe' | 'assertBinding'
    > = {
      assertBinding: vi.fn(async () => undefined),
      describe: vi.fn(async () => ({
        id: 'proxy-1',
        name: 'Team proxy',
        status: 'AVAILABLE' as const
      })),
      resolveForOwner: vi.fn(async () => 'socks5://proxy.example:1080')
    };
    const row = storedRow('i1', valid);
    const { service } = setup({ instances: [row], networkProxies });
    await expect(
      service.update(7, 'i1', {
        expectedRevision: 1,
        configVersion: 1,
        config: { socks5Url: 'socks5://inline.example:1080' },
        networkProxyIds: { socks5Url: 'proxy-1' }
      })
    ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
    const updated = await service.update(7, 'i1', {
      expectedRevision: 1,
      configVersion: 1,
      config: { socks5Url: null },
      networkProxyIds: { socks5Url: 'proxy-1' }
    });

    expect(networkProxies.assertBinding).toHaveBeenCalledWith(
      7,
      'proxy-1',
      { ownerType: 'PERSONAL', ownerUserId: 7 },
      expect.anything()
    );
    expect(JSON.parse(String(row['config']))).toMatchObject({
      provider: 'OPENAI',
      socks5Url: { networkProxyId: 'proxy-1' }
    });
    expect(updated).toMatchObject({ revision: 2, configured: { proxy: true } });
    expect(updated.config).not.toHaveProperty('socks5Url');

    await expect(service.connectionDetails(7, 'i1')).resolves.toEqual({
      revision: 2,
      proxies: {},
      networkProxies: {
        socks5Url: { id: 'proxy-1', name: 'Team proxy', status: 'AVAILABLE' }
      }
    });
    await expect(
      service.resolveCredentialBinding({
        ...scope,
        instanceId: 'i1',
        bindingRevision: 2,
        name: 'proxy',
        type: 'SOCKS5_URL'
      })
    ).resolves.toEqual({ type: 'SOCKS5_URL', value: 'socks5://proxy.example:1080' });
    expect(networkProxies.resolveForOwner).toHaveBeenCalledWith(
      { ownerType: 'PERSONAL', ownerUserId: 7 },
      'proxy-1'
    );

    const cleared = await service.update(7, 'i1', {
      expectedRevision: 2,
      configVersion: 1,
      networkProxyIds: { socks5Url: null }
    });
    expect(cleared.configured.proxy).toBe(false);
    expect(JSON.parse(String(row['config']))).not.toHaveProperty('socks5Url');

    await service.update(7, 'i1', {
      expectedRevision: 3,
      configVersion: 1,
      config: { socks5Url: 'socks5://inline.example:1080' }
    });
    const clearedInline = await service.update(7, 'i1', {
      expectedRevision: 4,
      configVersion: 1,
      networkProxyIds: { socks5Url: null }
    });
    expect(clearedInline.configured.proxy).toBe(false);
    expect(JSON.parse(String(row['config']))).not.toHaveProperty('socks5Url');
    await expect(
      service.update(7, 'i1', {
        expectedRevision: 5,
        configVersion: 1,
        networkProxyIds: { modelId: null }
      })
    ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
  });

  it('never falls back to a stored URL when a proxy reference has no resolver', async () => {
    const { service } = setup({
      instances: [storedRow('i1', { ...valid, socks5Url: { networkProxyId: 'proxy-1' } })]
    });
    expect(await service.selectForExecution(scope)).toMatchObject([
      {
        bindings: [
          { name: 'auth', type: 'API_KEY' },
          { name: 'proxy', type: 'SOCKS5_URL' }
        ],
        config: { modelId: 'image' }
      }
    ]);
    await expect(service.connectionDetails(7, 'i1')).rejects.toThrow('NETWORK_PROXY_INVALID');
    await expect(
      service.resolveCredentialBinding({
        ...scope,
        instanceId: 'i1',
        bindingRevision: 1,
        name: 'proxy',
        type: 'SOCKS5_URL'
      })
    ).rejects.toThrow('NETWORK_PROXY_INVALID');
  });

  it('resolves ZIP credentials across package updates but rejects stale binding revisions', async () => {
    const descriptor = {
      id: 'custom-demo',
      version: '1.1.0',
      runtimeApiVersion: 1,
      configVersion: 1
    };
    const upload = {
      ...descriptor,
      name: 'Demo',
      manifestVersion: 1,
      scenes: ['RUN'],
      scripts: [
        {
          name: 'demo',
          description: 'Legacy label',
          file: 'scripts/demo.sh',
          credentials: ['auth']
        }
      ],
      credentials: { auth: { type: 'API_KEY', field: 'key' } },
      configSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { key: { type: 'string', writeOnly: true, 'x-labelKey': 'key' } }
      }
    };
    const { service } = setup({
      instances: [
        storedRow(
          'demo',
          { key: 'fixture' },
          {
            package_id: descriptor.id,
            source_id: 'demo',
            trusted: 0,
            revision: 2,
            manifest: upload,
            descriptor: { ...descriptor, size: 5, contentHash: 'a'.repeat(64) }
          }
        )
      ]
    });
    const request = {
      ...scope,
      scene: 'HOSTED' as const,
      templateId: 'template',
      conversationId: 'chat',
      instanceId: 'demo',
      bindingRevision: 1,
      name: 'auth',
      type: 'API_KEY' as const
    };
    await expect(service.resolveCredentialBinding(request)).resolves.toEqual({
      type: 'API_KEY',
      value: 'fixture'
    });
    await expect(
      service.resolveCredentialBinding({ ...request, bindingRevision: 2 })
    ).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    // Previous Nodes reject these custom manifests even if the requested execution is RUN.
    for (const scenes of [
      ['RUN', 'HOSTED'],
      ['RUN', 'PLAN']
    ]) {
      upload.scenes = scenes;
      expect(await service.selectForExecution(scope)).toMatchObject([{ instanceId: 'demo' }]);
    }
  });

  it('does not use a Codex management scope check for runtime binding revalidation', async () => {
    const credentials = {
      assertConnectorCredentialScope: vi.fn(async () => undefined),
      type: vi.fn(async () => 'CODEX_OAUTH'),
      status: vi.fn(async () => 'ACTIVE' as const)
    };
    const { access } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          modelId: 'gpt-image-1',
          credentialId: 'cred-1'
        })
      ]
    });
    const serviceWithCredentials = new ConnectorConfigurationService(
      {
        raw: {
          execute: vi.fn(async (sql: string) => {
            if (sql.includes('FROM mar_agent_image_models'))
              return [
                [
                  storedRow('i1', {
                    provider: 'OPENAI',
                    authType: 'CODEX_OAUTH',
                    modelId: 'gpt-image-1',
                    credentialId: 'cred-1'
                  })
                ],
                []
              ];
            throw new Error(`Unexpected SQL: ${sql}`);
          })
        } as unknown as Pool
      },
      { catalog: [manifest], access, credentials }
    );
    await serviceWithCredentials.assertCredentialBindingCurrent({
      ...scope,
      instanceId: 'i1',
      bindingRevision: 1,
      name: 'codex',
      type: 'CODEX_OAUTH',
      credentialId: 'cred-1'
    });
    expect(credentials.assertConnectorCredentialScope).toHaveBeenCalledWith(7, 'cred-1', {
      ownerType: 'PERSONAL',
      ownerUserId: 7
    });
    expect(credentials.type).toHaveBeenCalledWith('cred-1');
  });

  it('filters a selected Codex connector whose credential is out of scope or requires reauthentication', async () => {
    const credentials = {
      assertConnectorCredentialScope: vi.fn(async () => undefined),
      type: vi.fn(async () => 'CODEX_OAUTH'),
      status: vi.fn(async () => 'ACTIVE' as 'ACTIVE' | 'REAUTH_REQUIRED')
    };
    const { access, execute } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          modelId: 'gpt-image-1',
          credentialId: 'cred-1'
        })
      ]
    });
    const service = new ConnectorConfigurationService(
      { raw: { execute } as unknown as Pool },
      { catalog: [manifest], access, credentials }
    );
    expect(await service.selectForExecution(scope)).toHaveLength(1);
    credentials.status.mockResolvedValue('REAUTH_REQUIRED');
    expect(await service.selectForExecution(scope)).toHaveLength(0);
  });

  it('selects each supported ImageGen branch and omits retired configurations', async () => {
    const api = setup({
      instances: [
        storedRow('api', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'key'
        })
      ]
    }).service;
    const codexCredentials = {
      type: vi.fn(async () => 'CODEX_OAUTH'),
      assertConnectorCredentialScope: vi.fn(async () => undefined),
      status: vi.fn(async () => 'ACTIVE' as const)
    };
    const codexSetup = setup({
      instances: [
        storedRow('codex', {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          modelId: 'gpt-image-1',
          credentialId: 'cred-1'
        })
      ]
    });
    const codex = new ConnectorConfigurationService(
      { raw: { execute: codexSetup.execute } as unknown as Pool },
      { catalog: [manifest], access: codexSetup.access, credentials: codexCredentials }
    );
    const arkSetup = setup({
      instances: [
        storedRow('ark', {
          provider: 'BYTED_ARK',
          modelId: 'seedream',
          url: 'https://ark.example/v1/images',
          apiKey: 'ark-key'
        })
      ]
    });
    const ark = new ConnectorConfigurationService(
      { raw: { execute: arkSetup.execute } as unknown as Pool },
      { catalog: [manifest], access: arkSetup.access }
    );
    expect(await api.selectForExecution(scope)).toHaveLength(1);
    expect((await codex.selectForExecution(scope))[0]?.bindings).toEqual([
      { name: 'codex', type: 'CODEX_OAUTH', credentialId: 'cred-1' }
    ]);
    expect(await ark.selectForExecution(scope)).toEqual([]);
  });

  it('identifies custom sources without catalog access and only reports sync for eligible targets', async () => {
    const instances = ['alpha', 'beta', 'gamma'].map((source, index) => {
      const id = `custom-${index}`;
      return storedRow(
        source,
        {},
        {
          package_id: id,
          default_enabled: 0,
          source_id: source,
          trusted: index !== 2,
          manifest: {
            id,
            name: `Package ${source}`,
            version: '1.0.0',
            manifestVersion: 1,
            configVersion: 1,
            runtimeApiVersion: 1,
            scenes: index === 1 ? ['RUN', 'HOSTED'] : ['RUN']
          },
          descriptor: {
            id,
            version: '1.0.0',
            size: 5,
            configVersion: 1,
            runtimeApiVersion: 1,
            contentHash: 'a'.repeat(64)
          }
        }
      );
    });
    const { raw, access } = setup({
      instances,
      node: ['beta', 'gamma'].map((instance_id) => ({
        instance_id,
        node_id: 'node-a',
        mode: 'ON',
        revision: '1'
      }))
    });
    const service = new ConnectorConfigurationService(
      { raw },
      {
        access,
        catalog: [],
        packageStatus: () => ({ syncStatus: 'PENDING', targetVersion: '1.0.0' })
      }
    );
    const rows = await service.getOverrides(7, { nodeId: 'node-a' });
    expect(rows).toMatchObject([
      { name: 'Package alpha', sourceId: 'alpha', syncStatus: 'NOT_DISTRIBUTED' },
      { name: 'Package beta', sourceId: 'beta', syncStatus: 'PENDING' },
      {
        name: 'Package gamma',
        sourceId: 'gamma',
        syncStatus: 'PENDING'
      }
    ]);
    expect(rows[2]).not.toHaveProperty('requiresTrust');
    expect(access.canManageInstance).not.toHaveBeenCalled();
    expect(await service.selectForExecution(scope)).toMatchObject([
      { instanceId: 'beta' },
      { instanceId: 'gamma' }
    ]);
    // An existing RUN-only upload with the old pending flag is eligible without a new write.
    for (const scene of ['RUN', 'PLAN', 'HOSTED'] as const) {
      expect(
        (await service.selectForExecution({ ...scope, scene })).map((c) => c.instanceId)
      ).toEqual(['beta', 'gamma']);
    }
    const setDefault = (expectedRevision: number, defaultEnabled: boolean) =>
      service.update(7, 'alpha', {
        expectedRevision,
        expectedVersion: '1.0.0',
        configVersion: 1,
        defaultEnabled
      });
    await expect(setDefault(1, true)).resolves.toMatchObject({ defaultEnabled: true });
    expect((await service.getOverrides(7, scope))[0]).toMatchObject({
      source: 'DEFAULT',
      effectiveEnabled: true,
      syncStatus: 'PENDING'
    });
    expect(await service.selectForExecution(scope)).toContainEqual(
      expect.objectContaining({ instanceId: 'alpha' })
    );
    access.isPersonalTarget.mockResolvedValue(false);
    expect(await service.selectForExecution(scope)).toEqual([]);
    access.isPersonalTarget.mockResolvedValue(true);
    await expect(setDefault(2, false)).resolves.toMatchObject({ defaultEnabled: false });
    // A second installation of the same source has its own runtime package ID.
    Object.assign(instances[2]!, {
      source_id: 'beta',
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 15
    });
    expect((await service.selectForExecution(scope)).map((item) => item.packageId)).toEqual([
      'custom-1'
    ]);
    expect((await service.getOverrides(7, scope))[2]?.shadowed).toBe(true);

    // Distinct runtime packages still compete by source ID in a workspace write receipt.
    Object.assign(instances[1]!, {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 20
    });
    const enable = (id: string) =>
      service.putOverride(7, id, scope, {
        mode: 'ON',
        expectedVersion: '1.0.0',
        expectedRevision: null
      });
    await enable('gamma');
    const receipt = await enable('beta');
    expect(receipt).toMatchObject({ source: 'WORKSPACE', sourceId: 'beta', shadowed: true });
    expect(await service.getOverrides(7, scope)).toContainEqual(receipt);
    expect(await service.selectForExecution(scope)).toMatchObject([
      { instanceId: 'gamma', packageId: 'custom-2' }
    ]);
  });

  it('projects requested override state independently from the hard enabled switch', async () => {
    const { service } = setup({
      instances: [
        storedRow(
          'i1',
          {
            provider: 'OPENAI',
            authType: 'API_KEY',
            modelId: 'gpt-image-1',
            apiKey: 'secret'
          },
          { enabled: 0, default_enabled: 1 }
        )
      ],
      node: [{ instance_id: 'i1', node_id: 'node-a', mode: 'ON', revision: 'revision-id-1' }]
    });
    const [item] = await service.getOverrides(7, { nodeId: 'node-a' });
    expect(item).toMatchObject({
      enabled: false,
      effectiveEnabled: true,
      source: 'NODE',
      revision: 'revision-id-1'
    });
  });

  it('returns the correct Node source and opaque revision after a Node override PUT', async () => {
    const { service } = setup({
      instances: [
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'secret'
        })
      ]
    });
    const override = await service.putOverride(
      7,
      'i1',
      { nodeId: 'node-a' },
      {
        mode: 'OFF',
        expectedRevision: null
      }
    );
    expect(override).toMatchObject({ mode: 'OFF', effectiveEnabled: false, source: 'NODE' });
    expect(override.name).toBe(manifest.name);
    expect(override.revision).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('returns the same competing source status on override writes and reads', async () => {
    const org = (id: number) =>
      storedRow(String(id), valid, {
        owner_type: 'ORGANIZATION',
        owner_user_id: null,
        owner_organization_id: id
      });
    const { service, access } = setup({ instances: [org(1), org(2)] });
    const target = { nodeId: 'node-a' };
    const enable = (id: string) =>
      service.putOverride(7, id, target, { mode: 'ON', expectedRevision: null });
    await enable('1');
    const sibling = await enable('2');
    expect(sibling).toMatchObject({ mode: 'ON', shadowed: true });
    expect(sibling).not.toHaveProperty('conflictCode');
    expect(access.canManageTarget).toHaveBeenCalledTimes(2);
    expect(access.canUseInstance).toHaveBeenCalledTimes(4);
    expect(await service.getOverrides(7, target)).toContainEqual(sibling);
    access.organizationAncestors.mockResolvedValue(new Map([[2, new Set([1])]]));
    const descendant = await service.putOverride(7, '2', target, {
      mode: 'ON',
      expectedRevision: sibling.revision
    });
    expect(descendant.shadowed).toBeUndefined();
    expect(await service.getOverrides(7, target)).toContainEqual(descendant);
  });

  it('resolves enabled sources by target, personal ownership, then actual ancestry in both views', async () => {
    const config = {
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-1',
      apiKey: 'fixture'
    };
    const org = (id: number) =>
      storedRow(String(id), config, {
        owner_type: 'ORGANIZATION',
        owner_user_id: null,
        owner_organization_id: id
      });
    const personal = storedRow('personal', config);
    const node: Array<Record<string, unknown>> = [];
    const child = org(3);
    const instances = [org(7), personal, org(9), child];
    const { service, access } = setup({ instances, node });
    access.organizationAncestors.mockResolvedValue(
      new Map([
        [3, new Set([7, 9])],
        [7, new Set([9])]
      ])
    );
    const check = async (winner: string) => {
      expect((await service.selectForExecution(scope)).map((item) => item.instanceId)).toEqual([
        winner
      ]);
      const rows = await service.getOverrides(7, scope);
      expect(rows.map((row) => row.instanceId).sort()).toEqual(
        instances.map((item) => item.id).sort()
      );
      expect(rows.find((row) => row.instanceId === winner)).toMatchObject({
        enabled: true,
        effectiveEnabled: true
      });
      for (const row of rows) {
        expect(row.shadowed).toBe(row.enabled && row.instanceId !== winner ? true : undefined);
        expect(row).not.toHaveProperty('conflictCode');
      }
    };
    await check('personal');
    expect(access.organizationAncestors).not.toHaveBeenCalled();
    personal.enabled = 0;
    await check('3');
    node.push({ instance_id: '9', node_id: 'node-a', mode: 'ON', revision: 'node-r' });
    await check('9');
    node.pop();
    access.organizationAncestors.mockResolvedValue(
      new Map([
        [3, new Set([9])],
        [7, new Set([9])]
      ])
    );
    await check('3');
    instances.reverse();
    await check('3');
    // An ancestor with a smaller ID must be eliminated before comparing unrelated branches.
    access.organizationAncestors.mockResolvedValue(new Map([[9, new Set([3])]]));
    await check('7');
    access.organizationAncestors.mockResolvedValue(new Map());
    child.config = '{}';
    expect(await service.selectForExecution(scope)).toEqual([]);
    access.organizationAncestors.mockResolvedValue(new Map([[3, new Set([7, 9])]]));
    expect(await service.selectForExecution(scope)).toEqual([]);
  });

  it('breaks same-owner ties by instance ID in both execution and override projections', async () => {
    const { service } = setup({
      instances: [
        storedRow('i2', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'a'
        }),
        storedRow('i1', {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'gpt-image-1',
          apiKey: 'b'
        })
      ],
      node: [
        { instance_id: 'i1', node_id: 'node-a', mode: 'ON', revision: 'rev-1' },
        { instance_id: 'i2', node_id: 'node-a', mode: 'ON', revision: 'rev-2' }
      ]
    });
    const rows = await service.getOverrides(7, { nodeId: 'node-a' });
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.shadowed).map((row) => row.instanceId)).toEqual(['i2']);
    expect(await service.selectForExecution(scope)).toMatchObject([{ instanceId: 'i1' }]);
  });

  it('clears an explicit null proxy and invalidates binding revisions for config changes', async () => {
    const initial = storedRow('i1', {
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-1',
      apiKey: 'key',
      socks5Url: 'socks5://proxy.example:1080'
    });
    const { service } = setup({ instances: [initial] });
    const updated = await service.update(7, 'i1', {
      expectedRevision: 1,
      configVersion: 1,
      config: { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-2', socks5Url: null }
    });
    expect(updated.config).toMatchObject({ modelId: 'gpt-image-2' });
    expect(updated.config).not.toHaveProperty('socks5Url');
    expect(updated.configured.proxy).toBe(false);
    expect((initial as Record<string, unknown>)['binding_revision']).toBe(2);
  });

  it('retains local Skills but never projects old settings after a built-in retires its form', async () => {
    const fixture = setup({
      instances: [storedRow('saved', { apiKey: 'obsolete', voice: 'old' }, { package_id: 'local' })]
    });
    const service = new ConnectorConfigurationService(
      { raw: fixture.raw },
      {
        catalog: [
          {
            id: 'local',
            name: 'Local',
            version: '2.0.0',
            configVersion: 1,
            manifestVersion: 1,
            runtimeApiVersion: 1,
            scenes: ['RUN'],
            skills: [{ name: 'edit', requiredTools: ['run_command'] }]
          }
        ],
        access: fixture.access
      }
    );
    expect(await service.getInstance(7, 'saved')).toMatchObject({ config: {}, configured: {} });
    const selected = await service.selectForExecution(scope);
    expect(
      selected.map(({ instanceId, config, bindings }) => ({ instanceId, config, bindings }))
    ).toEqual([{ instanceId: 'saved', config: {}, bindings: [] }]);
    await expect(
      service.update(7, 'saved', {
        configVersion: 1,
        expectedRevision: 1,
        config: { apiKey: 'new' }
      })
    ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
  });

  it('clears shared field names and applies new defaults on an uploaded discriminator change', async () => {
    const descriptor = {
      id: 'custom-test',
      version: '1.0.0',
      configVersion: 1,
      runtimeApiVersion: 1
    };
    const upload = {
      ...descriptor,
      name: 'Example',
      manifestVersion: 1,
      credentials: {
        auth: { type: 'API_KEY', field: 'key' },
        proxy: { type: 'SOCKS5_URL', field: 'route' }
      },
      configSchema: {
        type: 'object',
        additionalProperties: false,
        oneOf: ['a', 'b'].map((engine) => ({
          required: ['engine', 'mode'],
          properties: {
            engine: { type: 'string', const: engine, 'x-labelKey': 'Engine' },
            mode: { type: 'string', enum: [engine], default: engine, 'x-labelKey': 'Mode' },
            key: { type: 'string', writeOnly: true, 'x-labelKey': 'Key' },
            route: { type: 'string', writeOnly: true, format: 'socks5-url', 'x-labelKey': 'Proxy' }
          }
        }))
      }
    };
    const row = storedRow(
      'demo',
      { engine: 'a', mode: 'a', key: 'old', route: 'socks5://example.test:1080' },
      {
        package_id: descriptor.id,
        source_id: 'test',
        manifest: upload,
        revision: 2,
        descriptor: { ...descriptor, size: 5, contentHash: 'a'.repeat(64) }
      }
    );
    const { service } = setup({ instances: [row] });
    const patch = { expectedVersion: '1.0.0', configVersion: 1, expectedRevision: 2 };
    await expect(
      service.update(7, 'demo', { ...patch, config: { engine: 'b', mode: 'a' } })
    ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
    const changed = await service.update(7, 'demo', { ...patch, config: { engine: 'b' } });
    expect(changed.config).toEqual({ engine: 'b', mode: 'b' });
    expect(changed.configured).toMatchObject({ auth: false, proxy: false });
    expect(JSON.parse(String(row.config))).toEqual(changed.config);
  });

  it('does not carry API keys across a branch change', async () => {
    const initial = storedRow('i1', {
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-1',
      apiKey: 'old-key'
    });
    const fixture = setup({ instances: [initial] });
    const service = new ConnectorConfigurationService(
      { raw: fixture.raw },
      {
        catalog: [manifest],
        access: fixture.access,
        credentials: { type: vi.fn(async () => 'CODEX_OAUTH') }
      }
    );
    await expect(
      service.update(7, 'i1', {
        expectedRevision: 1,
        configVersion: 1,
        config: {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          modelId: 'gpt-image-1',
          credentialId: 'cred-1'
        }
      })
    ).resolves.toMatchObject({ configured: { auth: false, codex: true } });
    expect(JSON.parse(String((initial as Record<string, unknown>)['config']))).not.toHaveProperty(
      'apiKey'
    );
    const ark = storedRow('ark', {
      provider: 'BYTED_ARK',
      modelId: 'seedream',
      url: 'https://ark.example/v1/images',
      apiKey: 'ark-key'
    });
    const second = setup({ instances: [ark] }).service;
    await expect(
      second.update(7, 'ark', {
        expectedRevision: 1,
        configVersion: 1,
        config: { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-2' }
      })
    ).rejects.toThrow('CONNECTOR_CONFIG_INVALID');
  });
});
