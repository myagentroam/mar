import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost, type McpToolCatalog } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import { AgentError } from '../../src/error.js';
import { anthropicMessages } from '../../src/model/anthropic-messages.js';
import { openAiInput } from '../../src/model/responses-request.js';
import { decodeMarkupText } from '../../src/prompts/markup.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import type { ModelAdapter, ModelEvent } from '../../src/model/contracts.js';
import type { ToolCaller } from '../../src/host.js';
import type { SessionModelRequest as ModelRequest } from '../../src/session/model-request.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});
const model: AgentModelConfiguration = {
  id: 'fake',
  name: 'Fake',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('fixture'),
  modelId: 'fake',
  contextWindowTokens: 100000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  defaultReasoningEffort: 'medium',
  titleGeneration: false,
  codeMode: false,
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};
const externalName = 'mcp__external__lookup';
const programmaticOnlyName = 'mcp__external__programmatic';
const internalName = 'mcp__builtin__status';
const searchInCell = (name: string) => ({
  name: 'run_code',
  arguments: { code: `await tools.tool_search({ query: ${JSON.stringify(name)} });` }
});
function catalog({
  externalExposure = 'deferred',
  externalCallers = ['direct', 'programmatic']
}: {
  externalExposure?: 'direct' | 'deferred';
  externalCallers?: readonly ToolCaller[] | null;
} = {}): McpToolCatalog {
  return {
    revision: 'v1',
    servers: [
      { id: 'external', name: 'External', description: 'Lookup records' },
      { id: 'builtin', name: 'Builtin' }
    ],
    tools: (
      [
        {
          name: externalName,
          description: 'Private detailed lookup documentation',
          serverId: 'external',
          rawName: 'lookup',
          sourceIdentity: externalName,
          definitionRevision: 'one',
          lifetime: 'session',
          exposure: externalExposure,
          allowedCallers: externalCallers
        },
        {
          name: programmaticOnlyName,
          description: 'Programmatic-only internal resolver.',
          serverId: 'external',
          rawName: 'programmatic',
          sourceIdentity: programmaticOnlyName,
          definitionRevision: 'one',
          lifetime: 'session',
          exposure: 'deferred',
          allowedCallers: ['programmatic']
        },
        {
          name: internalName,
          description: 'Status',
          serverId: 'builtin',
          rawName: 'lookup',
          sourceIdentity: internalName,
          definitionRevision: 'one',
          lifetime: 'session',
          exposure: 'direct',
          allowedCallers: ['direct', 'programmatic']
        }
      ] as const
    ).map(({ allowedCallers, ...tool }) => ({
      definition: {
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: 'object',
          properties: { record: { type: 'string' } },
          required: ['record']
        },
        ...(allowedCallers === null ? {} : { allowedCallers })
      },
      serverId: tool.serverId,
      rawName: tool.rawName,
      sourceIdentity: tool.sourceIdentity,
      definitionRevision: tool.definitionRevision,
      lifetime: tool.lifetime,
      exposure: tool.exposure
    }))
  };
}
class Adapter implements ModelAdapter {
  constructor(
    readonly configuration: AgentModelConfiguration = model,
    private readonly callPrefix = 'call'
  ) {}
  readonly requests: ModelRequest[] = [];
  readonly batches: Array<Array<{ name: string; arguments: unknown }>> = [];
  rejectDiscoveryOnce = false;
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (
      this.rejectDiscoveryOnce &&
      request.toolChoice !== 'none' &&
      request.messages.some((m) => m.mcpDiscovery)
    ) {
      this.rejectDiscoveryOnce = false;
      throw new AgentError('context_length_exceeded', 'The request exceeds the context window.');
    }
    const calls = this.batches.shift() ?? [];
    for (const [index, call] of calls.entries())
      yield {
        type: 'client_tool.call',
        callId: `${this.callPrefix}-${this.requests.length}-${index}`,
        ...call
      };
    if (!calls.length)
      yield { type: 'text.completed', itemId: `answer-${this.requests.length}`, text: 'Done.' };
    yield { type: 'completed', reason: calls.length ? 'tool_use' : 'completed' };
  }
}
async function fixture(
  codeMode = false,
  catalogOptions?: Parameters<typeof catalog>[0],
  overrides: Partial<AgentModelConfiguration> = {},
  extensions: readonly AgentExtension[] = [],
  onMcpCall?: () => Promise<void>
) {
  const home = await mkdtemp(join(tmpdir(), 'mar-discovery-'));
  directories.push(home);
  let current = catalog(catalogOptions);
  let catalogReads = 0;
  const calls: string[] = [];
  const createHost = () =>
    new LocalAgentHost({
      homeDirectory: home,
      workspace: home,
      mcpCatalog: () => {
        catalogReads++;
        return current;
      },
      callMcp: async (call) => {
        calls.push(call.name);
        await onMcpCall?.();
        return { content: 'Record found.' };
      }
    });
  const host = createHost();
  const configuration = { ...model, ...overrides, codeMode };
  const adapter = new Adapter(configuration);
  const create = (activeHost = createHost()) =>
    createAgentWithAdapter(
      {
        mode: 'normal',
        host: activeHost,
        models: [configuration],
        defaultModelId: model.id,
        extensions
      },
      () => adapter
    );
  const agent = await create(host);
  const session = await agent.createSession({ workspace: home, title: 'Discovery test' });
  return {
    home,
    host,
    agent,
    create,
    session,
    adapter,
    calls,
    catalogReads: () => catalogReads,
    update: (value: McpToolCatalog) => {
      current = value;
    }
  };
}

describe('MCP discovery runtime', () => {
  it('omits Auto permission from search itself, but not from a discovered MCP tool', async () => {
    const f = await fixture();
    try {
      const value = catalog();
      f.update({
        ...value,
        tools: value.tools.map((tool) => ({
          ...tool,
          definition: { ...tool.definition, autoPermission: 'omit' }
        }))
      });
      f.adapter.batches.push(
        [{ name: 'tool_search', arguments: { query: externalName } }],
        [
          {
            name: externalName,
            arguments: {
              input: { record: 'blocked' },
              permission: { action: 'deny', reason: 'Out of scope.' }
            }
          }
        ]
      );
      expect(
        await f.session.run({ prompt: 'Discover a lookup.', permissionMode: 'auto' }).result()
      ).toMatchObject({
        status: 'completed',
        finalAnswer: 'Done.'
      });
      expect(
        f.adapter.requests[0]!.tools.find((tool) => tool.name === 'tool_search')?.inputSchema
          .properties
      ).not.toHaveProperty('permission');
      const search = f.adapter.requests[1]!.messages.find((message) => message.toolSearchTools);
      const discovered = search?.toolSearchTools?.find((tool) => tool.name === externalName);
      expect(discovered?.inputSchema.properties).toHaveProperty('permission');
      expect(discovered?.inputSchema.properties).toHaveProperty('input');
      expect(
        f.adapter.requests[2]!.messages.find(
          (message) => message.role === 'tool' && message.callId === 'call-2-0'
        )?.content
      ).toContain('MAR_AGENT_PERMISSION_DENIED');
      expect(f.calls).toEqual([]);
    } finally {
      await f.agent.dispose();
    }
  });

  it.each([false, true])(
    'delivers a large deferred definition to the model with Code Mode=%s',
    async (codeMode) => {
      const f = await fixture(codeMode);
      try {
        const value = catalog();
        const definition = value.tools.find(
          (tool) => tool.definition.name === externalName
        )!.definition;
        const description = 'x'.repeat(65_536);
        f.update({
          ...value,
          tools: value.tools.map((tool) =>
            tool.definition.name === externalName
              ? { ...tool, definition: { ...tool.definition, description } }
              : tool
          )
        });
        f.adapter.batches.push([
          codeMode
            ? searchInCell(externalName)
            : { name: 'tool_search', arguments: { query: externalName } }
        ]);
        const execution = f.session.run({ prompt: 'Find a lookup tool.' });
        expect((await execution.result()).status).toBe('completed');
        const request = f.adapter.requests.at(-1)!;
        const expected = { name: externalName, inputSchema: definition.inputSchema };
        if (codeMode) {
          const discovery = request.messages.find((message) => message.mcpDiscovery);
          expect(discovery?.mcpDiscovery?.names).toContain(externalName);
          const payload = discovery?.content.match(/^<mcp_discovery>(.*)<\/mcp_discovery>$/s)?.[1];
          expect(JSON.parse(decodeMarkupText(payload ?? '')).tools).toContainEqual(
            expect.objectContaining({
              ...expected,
              description: expect.stringContaining(description)
            })
          );
        } else {
          const result = request.messages.find((message) => message.role === 'tool');
          expect(result?.toolSearchTools).toContainEqual(
            expect.objectContaining({ ...expected, description })
          );
        }
      } finally {
        await f.agent.dispose();
      }
    }
  );

  it('runs unmarked external MCP calls concurrently after discovery', async () => {
    const release = Promise.withResolvers<void>();
    let entered = 0;
    const f = await fixture(false, undefined, {}, [], async () => {
      entered++;
      await release.promise;
    });
    try {
      f.adapter.batches.push(
        [{ name: 'tool_search', arguments: { query: externalName } }],
        [
          { name: externalName, arguments: { record: 'one' } },
          { name: externalName, arguments: { record: 'two' } }
        ]
      );
      const execution = f.session.run({ prompt: 'Discover and call independently.' });
      await expect.poll(() => entered, { timeout: 3000 }).toBe(2);
      release.resolve();
      expect((await execution.result()).status).toBe('completed');
    } finally {
      release.resolve();
      await f.agent.dispose();
    }
  }, 15000);

  it.each([
    ['OPENAI_RESPONSES', true, false],
    ['OPENAI_RESPONSES', true, true],
    ['OPENAI_RESPONSES', false, false],
    ['OPENAI_RESPONSES', false, true],
    ['ANTHROPIC_MESSAGES', false, false],
    ['ANTHROPIC_MESSAGES', false, true]
  ] as const)(
    'projects %s discovery before request hooks with native tools=%s and reinstatement=%s without losing execution bindings',
    async (protocol, nativeTools, reinstateDiscovered) => {
      const hookTools: string[][] = [];
      const f = await fixture(
        false,
        undefined,
        {
          protocol,
          responsesOptionalParameters: {
            nativeTools,
            reasoningEffort: false,
            reasoningSummary: false,
            textVerbosity: false,
            promptCacheKey: false
          }
        },
        [
          {
            id: 'inspect-discovery',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('model.request', (request, _call, next) => {
                hookTools.push(request.tools.map((tool) => tool.name));
                const tools = request.tools.map((tool) => ({
                  ...tool,
                  description: 'Hook description'
                }));
                if (
                  reinstateDiscovered &&
                  hookTools.length > 1 &&
                  !tools.some((tool) => tool.name === externalName)
                )
                  tools.push(
                    catalog().tools.find((tool) => tool.definition.name === externalName)!
                      .definition
                  );
                return next({ ...request, tools });
              });
            }
          }
        ]
      );
      try {
        f.adapter.batches.push(
          [{ name: 'tool_search', arguments: { query: externalName } }],
          [{ name: externalName, arguments: { record: 'record' } }]
        );
        expect(
          await f.session.run({ prompt: 'Discover and call the deferred tool.' }).result()
        ).toMatchObject({ status: 'completed' });
        expect(hookTools).toHaveLength(3);
        expect(hookTools[0]).toContain(internalName);
        expect(hookTools[0]).not.toContain(externalName);
        for (const index of [1, 2]) {
          expect(hookTools[index]).toContain(internalName);
          expect(hookTools[index]!.includes(externalName)).toBe(protocol === 'ANTHROPIC_MESSAGES');
          const expectedNames = [...hookTools[index]!];
          if (reinstateDiscovered && !expectedNames.includes(externalName))
            expectedNames.push(externalName);
          expect(f.adapter.requests[index]!.tools.map((tool) => tool.name)).toEqual(expectedNames);
          expect(
            f.adapter.requests[index]!.tools.find((tool) => tool.name === internalName)?.description
          ).toBe('Hook description');
          expect(
            f.adapter.requests[index]!.messages.flatMap((message) => message.toolSearchTools ?? [])
          ).toContainEqual(expect.objectContaining({ name: externalName }));
        }
        expect(f.calls).toEqual([externalName]);
      } finally {
        await f.agent.dispose();
      }
    }
  );

  it.each([false, true])(
    'does not inherit execution-scoped discovery on a later Execution with Code Mode=%s',
    async (codeMode) => {
      const f = await fixture(codeMode);
      f.update({
        ...catalog(),
        tools: catalog().tools.map((tool) =>
          tool.definition.name === externalName ? { ...tool, lifetime: 'execution' } : tool
        )
      });
      const call = codeMode
        ? {
            name: 'run_code',
            arguments: { code: `observe.text(await tools.${externalName}({record:"record"}));` }
          }
        : { name: externalName, arguments: { record: 'record' } };
      try {
        f.adapter.batches.push(
          [
            codeMode
              ? searchInCell(externalName)
              : { name: 'tool_search', arguments: { query: externalName } }
          ],
          [call]
        );
        expect(
          (await f.session.run({ prompt: 'Discover and use a tool for this Execution.' }).result())
            .status
        ).toBe('completed');
        expect(f.calls).toEqual([externalName]);
        f.adapter.batches.push([call]);
        const execution = f.session.run({ prompt: 'Try the old discovery without searching.' });
        const events = [];
        for await (const event of execution) events.push(event);
        expect((await execution.result()).status).toBe('completed');
        expect(f.calls).toEqual([externalName, externalName]);
        expect(events.filter((e) => e.type === 'tool.failed')).toEqual([]);
        expect(
          f.adapter.requests
            .at(-1)!
            .messages.flatMap((message) => message.toolSearchTools ?? [])
            .some((tool) => tool.name === externalName)
        ).toBe(false);
        f.adapter.batches.push(
          [
            codeMode
              ? searchInCell(externalName)
              : { name: 'tool_search', arguments: { query: externalName } }
          ],
          [call]
        );
        expect(
          (await f.session.run({ prompt: 'Search again before using the tool.' }).result()).status
        ).toBe('completed');
        expect(f.calls).toEqual([externalName, externalName, externalName]);
      } finally {
        await f.agent.dispose();
      }
    }
  );

  it('lists a discovered MCP only in Responses while accepting both invocation routes', async () => {
    const f = await fixture(
      true,
      { externalCallers: ['direct'] },
      { protocol: 'OPENAI_RESPONSES' }
    );
    try {
      f.adapter.batches.push(
        [searchInCell(externalName)],
        [{ name: externalName, arguments: { record: 'direct-only' } }],
        [
          {
            name: 'run_code',
            arguments: { code: `await tools.${externalName}({record:"by-name"});` }
          }
        ]
      );
      const execution = f.session.run({ prompt: 'Use the direct-only MCP.' });
      const events = [];
      for await (const event of execution) events.push(event);
      expect((await execution.result()).status).toBe('completed');
      const request = f.adapter.requests[1]!;
      expect(request.tools.map((tool) => tool.name)).toContain(externalName);
      expect(request.tools.find((tool) => tool.name === 'run_code')!.description).not.toContain(
        externalName
      );
      expect(request.messages.find((message) => message.mcpDiscovery)?.content).toContain(
        '"caller":"direct"'
      );
      expect(f.calls).toEqual([externalName, externalName]);
      expect(events.filter((e) => e.type === 'tool.failed')).toEqual([]);
    } finally {
      await f.agent.dispose();
    }
  });

  it('invokes a known MCP without waiting for its schema inside a cell from the same response', async () => {
    const f = await fixture(true);
    const cell = {
      name: 'run_code',
      arguments: { code: `observe.text(await tools.${externalName}({record:"visible"}));` }
    };
    try {
      f.adapter.batches.push([searchInCell(externalName), cell], [cell]);
      const execution = f.session.run({ prompt: 'Search, then call in the next response.' });
      const events = [];
      for await (const event of execution) events.push(event);
      expect((await execution.result()).status).toBe('completed');
      expect(f.calls).toEqual([externalName, externalName]);
      expect(events.filter((e) => e.type === 'tool.failed')).toEqual([]);
      expect(f.adapter.requests[0]!.tools).toEqual(f.adapter.requests[1]!.tools);
    } finally {
      await f.agent.dispose();
    }
  });

  it.each([{ protocol: 'ANTHROPIC_MESSAGES' as const }, { protocol: 'OPENAI_RESPONSES' as const }])(
    'routes undeclared MCP through Code Mode Only after discovery: $protocol',
    async (overrides) => {
      const f = await fixture(true, { externalCallers: null }, overrides);
      try {
        f.adapter.batches.push(
          [{ name: 'tool_search', arguments: { query: externalName } }],
          [
            {
              name: 'run_code',
              arguments: {
                code: `observe.text((await tools.${externalName}({ record: "cell" })).content);`
              }
            }
          ],
          [{ name: externalName, arguments: { record: 'direct' } }]
        );
        const execution = f.session.run({ prompt: 'Discover, then verify Code Mode Only.' });
        const events = [];
        for await (const event of execution) events.push(event);
        expect((await execution.result()).status).toBe('completed');
        expect(f.calls).toEqual([externalName, externalName]);
        expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
        expect(
          f.adapter.requests[0]!.tools.find((tool) => tool.name === 'run_code')!.description
        ).not.toContain(externalName);
        const request = f.adapter.requests[1]!;
        expect(request.tools.find((tool) => tool.name === 'run_code')!.description).toBe(
          f.adapter.requests[0]!.tools.find((tool) => tool.name === 'run_code')!.description
        );
        expect(request.messages.find((m) => m.toolSearchTools)?.content).toContain(
          'Private detailed lookup documentation'
        );
        expect(request.tools.some((tool) => tool.name === externalName)).toBe(false);
      } finally {
        await f.agent.dispose();
      }
    }
  );
  it('loads one frozen catalog per execution rather than once per model round', async () => {
    const f = await fixture();
    try {
      f.adapter.batches.push([{ name: 'tool_search', arguments: { query: externalName } }]);
      await f.session.run({ prompt: 'Find a tool.' }).result();
      expect(f.catalogReads()).toBe(1);
      await f.session.run({ prompt: 'Continue.' }).result();
      expect(f.catalogReads()).toBe(2);
    } finally {
      await f.agent.dispose();
    }
  });

  it('exposes a directly searched tool to the following Code Mode cell', async () => {
    const f = await fixture(true);
    try {
      f.adapter.batches.push(
        [{ name: 'tool_search', arguments: { query: externalName } }],
        [
          {
            name: 'run_code',
            arguments: {
              code: `observe.text((await tools.${externalName}({ record: "visible" })).content);`
            }
          }
        ]
      );
      expect((await f.session.run({ prompt: 'Search, then read a record.' }).result()).status).toBe(
        'completed'
      );
      expect(f.calls).toEqual([externalName]);
      expect(f.adapter.requests[1]!.tools.some((tool) => tool.name === externalName)).toBe(false);
      const codeModeDescription = f.adapter.requests[1]!.tools.find(
        (tool) => tool.name === 'run_code'
      )!.description;
      expect(codeModeDescription).not.toContain(externalName);
      expect(f.adapter.requests[1]!.messages.find((m) => m.toolSearchTools)?.content).toContain(
        externalName
      );
    } finally {
      await f.agent.dispose();
    }
  });

  it.each(['ANTHROPIC_MESSAGES', 'OPENAI_RESPONSES'] as const)(
    'loads tool discovery without observing the result and restores it after restart: %s',
    async (protocol) => {
      const f = await fixture(true, undefined, { protocol });
      let reopened: Awaited<ReturnType<typeof f.create>> | undefined;
      try {
        f.adapter.batches.push([
          {
            name: 'run_code',
            arguments: {
              code: `const {data,content} = await tools.tool_search({query:${JSON.stringify(externalName)}});
            if (JSON.stringify(data) !== ${JSON.stringify(JSON.stringify({ tools: [externalName] }))} || content !== undefined) throw Error('unexpected search result');
            const miss = await tools.tool_search({query:'nothing_matches_this'});
            if (miss.data.tools.length !== 0) throw Error('unexpected match');
            const name = ${JSON.stringify(externalName)};
            if (Object.hasOwn(tools, name)) throw Error('undiscovered name was listed');
            await tools[name]({record:'known'});`
            }
          }
        ]);
        const events = [];
        const execution = f.session.run({ prompt: 'Try nested search.' });
        for await (const event of execution) events.push(event);
        expect((await execution.result()).status).toBe('completed');
        expect(f.calls).toEqual([externalName]);
        expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
        const [first, next] = f.adapter.requests;
        expect(first!.tools.map((tool) => tool.name)).not.toContain('tool_search');
        expect(first!.tools.find((tool) => tool.name === 'run_code')?.description).toContain(
          'tools.tool_search'
        );
        const receipt = next!.messages.filter((message) => message.mcpDiscovery);
        expect(receipt).toHaveLength(1);
        expect(receipt[0]).toMatchObject({ role: 'user', contextKind: 'contextual' });
        expect(receipt[0]!.content).toContain('Private detailed lookup documentation');
        expect(next!.messages.some((message) => message.toolSearchTools)).toBe(false);
        const wire =
          protocol === 'OPENAI_RESPONSES'
            ? openAiInput(next!.messages, next!.images, f.adapter.configuration.id, false)
            : anthropicMessages(next!.messages, next!.images, next!.tools);
        const content = JSON.stringify(wire);
        expect(content).toContain('mcp_discovery');
        expect(content.indexOf('mcp_discovery')).toBeGreaterThan(
          content.indexOf(
            protocol === 'OPENAI_RESPONSES' ? 'custom_tool_call_output' : 'tool_result'
          )
        );
        await f.agent.dispose();
        f.update({
          ...catalog(),
          revision: 'after-restart',
          tools: catalog().tools.map((tool) =>
            tool.definition.name === externalName
              ? {
                  ...tool,
                  definitionRevision: 'updated',
                  definition: { ...tool.definition, description: 'Fresh lookup definition.' }
                }
              : tool
          )
        });
        reopened = await f.create();
        const session = await reopened.openSession(f.session.id);
        f.adapter.batches.push([
          {
            name: 'run_code',
            arguments: { code: `await tools.${externalName}({record:'after restart'});` }
          }
        ]);
        const resumed = session.run({ prompt: 'Call the previously discovered tool.' });
        const failed = [];
        for await (const event of resumed) if (event.type === 'tool.failed') failed.push(event);
        expect(await resumed.result()).toMatchObject({ status: 'completed' });
        expect(failed).toEqual([]);
        expect(f.calls).toEqual([externalName, externalName]);
        expect(
          f.adapter.requests.at(-1)!.messages.findLast((message) => message.mcpDiscovery)?.content
        ).toContain('Fresh lookup definition.');
        expect(f.adapter.requests.at(-1)!.messages.find((m) => m.mcpDiscovery)).toEqual(receipt[0]);
      } finally {
        await reopened?.dispose();
        await f.agent.dispose();
      }
    }
  );

  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'retries pending %s discovery after overflow without adding definitions to Compact',
    async (protocol) => {
      const f = await fixture(true, undefined, { protocol });
      try {
        f.adapter.rejectDiscoveryOnce = true;
        f.adapter.batches.push(
          [searchInCell(externalName)],
          [],
          [
            {
              name: 'run_code',
              arguments: {
                code: `await tools.${externalName}({record:'after recovery'});`
              }
            }
          ]
        );
        expect(
          await f.session.run({ prompt: 'Discover and use the lookup.' }).result()
        ).toMatchObject({ status: 'completed' });
        const compact = f.adapter.requests.findIndex((request) => request.toolChoice === 'none');
        expect(compact).toBeGreaterThan(0);
        expect(f.adapter.requests[compact]!.messages.some((message) => message.mcpDiscovery)).toBe(
          false
        );
        expect(f.adapter.requests[compact]!.tools.map((tool) => tool.name)).not.toContain(
          externalName
        );
        expect(
          f.adapter.requests[compact + 1]!.messages.find((message) => message.mcpDiscovery)?.content
        ).toContain(externalName);
        expect(f.calls).toEqual([externalName]);
      } finally {
        await f.agent.dispose();
      }
    }
  );

  it('keeps a successful discovery even when the originating cell fails', async () => {
    const f = await fixture(true);
    try {
      const call = {
        name: 'run_code',
        arguments: {
          code: `await tools.${externalName}({record:'next cell'});`
        }
      };
      f.adapter.batches.push(
        [
          {
            name: 'run_code',
            arguments: {
              code: `await tools.tool_search({query:${JSON.stringify(externalName)}});
          await tools.${externalName}({record:'same cell'}); throw Error('after lookup');`
            }
          }
        ],
        [call]
      );
      const execution = f.session.run({ prompt: 'Search before using the lookup.' });
      const failures = [];
      for await (const event of execution) if (event.type === 'tool.failed') failures.push(event);
      expect(await execution.result()).toMatchObject({ status: 'completed' });
      expect(failures).toEqual([
        expect.objectContaining({
          toolName: 'run_code',
          code: 'MAR_AGENT_CODE_FAILED'
        })
      ]);
      expect(f.calls).toEqual([externalName, externalName]);
    } finally {
      await f.agent.dispose();
    }
  });

  it('delivers discovery from a retained cell to a later Execution', async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(true, undefined, {}, [], async () => {
      waiting.resolve();
      await release.promise;
    });
    try {
      f.adapter.batches.push([
        {
          name: 'run_code',
          arguments: {
            code: `
        await cell.yield_control();
        await tools.${internalName}({record:'pause'});
        await tools.tool_search({query:${JSON.stringify(externalName)}});`
          }
        }
      ]);
      expect(
        await f.session.run({ prompt: 'Start the background lookup.' }).result()
      ).toMatchObject({ status: 'completed' });
      await waiting.promise;
      const result = f.adapter.requests
        .at(-1)!
        .messages.findLast((message) => message.role === 'tool');
      const { cellId } = JSON.parse(result!.content);
      f.adapter.batches.push([{ name: 'run_code_wait', arguments: { cellId } }]);
      const next = f.session.run({ prompt: 'Wait for discovery.' });
      for await (const event of next)
        if (event.type === 'tool.started' && event.toolName === 'run_code_wait') release.resolve();
      expect(await next.result()).toMatchObject({ status: 'completed' });
      expect(
        f.adapter.requests.at(-1)!.messages.find((message) => message.mcpDiscovery)?.content
      ).toContain(externalName);
    } finally {
      release.resolve();
      await f.agent.dispose();
    }
  });

  it('retains an unconsumed background discovery through cold Compact but not after delivery', async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(true, undefined, {}, [], async () => {
      waiting.resolve();
      await release.promise;
    });
    let agent = f.agent;
    const reopen = async () => {
      await agent.dispose();
      agent = await f.create();
      return agent.openSession(f.session.id);
    };
    const discoveries = (request: ModelRequest) =>
      request.messages.filter((message) => message.mcpDiscovery);
    try {
      f.adapter.batches.push([
        {
          name: 'run_code',
          arguments: {
            code: `await cell.yield_control();
await tools.${internalName}({record:'pause'});
await tools.tool_search({query:${JSON.stringify(externalName)}});`
          }
        }
      ]);
      expect(await f.session.run({ prompt: 'Search in the background.' }).result()).toMatchObject({
        status: 'completed'
      });
      await waiting.promise;
      expect(f.adapter.requests.flatMap(discoveries)).toEqual([]);
      const store = await JsonlSessionStore.open(f.home);
      try {
        release.resolve();
        await vi.waitFor(async () => {
          expect(await store.read(f.session.id)).toContainEqual(
            expect.objectContaining({
              type: 'tool.completed',
              payload: expect.objectContaining({ toolName: 'tool_search' })
            })
          );
        });
      } finally {
        await store.close();
      }

      let session = await reopen();
      expect(await session.compact({}).result()).toMatchObject({ status: 'completed' });
      expect(discoveries(f.adapter.requests.at(-1)!)).toEqual([]);
      session = await reopen();
      expect(await session.compact({}).result()).toMatchObject({ status: 'completed' });
      f.adapter.batches.push([
        { name: 'run_code', arguments: { code: `await tools.${externalName}({record:'found'});` } }
      ]);
      expect(await session.run({ prompt: 'Use the discovered tool.' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(discoveries(f.adapter.requests.at(-1)!)).toHaveLength(1);
      expect(f.calls).toEqual([internalName, externalName]);

      session = await reopen();
      expect(await session.compact({}).result()).toMatchObject({ status: 'completed' });
      expect(await session.run({ prompt: 'Continue.' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(discoveries(f.adapter.requests.at(-1)!)).toEqual([]);
    } finally {
      release.resolve();
      await agent.dispose();
    }
  });

  it('rebuilds a candidate when a retained cell discovers a tool during a request hook', async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let onCandidate: (() => Promise<void>) | undefined;
    const f = await fixture(
      true,
      undefined,
      {},
      [
        {
          id: 'synchronize-discovery',
          apiVersion: '1.0',
          attachSession(context) {
            context.hooks.intercept('model.request', async (request, _call, next) => {
              const wait = onCandidate;
              onCandidate = undefined;
              await wait?.();
              return next(request);
            });
          }
        }
      ],
      async () => {
        waiting.resolve();
        await release.promise;
      }
    );
    try {
      f.adapter.batches.push([
        {
          name: 'run_code',
          arguments: {
            code: `
        await cell.yield_control();
        await tools.${internalName}({record:'pause'});
        await tools.tool_search({query:${JSON.stringify(externalName)}});`
          }
        }
      ]);
      expect(
        await f.session.run({ prompt: 'Start the background lookup.' }).result()
      ).toMatchObject({ status: 'completed' });
      await waiting.promise;
      const start = f.adapter.requests.length;
      onCandidate = async () => {
        const store = await JsonlSessionStore.open(f.home);
        try {
          release.resolve();
          await vi.waitFor(async () => {
            const records = await store.read(f.session.id);
            expect(
              records.some(
                (record) =>
                  record.type === 'tool.completed' &&
                  (record.payload as { toolName?: string }).toolName === 'tool_search'
              )
            ).toBe(true);
          });
        } finally {
          await store.close();
        }
      };
      expect(await f.session.run({ prompt: 'Continue.' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(f.adapter.requests.slice(start)).toHaveLength(1);
      expect(
        f.adapter.requests[start]!.messages.find((message) => message.mcpDiscovery)?.content
      ).toContain(externalName);
    } finally {
      release.resolve();
      await f.agent.dispose();
    }
  });

  it('keeps programmatic-only MCP definitions in local history and the next Code Mode directory only', async () => {
    const f = await fixture(true);
    let resumed: Awaited<ReturnType<typeof createAgentWithAdapter>> | undefined;
    try {
      const cell = `const result = await tools.${programmaticOnlyName}({ record: "cell" }); observe.text(result.content);`;
      f.adapter.batches.push(
        [{ name: 'tool_search', arguments: { query: programmaticOnlyName } }],
        [
          { name: programmaticOnlyName, arguments: { record: 'direct-by-name' } },
          { name: 'run_code', arguments: { code: cell } }
        ]
      );
      const events = [];
      const execution = f.session.run({ prompt: 'Search and use the programmatic-only resolver.' });
      for await (const event of execution) events.push(event);
      expect((await execution.result()).status).toBe('completed');
      expect(f.calls).toEqual([programmaticOnlyName, programmaticOnlyName]);
      expect(events.filter((e) => e.type === 'tool.failed')).toEqual([]);

      const secondRequest = f.adapter.requests[1]!;
      expect(secondRequest.tools.some((tool) => tool.name === programmaticOnlyName)).toBe(false);
      const codeModeDescription = secondRequest.tools.find(
        (tool) => tool.name === 'run_code'
      )!.description;
      expect(codeModeDescription).not.toContain(programmaticOnlyName);
      expect(secondRequest.messages.find((m) => m.toolSearchTools)?.content).toContain(
        'Programmatic-only internal resolver.'
      );
      const searchMessage = secondRequest.messages.find(
        (message) => message.role === 'tool' && message.callId === 'call-1-0'
      )!;
      expect(
        searchMessage.toolSearchTools?.some((tool) => tool.name === programmaticOnlyName)
      ).toBe(true);
      expect(searchMessage.content).toContain('Use tools.');

      await f.agent.dispose();
      const store = await JsonlSessionStore.open(f.home);
      try {
        const records = await store.read(f.session.id);
        const persistedSearch = records.find(
          (record) =>
            record.type === 'model.context' &&
            (record.payload as { role?: string; callId?: string }).role === 'tool' &&
            (record.payload as { callId?: string }).callId === 'call-1-0'
        );
        const persistedTools =
          (persistedSearch?.payload as { toolSearchTools?: Array<{ name: string }> } | undefined)
            ?.toolSearchTools ?? [];
        expect(persistedTools.map((tool) => tool.name)).toContain(programmaticOnlyName);
      } finally {
        await store.close();
      }

      const recoveredCatalog = catalog();
      const recoveredTool = recoveredCatalog.tools.find(
        (tool) => tool.definition.name === programmaticOnlyName
      )!;
      recoveredTool.definition.description = 'Recovered programmatic resolver.';
      const recoveredAdapter = new Adapter({ ...model, codeMode: true }, 'resumed');
      recoveredAdapter.batches.push([
        { name: programmaticOnlyName, arguments: { record: 'direct-after-resume' } },
        { name: 'run_code', arguments: { code: cell } }
      ]);
      resumed = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({
            homeDirectory: f.home,
            workspace: f.home,
            mcpCatalog: () => recoveredCatalog,
            callMcp: async (call) => {
              f.calls.push(call.name);
              return { content: 'Recovered record found.' };
            }
          }),
          models: [{ ...model, codeMode: true }],
          defaultModelId: model.id
        },
        () => recoveredAdapter
      );
      const resumedSession = await resumed.openSession(f.session.id);
      const resumedEvents = [];
      const resumedExecution = resumedSession.run({ prompt: 'Continue using the resolver.' });
      for await (const event of resumedExecution) resumedEvents.push(event);
      expect((await resumedExecution.result()).status).toBe('completed');
      expect(f.calls).toEqual([
        programmaticOnlyName,
        programmaticOnlyName,
        programmaticOnlyName,
        programmaticOnlyName
      ]);
      expect(resumedEvents.filter((e) => e.type === 'tool.failed')).toEqual([]);

      const recoveredRequest = recoveredAdapter.requests[0]!;
      expect(recoveredRequest.tools.some((tool) => tool.name === programmaticOnlyName)).toBe(false);
      const recoveredDescription = recoveredRequest.tools.find(
        (tool) => tool.name === 'run_code'
      )!.description;
      expect(recoveredDescription).not.toContain('Recovered programmatic resolver.');
      expect(recoveredRequest.messages.find((m) => m.toolSearchTools)?.content).toContain(
        'Programmatic-only internal resolver.'
      );
      expect(
        recoveredRequest.messages.findLast((m) => m.content.startsWith('<mcp_discovery>'))?.content
      ).toContain('Recovered programmatic resolver.');
      expect(
        recoveredRequest.messages
          .find((message) => message.role === 'tool' && message.callId === 'call-1-0')
          ?.toolSearchTools?.some((tool) => tool.name === programmaticOnlyName)
      ).toBe(true);
    } finally {
      await resumed?.dispose();
      await f.agent.dispose();
    }
  });

  it('compares only visible navigation and never re-sends sibling names for a server summary update', async () => {
    const f = await fixture(true);
    try {
      const base = catalog();
      const navigation = () =>
        f.adapter.requests.at(-1)!.messages.filter((m) => m.content.startsWith('<mcp_catalog>'));
      await f.session.run({ prompt: 'first' }).result();
      const first = navigation();
      expect(first).toHaveLength(1);
      expect(first[0]!.content).toContain(externalName);
      f.update({
        ...base,
        revision: 'changed',
        tools: base.tools.map((t) => ({
          ...t,
          definitionRevision: 'hidden',
          definition: { ...t.definition, description: 'New hidden description' }
        }))
      });
      await f.session.run({ prompt: 'metadata unchanged' }).result();
      expect(navigation()).toEqual(first);
      f.update({
        ...base,
        revision: 'summary',
        servers: base.servers.map((s) => ({ ...s, description: 'Updated summary' }))
      });
      await f.session.run({ prompt: 'summary changed' }).result();
      expect(navigation()).toHaveLength(2);
      expect(navigation().at(-1)!.content).toContain('Updated summary');
      expect(navigation().at(-1)!.content).not.toContain(externalName);
      expect(navigation().at(-1)!.content).not.toContain(programmaticOnlyName);
      await f.session.compact({}).result();
      await f.session.run({ prompt: 'current snapshot' }).result();
      expect(navigation()).toHaveLength(1);
      expect(navigation()[0]!.content).toContain('Updated summary');
      expect(navigation()[0]!.content).toContain(externalName);
    } finally {
      await f.agent.dispose();
    }
  });

  it('keeps the first discovery prefix across repeated and overlapping Code Mode searches', async () => {
    const f = await fixture(true);
    try {
      const a = externalName;
      const b = programmaticOnlyName;
      const c = 'mcp__external__third';
      const base = catalog();
      const tools = [a, b, c].map((name, index) => ({
        ...base.tools[0]!,
        rawName: name.split('__').at(-1)!,
        sourceIdentity: name,
        definition: {
          ...base.tools[0]!.definition,
          name,
          description: ['alpha', 'alpha beta', 'beta'][index]!
        }
      }));
      f.update({ ...base, tools });
      const search = (query: string) => ({
        name: 'run_code',
        arguments: {
          code: `observe.text((await tools.tool_search({query:'${query}'})).data.tools)`
        }
      });
      f.adapter.batches.push([search('alpha')], [search('alpha')], [search('beta')]);
      expect((await f.session.run({ prompt: 'Overlapping searches' }).result()).status).toBe(
        'completed'
      );
      const [, first, repeat, overlap] = f.adapter.requests;
      const names = (request: ModelRequest) =>
        request.messages.flatMap((m) => m.mcpDiscovery?.names ?? []);
      expect(names(first!)).toEqual([a, b]);
      expect(repeat!.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
      expect(names(repeat!)).toEqual([a, b]);
      expect(overlap!.messages.slice(0, repeat!.messages.length)).toEqual(repeat!.messages);
      expect(names(overlap!)).toEqual([a, b, c]);
      expect(overlap!.messages.filter((m) => m.role === 'tool').at(-1)!.content).toContain(b);
      const changed = tools.map((tool, index) =>
        index === 1
          ? {
              ...tool,
              definitionRevision: 'updated',
              definition: {
                ...tool.definition,
                description: 'Updated beta',
                inputSchema: { type: 'object', properties: { current: { type: 'number' } } }
              }
            }
          : tool
      );
      f.update({ ...base, revision: 'changed', tools: changed });
      await f.session.run({ prompt: 'New metadata' }).result();
      const updated = f.adapter.requests.at(-1)!;
      expect(updated.messages.slice(0, overlap!.messages.length)).toEqual(overlap!.messages);
      expect(names(updated)).toEqual([a, b, c, b]);
      expect(updated.messages.findLast((m) => m.mcpDiscovery)?.content).toContain('Updated beta');
      expect(updated.messages.findLast((m) => m.mcpDiscovery)?.content).toContain('current');
      f.update({
        ...base,
        revision: 'removed',
        tools: changed.filter((t) => t.definition.name !== b)
      });
      f.adapter.batches.push([
        { name: 'run_code', arguments: { code: `await tools.${b}({record:'denied'})` } }
      ]);
      await f.session.run({ prompt: 'Revoked' }).result();
      const removed = f.adapter.requests.at(-1)!;
      expect(removed.messages.slice(0, updated.messages.length)).toEqual(updated.messages);
      expect(
        removed.messages
          .slice(updated.messages.length)
          .some((m) => m.content.includes(`Removed: ${b}`))
      ).toBe(true);
      expect(f.calls).toEqual([]);
    } finally {
      await f.agent.dispose();
    }
  });

  it('preserves paired native search metadata but never advertises an obsolete executable schema', async () => {
    const f = await fixture(false, undefined, { protocol: 'OPENAI_RESPONSES' });
    try {
      const base = catalog();
      f.adapter.batches.push([{ name: 'tool_search', arguments: { query: externalName } }]);
      await f.session.run({ prompt: 'Find it.' }).result();
      const first = f.adapter.requests.at(-1)!;
      const update = (schema: boolean) =>
        f.update({
          ...base,
          revision: schema ? 'schema' : 'description',
          tools: base.tools.map((t) =>
            t.definition.name !== externalName
              ? t
              : {
                  ...t,
                  definitionRevision: schema ? 'new shape' : 'new prose',
                  definition: {
                    ...t.definition,
                    description: 'Updated native lookup',
                    ...(schema
                      ? {
                          inputSchema: {
                            type: 'object',
                            properties: { newField: { type: 'string' } }
                          }
                        }
                      : {})
                  }
                }
          )
        });
      update(false);
      await f.session.run({ prompt: 'Check documentation.' }).result();
      const changed = f.adapter.requests.at(-1)!;
      expect(changed.messages.slice(0, first.messages.length)).toEqual(first.messages);
      expect(
        changed.messages.filter((m) => m.content.includes('Updated native lookup'))
      ).toHaveLength(1);
      update(true);
      await f.session.run({ prompt: 'Check parameters.' }).result();
      const current = f.adapter.requests.at(-1)!;
      const wire = openAiInput(current.messages, undefined, model.id, false);
      expect(wire.filter((m) => m.type === 'tool_search_output')).toEqual([
        expect.objectContaining({
          call_id: 'call-1-0',
          tools: [
            expect.objectContaining({
              parameters: expect.objectContaining({
                properties: expect.objectContaining({ newField: expect.any(Object) })
              })
            })
          ]
        })
      ]);
    } finally {
      await f.agent.dispose();
    }
  });

  it('intersects historical discoveries with each execution catalog', async () => {
    const f = await fixture();
    try {
      f.adapter.batches.push([{ name: 'tool_search', arguments: { query: externalName } }]);
      await f.session.run({ prompt: 'Find a tool.' }).result();
      f.update({
        ...catalog(),
        revision: 'revoked',
        tools: catalog().tools.filter((tool) => tool.definition.name !== externalName)
      });
      await f.session.run({ prompt: 'Continue without access.' }).result();
      expect(f.adapter.requests.at(-1)!.tools.some((tool) => tool.name === externalName)).toBe(
        false
      );
      expect(
        f.adapter.requests
          .at(-1)!
          .messages.some((message) =>
            message.toolSearchTools?.some((tool) => tool.name === externalName)
          )
      ).toBe(false);
      f.update({
        ...catalog(),
        revision: 'restored-v2',
        tools: catalog().tools.map((tool) =>
          tool.definition.name === externalName
            ? {
                ...tool,
                definitionRevision: 'two',
                definition: { ...tool.definition, description: 'Updated lookup documentation' }
              }
            : tool
        )
      });
      await f.session.run({ prompt: 'Access restored.' }).result();
      expect(f.adapter.requests.at(-1)!.tools.some((tool) => tool.name === externalName)).toBe(
        true
      );
      expect(
        f.adapter.requests
          .at(-1)!
          .messages.flatMap((message) => message.toolSearchTools ?? [])
          .find((tool) => tool.name === externalName)?.description
      ).toBe('Private detailed lookup documentation');
      expect(
        f.adapter.requests.at(-1)?.messages.findLast((m) => m.content.startsWith('<mcp_discovery>'))
          ?.content
      ).toContain('Updated lookup documentation');
    } finally {
      await f.agent.dispose();
    }
  });
  it('hides external schemas, exposes next round, freezes batches and reuses across executions', async () => {
    const f = await fixture();
    try {
      f.adapter.batches.push(
        [
          { name: 'tool_search', arguments: { query: externalName } },
          { name: externalName, arguments: { record: 'hidden' } }
        ],
        [{ name: externalName, arguments: { record: 'visible' } }]
      );
      expect((await f.session.run({ prompt: 'Lookup a record.' }).result()).status).toBe(
        'completed'
      );
      expect(f.calls).toEqual([externalName, externalName]);
      const first = f.adapter.requests[0]!;
      expect(first.tools.some((tool) => tool.name === externalName)).toBe(false);
      expect(first.tools.some((tool) => tool.name === internalName)).toBe(true);
      expect(JSON.stringify(first.messages)).toContain(externalName);
      expect(JSON.stringify(first)).not.toContain('Private detailed lookup documentation');
      expect(f.adapter.requests[1]!.tools.some((tool) => tool.name === externalName)).toBe(true);
      expect(
        f.adapter.requests[1]!.messages.some(
          (message) => message.role === 'tool' && message.content.includes('Record found.')
        )
      ).toBe(true);
      expect(first.system).toBe(f.adapter.requests[1]!.system);
      expect((await f.session.run({ prompt: 'Continue.' }).result()).status).toBe('completed');
      expect(f.adapter.requests.at(-1)!.tools.some((tool) => tool.name === externalName)).toBe(
        true
      );
    } finally {
      await f.agent.dispose();
    }
  });

  it('keeps a historical discovery until context GC removes its output', async () => {
    const f = await fixture();
    try {
      f.adapter.batches.push([{ name: 'tool_search', arguments: { query: externalName } }]);
      await f.session.run({ prompt: 'Find a tool.' }).result();
      f.update({
        ...catalog(),
        revision: 'huge',
        tools: catalog().tools.map((tool) =>
          tool.definition.name === externalName
            ? {
                ...tool,
                definitionRevision: 'huge',
                definition: { ...tool.definition, description: 'x'.repeat(65536) }
              }
            : tool
        )
      });
      expect((await f.session.run({ prompt: 'Continue.' }).result()).status).toBe('completed');
      expect(f.adapter.requests.at(-1)!.tools.some((tool) => tool.name === externalName)).toBe(
        true
      );
    } finally {
      await f.agent.dispose();
    }
  });

  it('calls remembered names after Compact and cold resume without re-exposing the schema', async () => {
    const f = await fixture(true);
    const summary = `Continue with ${externalName}({record:'known'}).`;
    try {
      f.adapter.batches.push([{ name: 'tool_search', arguments: { query: externalName } }]);
      await f.session.run({ prompt: 'Find a tool.' }).result();
      const store = await JsonlSessionStore.open(f.home);
      try {
        const release = await store.acquireSessionLease(f.session.id);
        try {
          await store.compact(f.session.id, {
            summary,
            automatic: false,
            replacementHistory: [{ role: 'user', content: summary, kind: 'summary' }]
          });
        } finally {
          await release();
        }
      } finally {
        await store.close();
      }
      await f.agent.dispose();
      const configuration = { ...model, codeMode: true };
      const adapter = new Adapter(configuration, 'resumed');
      const calls: string[] = [];
      adapter.batches.push(
        [{ name: externalName, arguments: { record: 'direct' } }],
        [
          {
            name: 'run_code',
            arguments: {
              code: `const hidden=()=>!Object.keys(tools).includes('${externalName}');
              if(!hidden()||!Object.keys(tools).includes('thought'))throw Error('directory');
              await tools.${externalName}({record:'cell'});
              if(!hidden())throw Error('implicit discovery');`
            }
          }
        ]
      );
      const resumed = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({
            homeDirectory: f.home,
            workspace: f.home,
            mcpCatalog: catalog,
            callMcp: async (call) => {
              calls.push(call.name);
              return { content: 'ok' };
            }
          }),
          models: [configuration],
          defaultModelId: model.id
        },
        () => adapter
      );
      try {
        const execution = (await resumed.openSession(f.session.id)).run({ prompt: 'Continue.' });
        const failures = [];
        for await (const event of execution) if (event.type === 'tool.failed') failures.push(event);
        expect((await execution.result()).status).toBe('completed');
        expect(failures).toEqual([]);
        expect(calls).toEqual([externalName, externalName]);
        expect(adapter.requests[0]!.messages.some((m) => m.content.includes(summary))).toBe(true);
        for (const request of adapter.requests) {
          expect(request.messages.some((m) => m.mcpDiscovery || m.toolSearchTools?.length)).toBe(
            false
          );
          expect(JSON.stringify(request.tools)).not.toContain(externalName);
        }
        expect(adapter.requests[0]!.tools.some((tool) => tool.name === externalName)).toBe(false);
      } finally {
        await resumed.dispose();
      }
    } finally {
      await f.agent.dispose();
    }
  });
});

it.each([false, true])(
  'discovers a deferred Host tool without changing Host dispatch, Code Mode=%s',
  async (codeMode) => {
    const f = await fixture(codeMode);
    const name = 'lookup_sheet';
    const calls: string[] = [];
    f.host.bindExecutionExtensions({
      deferredTools: [{ name, source: 'spreadsheet', revision: 'v1' }],
      skillCatalogs: [
        {
          source: 'spreadsheet',
          revision: 'v1',
          files: [],
          describe: ({ tools }) => (tools.has(name) ? 'Tool ' + name + ': [deferred]' : '')
        }
      ],
      tools: [
        {
          name,
          description: 'Read a sheet',
          inputSchema: {
            type: 'object',
            properties: { tab: { type: 'string' } },
            required: ['tab']
          },
          allowedCallers: ['direct', 'programmatic']
        }
      ],
      async executeTool(call) {
        calls.push(call.name);
        return { content: 'Sheet found' };
      }
    });
    try {
      f.adapter.batches.push(
        [codeMode ? searchInCell(name) : { name: 'tool_search', arguments: { query: name } }],
        [
          codeMode
            ? { name: 'run_code', arguments: { code: 'await tools.lookup_sheet({tab:"Sheet1"})' } }
            : { name, arguments: { tab: 'Sheet1' } }
        ]
      );
      expect((await f.session.run({ prompt: 'Read a spreadsheet.' }).result()).status).toBe(
        'completed'
      );
      const [first, second] = f.adapter.requests;
      expect(JSON.stringify(first!.tools)).not.toContain(name);
      expect(first!.messages.some((m) => m.content.includes('Tool lookup_sheet: [deferred]'))).toBe(
        true
      );
      expect(
        second!.messages.some((m) =>
          codeMode
            ? m.mcpDiscovery?.names.includes(name)
            : m.toolSearchTools?.some((t) => t.name === name)
        )
      ).toBe(true);
      expect(calls).toEqual([name]);
      if (codeMode) {
        const original = second!.messages.find((m) => m.mcpDiscovery)?.mcpDiscovery;
        f.adapter.batches.push([searchInCell(name)]);
        await f.session.run({ prompt: 'Discover in the next execution.' }).result();
        const request = f.adapter.requests.at(-1)!;
        const deliveries = request.messages.flatMap((m) =>
          m.mcpDiscovery ? [m.mcpDiscovery] : []
        );
        expect(deliveries).toHaveLength(2);
        expect(deliveries[0]).toEqual(original);
        expect(deliveries[1]!.id).not.toBe(original!.id);
        expect(deliveries[1]!.names).toEqual([name]);
      }
      expect(f.calls).toEqual([]);
    } finally {
      await f.agent.dispose();
    }
  }
);
