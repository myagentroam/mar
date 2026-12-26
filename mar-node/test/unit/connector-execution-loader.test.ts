import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectorManifest, ConnectorPackage, PreparedConnector } from '@myagentroam/protocol';
import {
  acquireCredential,
  appendCredentialHeaders,
  requestHttp
} from '@myagentroam/agent/host/network';
import type { ConnectorVersionReference } from '../../src/connectors/sync.js';
import {
  ConnectorExecutionLoader,
  type ConnectorExecutionLoaderOptions
} from '../../src/connectors/execution-loader.js';

const baseManifest: ConnectorManifest = {
  id: 'test-connector',
  name: 'connectors.test.name',
  version: '1.0.0',
  configVersion: 1,
  manifestVersion: 1,
  runtimeApiVersion: 1,
  scenes: ['RUN']
};

const prepared: PreparedConnector = {
  packageId: baseManifest.id,
  version: baseManifest.version,
  configVersion: baseManifest.configVersion,
  instanceId: 'instance-1',
  bindingRevision: 1,
  config: {},
  scenes: ['RUN']
};

async function fixture(
  manifest: ConnectorManifest = baseManifest,
  files: Readonly<Record<string, string>> = {}
): Promise<{
  reference: ConnectorVersionReference;
  root: string;
  release: ReturnType<typeof vi.fn>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mar-connector-loader-test-'));
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents, 'utf8');
  }
  const package_: ConnectorPackage = {
    id: manifest.id,
    version: manifest.version,
    configVersion: manifest.configVersion,
    runtimeApiVersion: manifest.runtimeApiVersion,
    contentHash: 'a'.repeat(64),
    size: 1
  };
  const release = vi.fn(async () => undefined);
  return {
    root,
    release,
    reference: {
      package: package_,
      manifest,
      directory: root,
      installedAt: 1,
      release
    }
  };
}

function loader(
  options: {
    readonly start?: ReturnType<typeof vi.fn>;
    readonly register?: ReturnType<typeof vi.fn>;
    readonly createCodexProvider?: ConnectorExecutionLoaderOptions['createCodexProvider'];
  } = {}
) {
  return new ConnectorExecutionLoader({
    credentialIpc: {
      start: options.start ?? vi.fn(async () => 'http://127.0.0.1:12345'),
      register:
        options.register ??
        vi.fn(async () => ({
          endpoint: 'http://127.0.0.1:12345',
          handle: 'opaque-handle',
          release: vi.fn()
        }))
    } as never,
    resolveStaticCredential: vi.fn(async () => ({
      type: 'API_KEY' as const,
      value: 'test-secret'
    })),
    createCodexProvider:
      options.createCodexProvider ??
      (vi.fn(() => ({
        acquire: async () => ({
          revision: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
          bearer: { reveal: () => 'test-token' },
          headers: {}
        }),
        invalidate: () => undefined,
        close: async () => undefined
      })) as never)
  });
}

function context(reference: ConnectorVersionReference) {
  return {
    scene: 'RUN' as const,
    runtimeScopeId: 'scope-1',
    executionId: 'execution-1',
    references: [reference],
    signal: new AbortController().signal,
    sessionDirectory: '/tmp/session',
    readImage: vi.fn(async () => ({ mimeType: 'image/png', data: Buffer.from('image') }))
  };
}

describe('ConnectorExecutionLoader', () => {
  it('shows one hosted dependency notice even for third-party Skills without guides', async () => {
    const items = await Promise.all(
      ['alpha', 'beta'].map((name) =>
        fixture(
          {
            ...baseManifest,
            id: 'custom-' + name,
            sourceId: name,
            scenes: ['HOSTED'],
            skills: [{ name: 'read', requiredTools: [] }]
          },
          { 'skills/read/SKILL.md': 'Read', 'skills/read/scripts/read.mjs': '' }
        )
      )
    );
    try {
      const references = items.map((item) => item.reference);
      const loaded = await loader().load(
        references.map((ref) => ({
          ...prepared,
          sourceId: ref.package.id.slice(7),
          packageId: ref.package.id,
          scenes: ['HOSTED']
        })),
        { ...context(references[0]!), references, scene: 'HOSTED' }
      );
      try {
        const catalog = loaded.extensions
          .skillCatalogs!.map((item) => item.describe({ skills: new Map(), tools: new Map() }))
          .join('\n');
        expect(catalog).toContain('- alpha:');
        expect(catalog).toContain('- beta:');
        expect(catalog).not.toMatch(/read-alpha|read-beta|read\.mjs/u);
        expect(catalog.match(/Node administrator/gu)).toHaveLength(1);
        expect(catalog).toContain('Do not install dependencies or give installation instructions');
        expect(catalog).not.toContain('only if the user explicitly requests');
        expect(catalog).toContain('tell the user');
        expect(catalog).not.toContain('[details]');
      } finally {
        await loaded.dispose();
      }
    } finally {
      await Promise.all(items.map(({ root }) => rm(root, { recursive: true, force: true })));
    }
  });
  it('projects hosted resources as logical sandbox paths without Host commands or IPC', async () => {
    const { root, reference } = await fixture(
      {
        ...baseManifest,
        id: 'custom-office',
        setup: true,
        sourceId: 'office',
        scenes: ['RUN', 'HOSTED'],
        skills: [{ name: 'pdf', requiredTools: [] }],
        scripts: [
          { name: 'office-check', file: 'scripts/check-env.mjs', credentials: [] },
          { name: 'pdf-inspect', file: 'skills/pdf/scripts/inspect.py', credentials: [] }
        ]
      },
      {
        'scripts/check-env.mjs': '',
        'skills/pdf/SKILL.md': 'PDF',
        'skills/pdf/scripts/inspect.py': 'print(42)',
        'skills/pdf/scripts/helper.py': 'pass',
        'SKILL.md': 'Setup'
      }
    );
    try {
      const loaded = await loader().load(
        [{ ...prepared, sourceId: 'office', packageId: reference.package.id, scenes: ['HOSTED'] }],
        { ...context(reference), scene: 'HOSTED' }
      );
      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.environment).toEqual({});
      const office = loaded.extensions.skillCatalogs?.[0];
      expect(office?.files.find((f) => f.name === 'cr-office-pdf')?.displayPath).toBe(
        '/connectors/custom-office/skills/pdf/SKILL.md'
      );
      const skillRow = vi.fn();
      const summary = office?.describe({
        skillRow,
        skills: new Map([['cr-office-pdf', 'PDF']]),
        tools: new Map([['connector_load', 'Guide']])
      });
      expect(summary).toContain('office:');
      expect(summary).toContain('[details]');
      expect(summary).toContain('  - Skill cr-office-pdf: PDF');
      expect(skillRow).toHaveBeenCalledWith('cr-office-pdf', '  - Skill cr-office-pdf: PDF');
      office?.describe({
        skills: new Map([['cr-office-pdf', 'Read\n PDF']]),
        tools: new Map(),
        skillRow
      });
      expect(skillRow).toHaveBeenLastCalledWith(
        'cr-office-pdf',
        '  - Skill cr-office-pdf: Read PDF'
      );
      expect(summary).toContain('If something goes wrong');
      expect(summary).toContain('Node administrator');
      expect(summary).not.toMatch(/skill_load|connector_load|tool_search/u);
      expect(office?.files.find((f) => f.name === 'office')?.displayPath).toBe(
        '/connectors/custom-office/SKILL.md'
      );
      expect(summary).not.toMatch(/office-check|pdf-inspect|check-env\.mjs|inspect\.py/u);
      expect(summary).not.toContain('helper.py');
      expect(summary).not.toContain(root);
      expect(loaded.extensions.tools).toMatchObject([
        {
          name: 'connector_load',
          agentScope: 'ROOT_ONLY',
          eventInputFields: ['name'],
          eventObservation: 'success'
        }
      ]);
      const loadSkill = vi.fn(async () => ({ content: '{"success":true}' }));
      const invoke = (name: string) =>
        loaded.extensions.executeTool!(
          { name: 'connector_load', arguments: { name } },
          {
            mode: 'run',
            signal: new AbortController().signal,
            sessionId: 's',
            executionId: 'e',
            loadSkill
          }
        );
      await expect(invoke('cr-office-pdf')).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID'
      });
      await expect(invoke('office')).resolves.toEqual({ content: '{"success":true}' });
      expect(loadSkill).toHaveBeenCalledExactlyOnceWith('office');
      await loaded.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps identical skill names in separate packages and allows bindings named after system programs without changing PATH', async () => {
    const items = await Promise.all(
      ['alpha', 'beta', 'shadow'].map((id) =>
        fixture(
          {
            ...baseManifest,
            id: `custom-${id}`,
            description: 'Documents',
            skills: [{ name: 'pdf', requiredTools: [] }],
            ...(id === 'shadow'
              ? { scripts: [{ name: 'node', file: 'scripts/run.py', credentials: [] }] }
              : {})
          },
          { 'skills/pdf/SKILL.md': 'PDF', 'scripts/run.py': 'pass' }
        )
      )
    );
    try {
      const references = items.map((item) => item.reference);
      const loaded = await loader().load(
        references.map((ref) => ({
          ...prepared,
          packageId: ref.package.id,
          sourceId: ref.package.id.slice(7)
        })),
        {
          ...context(references[0]!),
          references
        }
      );
      expect(loaded.extensions.skillCatalogs?.map((c) => [c.source, c.files[0]?.name])).toEqual([
        ['Connector: alpha', 'cr-alpha-pdf'],
        ['Connector: beta', 'cr-beta-pdf'],
        ['Connector: shadow', 'cr-shadow-pdf']
      ]);
      const catalog = loaded.extensions
        .skillCatalogs!.map((item) => item.describe({ skills: new Map(), tools: new Map() }))
        .join('\n');
      expect(catalog.match(/A connector groups/gu)).toHaveLength(1);
      expect(catalog).toContain('Use these Skills directly');
      expect(
        catalog.match(/Install dependencies only if the user explicitly requests it/gu)
      ).toHaveLength(1);
      expect(catalog).not.toContain('details');
      expect(catalog).not.toContain('Node administrator');
      expect(loaded.extensions.tools?.some((t) => t.name === 'connector_load')).toBe(false);
      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.environment).toEqual({});
      await loaded.dispose();
    } finally {
      await Promise.all(items.map((item) => rm(item.root, { recursive: true, force: true })));
    }
  });
  it('lists only available deferred tools in the connector catalog', async () => {
    const fixtureResult = await fixture(
      {
        ...baseManifest,
        entry: 'entry.mjs',
        tools: ['probe_tool', { name: 'lookup_tool', exposure: 'deferred' }]
      },
      {
        'entry.mjs': `export default () => ({ tools: [{ name: 'probe_tool' }, { name: 'lookup_tool' }] });`
      }
    );
    try {
      const loaded = await loader().load([prepared], context(fixtureResult.reference));
      try {
        expect(loaded.extensions.tools?.map((tool) => tool.name)).toEqual([
          'probe_tool',
          'lookup_tool'
        ]);
        const catalog = loaded.extensions.skillCatalogs![0]!;
        const tools = new Map([
          ['probe_tool', 'Direct description'],
          ['lookup_tool', 'Find records\nAdditional instructions']
        ]);
        const summary = catalog.describe({ skills: new Map(), tools });
        expect(summary).toContain('Tool lookup_tool: [deferred] Find records');
        expect(summary).not.toMatch(/probe_tool|Direct description|Additional instructions/u);
        tools.delete('lookup_tool');
        expect(catalog.describe({ skills: new Map(), tools })).not.toContain('lookup_tool');
      } finally {
        await loaded.dispose();
      }
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it('activates only the exact pinned package and releases it with execution resources', async () => {
    const cleanup = `__connectorCleanup_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const manifest = { ...baseManifest, entry: 'entry.mjs', tools: ['probe_tool'] };
    const fixtureResult = await fixture(manifest, {
      'entry.mjs': `export default ({ onDispose }) => { onDispose(() => { globalThis[${JSON.stringify(cleanup)}] = true; }); return { tools: [{ name: 'probe_tool' }] }; };`
    });
    try {
      const loaded = await loader().load([prepared], context(fixtureResult.reference));
      expect(loaded.extensions.tools?.map((tool) => tool.name)).toEqual(['probe_tool']);
      expect(loaded.extensions.tools?.[0]?.agentScope).toBe('ROOT_ONLY');
      await loaded.dispose();
      expect((globalThis as Record<string, unknown>)[cleanup]).toBe(true);
      expect(fixtureResult.release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it('runs every registered cleanup and releases the pin after an isolated activation failure', async () => {
    const first = `__connectorCleanupFirst_${Date.now()}`;
    const second = `__connectorCleanupSecond_${Date.now()}`;
    const fixtureResult = await fixture(
      { ...baseManifest, entry: 'entry.mjs' },
      {
        'entry.mjs': `export default ({ onDispose }) => { onDispose(() => { globalThis[${JSON.stringify(first)}] = true; throw new Error('cleanup failure'); }); onDispose(() => { globalThis[${JSON.stringify(second)}] = true; }); throw new Error('activation failure'); };`
      }
    );
    try {
      const loaded = await loader().load([prepared], context(fixtureResult.reference));
      expect((globalThis as Record<string, unknown>)[first]).toBe(true);
      expect((globalThis as Record<string, unknown>)[second]).toBe(true);
      expect(loaded.diagnostics).toEqual([
        {
          packageId: prepared.packageId,
          version: prepared.version,
          code: 'CONNECTOR_ACTIVATION_FAILED'
        }
      ]);
      await loaded.dispose();
      expect(fixtureResult.release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it.each(['activate', 'import', 'exports'])(
    'isolates %s failure and reports only safe package diagnostics',
    async (failure) => {
      const firstCleanup = `__connectorIsolatedCleanup_${Date.now()}`;
      const first = await fixture(
        { ...baseManifest, id: 'failing-connector', entry: 'entry.mjs' },
        {
          'entry.mjs':
            failure === 'import'
              ? `throw new Error('secret-bearing import')`
              : failure === 'exports'
                ? 'export const nope = 1;'
                : `export default ({ onDispose }) => { onDispose(() => { globalThis[${JSON.stringify(firstCleanup)}] = true; }); throw new Error('secret-bearing package error'); };`
        }
      );
      const second = await fixture(
        { ...baseManifest, id: 'healthy-connector', entry: 'entry.mjs', tools: ['healthy_tool'] },
        { 'entry.mjs': `export default () => ({ tools: [{ name: 'healthy_tool' }] });` }
      );
      const selections = [
        { ...prepared, packageId: 'failing-connector' },
        { ...prepared, packageId: 'healthy-connector' }
      ];
      try {
        const loaded = await loader().load(selections, {
          ...context(first.reference),
          references: [first.reference, second.reference]
        });
        if (failure === 'activate')
          expect((globalThis as Record<string, unknown>)[firstCleanup]).toBe(true);
        expect(loaded.extensions.tools?.map((tool) => tool.name)).toEqual(['healthy_tool']);
        expect(loaded.diagnostics).toEqual([
          {
            packageId: 'failing-connector',
            version: '1.0.0',
            code: 'CONNECTOR_ACTIVATION_FAILED'
          }
        ]);
        expect(JSON.stringify(loaded.diagnostics)).not.toContain('secret-bearing');
        await loaded.dispose();
        expect(first.release).toHaveBeenCalledOnce();
        expect(second.release).toHaveBeenCalledOnce();
      } finally {
        await Promise.all([
          rm(first.root, { recursive: true, force: true }),
          rm(second.root, { recursive: true, force: true })
        ]);
      }
    }
  );

  it('rejects colliding handles and rolls back a failed binding without affecting a healthy script', async () => {
    const register = vi.fn(async () => ({
      endpoint: 'http://127.0.0.1',
      handle: 'fixture',
      release: vi.fn()
    }));
    const fixtures = await Promise.all(
      ['dup', 'dup', 'broken', 'ok'].map((name, index) =>
        fixture(
          {
            ...baseManifest,
            id: `custom-${index}`,
            scripts: [
              { name: `custom-${name}`, file: 'scripts/start', credentials: [] },
              ...(name === 'broken'
                ? [{ name: 'escape', file: '../outside', credentials: [] }]
                : [])
            ],
            configSchema: {
              type: 'object',
              additionalProperties: false,
              properties: { label: { type: 'string', 'x-labelKey': 'label' } }
            }
          },
          { 'scripts/start': 'echo ok' }
        )
      )
    );
    try {
      const loaded = await loader({ register }).load(
        fixtures.map(({ reference }) => ({
          ...prepared,
          packageId: reference.package.id,
          config: { label: 'fixture' }
        })),
        {
          ...context(fixtures[0]!.reference),
          references: fixtures.map((item) => item.reference)
        }
      );
      expect(loaded.diagnostics.map((d) => d.packageId)).toEqual([
        'custom-0',
        'custom-1',
        'custom-2'
      ]);
      expect(Object.keys(loaded.environment).sort()).toEqual([
        'NODE_CONNECTOR_CUSTOM_OK_HANDLE',
        'NODE_CONNECTOR_ENDPOINT'
      ]);
      expect(register).toHaveBeenCalledTimes(2);
      // A failed package must lose its handle while the healthy package is still active.
      const [failed, healthy] = await Promise.all(
        register.mock.results.map((result) => result.value)
      );
      expect(failed.release).toHaveBeenCalledOnce();
      expect(healthy.release).not.toHaveBeenCalled();
      await loaded.dispose();
      for (const { release } of fixtures) expect(release).toHaveBeenCalledOnce();
      for (const result of register.mock.results)
        expect((await result.value).release).toHaveBeenCalledOnce();
    } finally {
      await Promise.all(fixtures.map((item) => rm(item.root, { recursive: true, force: true })));
    }
  });

  it.each(['RUN', 'PLAN', 'HOSTED'] as const)(
    'binds script credentials and keeps public fields intact in %s even for older RUN manifests',
    async (scene) => {
      const item = await fixture(
        {
          ...baseManifest,
          id: 'custom-example',
          configSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hasSocks5Url: { type: 'string', 'x-labelKey': 'label' },
              relay: {
                type: 'string',
                format: 'socks5-url',
                writeOnly: true,
                'x-labelKey': 'relay'
              }
            }
          },
          credentials: { proxy: { type: 'SOCKS5_URL', field: 'relay' } },
          scripts: [{ name: 'custom-run', file: 'scripts/run.sh', credentials: ['proxy'] }]
        },
        { 'scripts/run.sh': 'exit 0' }
      );
      const register = vi.fn(async () => ({
        endpoint: 'http://127.0.0.1',
        handle: 'handle',
        release: vi.fn()
      }));
      try {
        const execution = await loader({ register }).load(
          [
            {
              ...prepared,
              packageId: item.reference.package.id,
              scenes: [scene],
              config: { hasSocks5Url: 'user setting' },
              credentialBindings: { proxy: { type: 'SOCKS5_URL', ticket: 'fixture' } }
            }
          ],
          { ...context(item.reference), scene }
        );
        expect(execution.environment).toMatchObject({
          NODE_CONNECTOR_CUSTOM_RUN_HANDLE: 'handle',
          NODE_CONNECTOR_ENDPOINT: 'http://127.0.0.1'
        });
        await execution.dispose();
        expect((await register.mock.results[0]!.value).release).toHaveBeenCalledOnce();
        expect(register).toHaveBeenCalledWith(
          expect.objectContaining({
            config: { hasSocks5Url: 'user setting' },
            allowedNames: ['proxy']
          })
        );
      } finally {
        await rm(item.root, { recursive: true, force: true });
      }
    }
  );

  it('needs no handle for a script whose only optional credential is unset', async () => {
    const item = await fixture(
      {
        ...baseManifest,
        configSchema: {
          type: 'object',
          additionalProperties: false,
          required: [],
          properties: {
            socks5Url: {
              type: 'string',
              format: 'socks5-url',
              writeOnly: true,
              'x-labelKey': 'proxy'
            }
          }
        },
        credentials: { proxy: { type: 'SOCKS5_URL', field: 'socks5Url' } },
        scripts: [{ name: 'plain', file: 'scripts/plain.sh', credentials: ['proxy'] }]
      },
      { 'scripts/plain.sh': 'exit 0' }
    );
    const register = vi.fn();
    try {
      const execution = await loader({ register }).load([prepared], context(item.reference));
      expect(register).not.toHaveBeenCalled();
      expect(execution.environment).toEqual({});
      await execution.dispose();
    } finally {
      await rm(item.root, { recursive: true, force: true });
    }
  });

  it('keeps optional unbound proxy credentials valid for the active configuration branch', async () => {
    const manifest: ConnectorManifest = {
      ...baseManifest,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        oneOf: [
          {
            required: ['provider', 'authType', 'modelId', 'credentialId'],
            properties: {
              provider: { type: 'string', const: 'OPENAI', 'x-labelKey': 'connectors.provider' },
              authType: {
                type: 'string',
                const: 'CODEX_OAUTH',
                'x-labelKey': 'connectors.authType'
              },
              modelId: { type: 'string', 'x-labelKey': 'connectors.model' },
              credentialId: {
                type: 'string',
                format: 'codex-credential',
                'x-labelKey': 'connectors.credential'
              }
            }
          }
        ]
      },
      credentials: {
        apiKey: { type: 'API_KEY', field: 'apiKey' },
        codex: { type: 'CODEX_OAUTH', field: 'credentialId' },
        proxy: { type: 'SOCKS5_URL', field: 'socks5Url' }
      }
    };
    const selection: PreparedConnector = {
      ...prepared,
      config: {
        provider: 'OPENAI',
        authType: 'CODEX_OAUTH',
        modelId: 'gpt-image-1',
        credentialId: 'credential-1'
      },
      credentialBindings: {
        codex: {
          type: 'CODEX_OAUTH',
          ticket: {
            credentialId: 'credential-1',
            userId: 1,
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            runtimeScopeId: 'scope-1',
            allowedModelIds: ['image-generation'],
            issuedAt: 1,
            expiresAt: 2,
            nonce: 'nonce',
            signature: 'signature',
            purpose: 'IMAGE_GENERATION',
            connector: { instanceId: 'instance-1', bindingRevision: 1, scene: 'RUN' }
          }
        }
      }
    };
    const fixtureResult = await fixture(manifest, {
      'entry.mjs': 'export default () => ({});'
    });
    try {
      const loaded = await loader().load([selection], context(fixtureResult.reference));
      expect(loaded.extensions.tools).toEqual([]);
      await loaded.dispose();
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it('allows Plan scripts without widening the prepared execution scope', async () => {
    const item = await fixture(
      { ...baseManifest, scripts: [{ name: 'demo', file: 'script.sh', credentials: [] }] },
      { 'script.sh': 'true\n' }
    );
    try {
      const selection = { ...prepared, scenes: ['RUN', 'PLAN'] as PreparedConnector['scenes'] };
      const plan = await loader().load([selection], { ...context(item.reference), scene: 'PLAN' });
      expect(plan.diagnostics).toEqual([]);
      await plan.dispose();
      await expect(
        loader().load([selection], { ...context(item.reference), scene: 'HOSTED' })
      ).rejects.toThrow('CONNECTOR_VERSION_UNAVAILABLE');
      expect(item.release).toHaveBeenCalledTimes(2);
    } finally {
      await rm(item.root, { recursive: true, force: true });
    }
  });

  it('does not classify cancellation as isolated failure', async () => {
    const controller = new AbortController();
    const cancelKey = `__connectorCancelled_${Date.now()}`;
    const cancelFixture = await fixture(
      { ...baseManifest, entry: 'entry.mjs' },
      {
        'entry.mjs': `export default () => { globalThis[${JSON.stringify(cancelKey)}](); throw new Error('activation stopped'); };`
      }
    );
    (globalThis as Record<string, unknown>)[cancelKey] = () => controller.abort();
    try {
      await expect(
        loader().load([prepared], {
          ...context(cancelFixture.reference),
          signal: controller.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(cancelFixture.release).toHaveBeenCalledOnce();
    } finally {
      delete (globalThis as Record<string, unknown>)[cancelKey];
      await rm(cancelFixture.root, { recursive: true, force: true });
    }
  });

  it('memoizes Codex providers and supplies SDK-owned network functions to package code', async () => {
    const networkKey = `__connectorNetwork_${Date.now()}`;
    const providerKey = `__connectorProviderReused_${Date.now()}`;
    const manifest: ConnectorManifest = {
      ...baseManifest,
      entry: 'entry.mjs',
      tools: ['probe_tool'],
      credentials: { codex: { type: 'CODEX_OAUTH', field: 'credentialId' } },
      configSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['credentialId'],
        properties: {
          credentialId: {
            type: 'string',
            format: 'codex-credential',
            'x-labelKey': 'connectors.test.credential'
          }
        }
      }
    };
    const ticket = {
      credentialId: 'credential-1',
      userId: 1,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['image-generation'],
      issuedAt: 1,
      expiresAt: 2,
      nonce: 'nonce',
      signature: 'signature',
      purpose: 'IMAGE_GENERATION' as const,
      connector: { instanceId: 'instance-1', bindingRevision: 1, scene: 'RUN' as const }
    };
    const selection: PreparedConnector = {
      ...prepared,
      config: { credentialId: 'credential-1' },
      credentialBindings: { codex: { type: 'CODEX_OAUTH', ticket } }
    };
    const fixtureResult = await fixture(manifest, {
      'entry.mjs': `export default (context) => { globalThis[${JSON.stringify(networkKey)}] = context.host.network; return { tools: [{ name: 'probe_tool' }], executeTool: async () => { const first = await context.credentials.get('codex'); const second = await context.credentials.get('codex'); globalThis[${JSON.stringify(providerKey)}] = first.value === second.value; return { content: [] }; } }; };`
    });
    const close = vi.fn(async () => undefined);
    const provider = { acquire: vi.fn(), invalidate: vi.fn(), close };
    const createCodexProvider = vi.fn(() => provider as never);
    try {
      const loaded = await loader({ createCodexProvider }).load(
        [selection],
        context(fixtureResult.reference)
      );
      expect((globalThis as Record<string, unknown>)[networkKey]).toEqual({
        requestHttp,
        acquireCredential,
        appendCredentialHeaders
      });
      await loaded.extensions.executeTool?.({ name: 'probe_tool', arguments: {} }, {} as never);
      expect((globalThis as Record<string, unknown>)[providerKey]).toBe(true);
      expect(createCodexProvider).toHaveBeenCalledTimes(1);
      await loaded.dispose();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it('runs a non-executable script relative to its Skill on paths with spaces, preserving cwd and arguments', async () => {
    const item = await fixture(
      { ...baseManifest, skills: [{ name: 'demo', requiredTools: ['run_command'] }] },
      {
        'skills/demo/SKILL.md': 'Demo',
        'skills/demo/scripts/print value.mjs':
          'console.log(JSON.stringify([process.cwd(),process.argv[2]]))'
      }
    );
    try {
      const loaded = await loader().load([prepared], context(item.reference));
      try {
        expect(loaded.diagnostics).toEqual([]);
        expect(loaded.environment).toEqual({});
        const base = path.dirname(loaded.extensions.skillCatalogs![0]!.files[0]!.path);
        const result = spawnSync(
          process.execPath,
          [path.join(base, 'scripts/print value.mjs'), 'two words'],
          { encoding: 'utf8', timeout: 5000 }
        );
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([process.cwd(), 'two words']);
      } finally {
        await loaded.dispose();
      }
    } finally {
      await rm(item.root, { recursive: true, force: true });
    }
  });

  it('does not publish script bindings in the catalog or start IPC for unconfigured scripts', async () => {
    const start = vi.fn(async () => 'http://127.0.0.1:12345');
    const register = vi.fn(async () => ({
      endpoint: 'http://127.0.0.1:12345',
      handle: 'opaque-handle',
      release: vi.fn()
    }));
    const fixtureResult = await fixture(
      {
        ...baseManifest,
        skills: [{ name: 'demo', requiredTools: [] }],
        scripts: [
          { name: 'test-bash', file: 'scripts/test-bash.sh', credentials: [] },
          {
            name: 'test-python',
            file: 'skills/demo/scripts/test-python.py',
            credentials: []
          }
        ]
      },
      {
        'scripts/test-bash.sh': '#!/usr/bin/env bash\nprintf "shell-ok\\n"\n',
        'skills/demo/SKILL.md': 'Demo',
        'skills/demo/scripts/test-python.py': 'print("python-ok")\n'
      }
    );
    try {
      const loaded = await loader({ start, register }).load(
        [prepared],
        context(fixtureResult.reference)
      );
      expect(start).not.toHaveBeenCalled();
      expect(register).not.toHaveBeenCalled();
      const catalog = loaded.extensions.skillCatalogs![0]!.describe({
        skills: new Map([['cr-test-connector-demo', 'Demo']]),
        tools: new Map()
      });
      expect(catalog).toContain('Skill cr-test-connector-demo: Demo');
      expect(catalog).not.toMatch(/test-bash|test-python|scripts/u);
      expect(loaded.environment).toEqual({});
      await loaded.dispose();
      expect(fixtureResult.release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });

  it('loads a pin with a new distribution label without rewriting the manifest', async () => {
    const { root, reference, release } = await fixture();
    const version = '2.0.0';
    try {
      const loaded = await loader().load(
        [{ ...prepared, version }],
        context({
          ...reference,
          package: { ...reference.package, version }
        })
      );
      await loaded.dispose();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a missing exact-version pin and releases all supplied references', async () => {
    const fixtureResult = await fixture();
    try {
      await expect(
        loader().load([{ ...prepared, version: '2.0.0' }], context(fixtureResult.reference))
      ).rejects.toThrow();
      expect(fixtureResult.release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(fixtureResult.root, { recursive: true, force: true });
    }
  });
});
