import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretValue, parseModelCatalog, type AgentModelConfiguration } from '../../src/index.js';
import type { ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { OpenAiResponsesAdapter, openAiInput } from '../../src/model/openai-responses.js';
import { projectCodeModeSearchResult } from '../../src/tools/code-mode/index.js';
import { projectPermissionTool } from '../../src/tools/permissions.js';
import { startResponsesWebSocketServer } from './support/responses-transport-servers.js';

type WebSocketFixture = Awaited<ReturnType<typeof startResponsesWebSocketServer>>;

interface HttpFixture {
  readonly server: Server;
  readonly baseUrl: string;
  readonly requests: Record<string, unknown>[];
}

const schemaProbeTool = {
  name: 'schema_probe',
  description: 'Inspect optional arrays and enums.',
  inputSchema: {
    type: 'object',
    properties: {
      values: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: 8,
        uniqueItems: true
      },
      mode: { type: 'string', enum: ['any', 'all'] },
      phase: { type: 'string', enum: ['ready', 'changed'] }
    },
    required: [],
    additionalProperties: false
  }
} as const;

const adapters: OpenAiResponsesAdapter[] = [];
const webSocketFixtures: WebSocketFixture[] = [];
const httpFixtures: HttpFixture[] = [];

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(
    webSocketFixtures
      .splice(0)
      .map(({ server }) => closeServer(server))
      .concat(httpFixtures.splice(0).map(({ server }) => closeServer(server)))
  );
});

describe('OpenAI Responses tool namespace on STANDARD transport', () => {
  it.each([false, true])('omits Strict-only null placeholders (deferred=%s)', async (deferred) => {
    const patch = {
      type: 'object',
      properties: { objective: { type: 'string' }, name: { type: 'string' } },
      required: ['objective'],
      additionalProperties: false
    };
    const tool = {
      name: 'update_probe',
      description: 'Update a test task.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          runner: { type: 'string' },
          goal: { anyOf: [{ type: 'null' }, { type: 'string' }] },
          optionalConstant: { const: 'fixed' },
          patch,
          rows: { type: 'array', items: patch },
          choice: {
            anyOf: [patch, { ...patch, required: ['name'] }]
          },
          nullableEnum: { type: ['string', 'null'], enum: ['auto', null] },
          enumPlaceholder: { type: ['string', 'null'], enum: ['auto'] },
          enabled: { type: 'boolean' },
          limit: { type: 'integer' }
        },
        required: ['title', 'enabled'],
        additionalProperties: false
      }
    };
    const arguments_ = {
      title: 'Test',
      runner: null,
      goal: null,
      optionalConstant: null,
      patch: { objective: 'New work', name: null },
      rows: [null, { objective: null, name: null }, { objective: '', name: '' }],
      choice: { objective: 'Choice', name: null },
      nullableEnum: null,
      enumPlaceholder: null,
      enabled: null,
      limit: 0
    };
    const fixture = await startHttpResponsesServer([
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          id: 'start-probe-item',
          call_id: 'start-probe',
          name: tool.name,
          arguments: JSON.stringify(arguments_)
        }
      },
      { type: 'response.completed', response: { id: 'strict-placeholder' } }
    ]);
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        })
      )
    );
    const request = deferred
      ? {
          ...toolRequest([]),
          messages: [
            {
              role: 'tool_call' as const,
              content: '',
              callId: 'search',
              name: 'tool_search',
              arguments: {}
            },
            { role: 'tool' as const, content: 'found', callId: 'search', toolSearchTools: [tool] }
          ]
        }
      : toolRequest([tool]);
    const events = await collect(adapter.start(request, new AbortController().signal));
    const sentTools = deferred
      ? (fixture.requests[0]!.input as Array<Record<string, unknown>>).find(
          ({ type }) => type === 'tool_search_output'
        )?.tools
      : fixture.requests[0]!.tools;
    expect(sentTools).toEqual([
      expect.objectContaining({
        name: tool.name,
        strict: true,
        parameters: expect.objectContaining({
          properties: expect.objectContaining({
            runner: { type: ['string', 'null'] },
            goal: { anyOf: [{ type: 'null' }, { type: 'string' }] },
            optionalConstant: { anyOf: [{ const: 'fixed' }, { type: 'null' }] }
          })
        })
      })
    ]);
    expect(events).toContainEqual({
      type: 'client_tool.call',
      callId: 'start-probe',
      name: tool.name,
      arguments: {
        title: 'Test',
        goal: null,
        patch: { objective: 'New work' },
        rows: [null, { objective: null }, { objective: '', name: '' }],
        choice: { objective: 'Choice', name: null },
        nullableEnum: null,
        enabled: null,
        limit: 0
      }
    });
    expect(events.find(({ type }) => type === 'response.item')).toHaveProperty(
      'item.arguments',
      JSON.stringify(arguments_)
    );
  });

  it('preserves deeply nested non-Strict arguments without traversing them', async () => {
    const depth = 4096;
    const fixture = await startHttpResponsesServer([
      {
        type: 'response.function_call_arguments.done',
        call_id: 'deep-call',
        name: 'json_probe',
        arguments: `{"payload":${'['.repeat(depth)}{"optional":null,"value":1}${']'.repeat(depth)}}`
      },
      { type: 'response.completed', response: { id: 'deep-response' } }
    ]);
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        })
      )
    );
    const request = toolRequest([
      {
        name: 'json_probe',
        description: 'Accept a JSON object.',
        inputSchema: { type: 'object', additionalProperties: true }
      }
    ]);
    const events = await collect(adapter.start(request, new AbortController().signal));
    const call = events.find((event) => event.type === 'client_tool.call');
    expect(call).toMatchObject({ callId: 'deep-call', name: 'json_probe' });
    expect(call?.argumentError).toBeUndefined();
    let leaf = (call?.arguments as { payload: unknown }).payload;
    let nesting = 0;
    while (Array.isArray(leaf) && leaf.length === 1) {
      nesting++;
      leaf = leaf[0];
    }
    expect(nesting).toBe(depth);
    expect(leaf).toEqual({ optional: null, value: 1 });
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  });

  it.each([undefined, 'mar'])(
    'omits unsupported array uniqueness for direct and deferred generic tools with namespace=%s',
    async (namespace) => {
      const fixture = await startHttpResponsesServer(completedEvents('schema-probe'));
      httpFixtures.push(fixture);
      const adapter = registerAdapter(
        new OpenAiResponsesAdapter(
          configuration(fixture.baseUrl, {
            responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
            responsesPreviousResponseId: false,
            ...(namespace ? { responsesToolNamespace: namespace } : {})
          })
        )
      );
      const original = structuredClone(schemaProbeTool.inputSchema);
      await collect(adapter.start(toolRequest([schemaProbeTool]), new AbortController().signal));
      const tools = fixture.requests[0]!.tools as Array<Record<string, unknown>>;
      const projected = namespace
        ? (tools[0]!.tools as Array<Record<string, unknown>>)[0]!
        : tools[0]!;
      expect(projected).toMatchObject({ name: 'schema_probe', strict: true });
      const properties = (projected.parameters as { properties: Record<string, unknown> })
        .properties;
      expect(properties.values).toMatchObject({
        type: ['array', 'null'],
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: 8
      });
      expect(properties.values).not.toHaveProperty('uniqueItems');
      expect(properties.mode).toMatchObject({
        type: ['string', 'null'],
        enum: ['any', 'all', null]
      });
      expect(properties.phase).toMatchObject({
        type: ['string', 'null'],
        enum: ['ready', 'changed', null]
      });
      const deferred = openAiInput(
        [
          { role: 'tool_call', content: '', callId: 'search', name: 'tool_search', arguments: {} },
          {
            role: 'tool',
            content: 'found',
            callId: 'search',
            toolSearchTools: [schemaProbeTool]
          }
        ],
        undefined,
        'standard',
        true
      );
      expect(deferred[1]).toMatchObject({
        type: 'tool_search_output',
        tools: [expect.objectContaining({ strict: true, parameters: projected.parameters })]
      });
      expect(schemaProbeTool.inputSchema).toEqual(original);
    }
  );

  it('preserves optional enum nullability and required constraints in direct and deferred tools', async () => {
    const fixture = await startHttpResponsesServer(completedEvents('nullable-enums'));
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        })
      )
    );
    const tool = {
      name: 'enum_probe',
      description: 'Inspect optional and required enums.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', enum: ['one', 'two'] },
          number: { type: 'integer', enum: [1, 2] },
          untyped: { enum: ['one', 'two'] },
          union: { type: ['string', 'integer'], enum: ['one', 1] },
          nullable: { type: ['string', 'null'], enum: ['one', null] },
          required: { type: 'string', enum: ['one', 'two'] },
          nested: {
            type: 'array',
            items: {
              type: 'object',
              properties: { mode: { type: 'string', enum: ['any', 'all'] } },
              additionalProperties: false
            }
          }
        },
        required: ['required'],
        additionalProperties: false
      }
    };
    const original = structuredClone(tool.inputSchema);
    await collect(adapter.start(toolRequest([tool]), new AbortController().signal));
    const projected = (fixture.requests[0]!.tools as Array<{ parameters: unknown }>)[0]!.parameters;
    expect(projected).toMatchObject({
      required: ['nested', 'nullable', 'number', 'required', 'text', 'union', 'untyped'],
      properties: {
        text: { type: ['string', 'null'], enum: ['one', 'two', null] },
        number: { type: ['integer', 'null'], enum: [1, 2, null] },
        untyped: { enum: ['one', 'two', null] },
        union: { type: ['string', 'integer', 'null'], enum: ['one', 1, null] },
        nullable: { type: ['string', 'null'], enum: ['one', null] },
        required: { type: 'string', enum: ['one', 'two'] },
        nested: {
          items: {
            required: ['mode'],
            properties: { mode: { type: ['string', 'null'], enum: ['any', 'all', null] } }
          }
        }
      }
    });
    const deferred = openAiInput(
      [
        { role: 'tool_call', content: '', callId: 'search', name: 'tool_search', arguments: {} },
        { role: 'tool', content: 'found', callId: 'search', toolSearchTools: [tool] }
      ],
      undefined,
      'standard',
      true
    );
    expect(deferred[1]).toMatchObject({
      type: 'tool_search_output',
      tools: [expect.objectContaining({ strict: true, parameters: projected })]
    });
    expect(tool.inputSchema).toEqual(original);
  });

  it.each([false, true])(
    'recursively lowers anyOf branches without wrapping nullable unions (nullable=%s)',
    async (nullable) => {
      const fixture = await startHttpResponsesServer(completedEvents('union-schema'));
      httpFixtures.push(fixture);
      const adapter = registerAdapter(
        new OpenAiResponsesAdapter(
          configuration(fixture.baseUrl, {
            responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
            responsesPreviousResponseId: false
          })
        )
      );
      const choice = {
        anyOf: [
          {
            type: 'object',
            properties: {
              label: { type: 'string', enum: ['ready', 'done'] },
              values: { type: 'array', items: { type: 'string' }, uniqueItems: true }
            },
            additionalProperties: false
          },
          ...(nullable ? [{ type: 'null' }] : [])
        ]
      };
      const tool = {
        name: 'union_probe',
        description: 'Inspect nested optional values.',
        inputSchema: {
          type: 'object',
          properties: { choice, requiredChoice: choice },
          required: ['requiredChoice'],
          additionalProperties: false
        }
      };
      const original = structuredClone(tool.inputSchema);
      await collect(adapter.start(toolRequest([tool]), new AbortController().signal));
      const projected = (
        fixture.requests[0]!.tools as Array<{
          strict: boolean;
          parameters: { properties: Record<string, { anyOf: unknown[] }> };
        }>
      )[0]!;
      expect(projected.strict).toBe(true);
      const loweredObject = {
        type: 'object',
        properties: {
          label: { type: ['string', 'null'], enum: ['ready', 'done', null] },
          values: { type: ['array', 'null'], items: { type: 'string' } }
        },
        required: ['label', 'values'],
        additionalProperties: false
      };
      expect(projected.parameters.properties.choice).toEqual({
        anyOf: [loweredObject, { type: 'null' }]
      });
      expect(projected.parameters.properties.requiredChoice).toEqual({
        anyOf: [loweredObject, ...(nullable ? [{ type: 'null' }] : [])]
      });
      const deferred = openAiInput(
        [
          { role: 'tool_call', content: '', callId: 'search', name: 'tool_search', arguments: {} },
          { role: 'tool', content: 'found', callId: 'search', toolSearchTools: [tool] }
        ],
        undefined,
        'standard',
        true
      );
      expect(deferred[1]).toMatchObject({
        tools: [expect.objectContaining({ strict: true, parameters: projected.parameters })]
      });
      expect(tool.inputSchema).toEqual(original);
    }
  );

  it('makes optional Auto permission objects nullable for strict direct and deferred tools', async () => {
    const fixture = await startHttpResponsesServer(completedEvents('auto-permission'));
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        })
      )
    );
    const tool = projectPermissionTool({
      name: 'probe',
      description: 'Test permission.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    });
    await collect(adapter.start({ ...toolRequest(), tools: [tool] }, new AbortController().signal));
    const projected = (fixture.requests[0]?.tools as Array<{ parameters: unknown }>)[0]?.parameters;
    expect(projected).toMatchObject({
      required: ['permission'],
      properties: { permission: { type: ['object', 'null'], required: ['action', 'reason'] } }
    });
    expect(tool.inputSchema.required).toBeUndefined();
    const deferred = openAiInput(
      [
        { role: 'tool_call', content: '', callId: 'search', name: 'tool_search', arguments: {} },
        { role: 'tool', content: 'found', callId: 'search', toolSearchTools: [tool] }
      ],
      undefined,
      'standard',
      true
    );
    expect(deferred[1]).toMatchObject({
      type: 'tool_search_output',
      tools: [expect.objectContaining({ strict: true, parameters: projected })]
    });
  });
  it.each([
    { name: 'open-empty', schema: { type: 'object' }, strict: false },
    {
      name: 'nullable-dictionary',
      schema: {
        type: 'object',
        properties: { values: { type: ['object', 'null'] } },
        additionalProperties: false
      },
      strict: false
    },
    {
      name: 'array-dictionary',
      schema: {
        type: 'object',
        properties: { values: { type: 'array', items: { type: 'object' } } },
        additionalProperties: false
      },
      strict: false
    },
    {
      name: 'union-dictionary',
      schema: {
        type: 'object',
        properties: { values: { anyOf: [{ type: 'string' }, { type: 'object' }] } },
        additionalProperties: false
      },
      strict: false
    },
    {
      name: 'open-extra',
      schema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        additionalProperties: true
      },
      strict: false
    },
    {
      name: 'nested-dictionary',
      schema: {
        type: 'object',
        properties: { values: { type: 'object', additionalProperties: { type: 'string' } } },
        required: ['values'],
        additionalProperties: false
      },
      strict: false
    },
    {
      name: 'closed-empty',
      schema: { type: 'object', additionalProperties: false },
      strict: true
    }
  ])(
    'preserves $name extension schemas for direct and deferred exposure',
    async ({ schema, strict }) => {
      const fixture = await startHttpResponsesServer(completedEvents('extension-schema'));
      httpFixtures.push(fixture);
      const adapter = registerAdapter(
        new OpenAiResponsesAdapter(
          configuration(fixture.baseUrl, {
            responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
            responsesPreviousResponseId: false
          })
        )
      );
      const tool = {
        name: 'extension_probe',
        description: 'Extension arguments.',
        inputSchema: schema
      };
      const original = structuredClone(schema);
      await collect(
        adapter.start({ ...toolRequest(), tools: [tool] }, new AbortController().signal)
      );
      expect(fixture.requests[0]?.tools).toEqual([
        expect.objectContaining({
          name: tool.name,
          strict,
          parameters: strict
            ? {
                type: 'object',
                properties: {},
                required: [],
                additionalProperties: false
              }
            : original
        })
      ]);
      const deferred = openAiInput(
        [
          {
            role: 'tool_call',
            content: '',
            callId: 'extension-search',
            name: 'tool_search',
            arguments: { query: 'extension' }
          },
          { role: 'tool', content: 'found', callId: 'extension-search', toolSearchTools: [tool] }
        ],
        undefined,
        'standard',
        true
      );
      expect(deferred[1]).toMatchObject({
        type: 'tool_search_output',
        tools: [
          expect.objectContaining({
            strict,
            parameters: strict
              ? { type: 'object', properties: {}, required: [], additionalProperties: false }
              : original
          })
        ]
      });
      expect(schema).toEqual(original);
    }
  );

  it.each(['function_call', 'tool_search_call'] as const)(
    'keeps persisted %s search calls paired with the corresponding output type',
    (type) => {
      const messages: ModelRequest['messages'] = [
        { role: 'user', content: 'Find records.' },
        providerMessage(
          {
            type,
            id: 'persisted-search',
            call_id: 'search-call',
            ...(type === 'function_call'
              ? { name: 'tool_search', arguments: '{"query":"records"}' }
              : { execution: 'client', status: 'completed', arguments: { query: 'records' } })
          },
          'standard'
        ),
        {
          role: 'tool_call',
          content: '',
          callId: 'search-call',
          name: 'tool_search',
          arguments: { query: 'records' }
        },
        {
          role: 'tool',
          content: '{"tools":["mcp__records__read"]}',
          callId: 'search-call',
          toolSearchTools: clientTools()
        }
      ];
      const input = openAiInput(messages, undefined, 'standard', true);
      expect(input).toHaveLength(3);
      expect(input[1]).toMatchObject({ type, call_id: 'search-call' });
      expect(input[2]).toMatchObject({
        type: type === 'function_call' ? 'function_call_output' : 'tool_search_output',
        call_id: 'search-call',
        ...(type === 'function_call'
          ? { output: '{"tools":["mcp__records__read"]}' }
          : { tools: expect.any(Array) })
      });
      expect(
        openAiInput(
          messages.filter((message) => message.role !== 'provider'),
          undefined,
          'other-model',
          true
        )
      ).toMatchObject([
        { role: 'user' },
        { type: 'tool_search_call', call_id: 'search-call' },
        { type: 'tool_search_output', call_id: 'search-call' }
      ]);
    }
  );

  it.each([
    'persisted',
    'reconstructed',
    'incremental',
    'function',
    'non-native',
    'no-match'
  ] as const)('keeps %s Tool Search results paired and preserves failure diagnostics', (path) => {
    const callId = 'search-call';
    const arguments_ = { query: 'records' };
    const diagnostic = JSON.stringify({
      error: 'MAR_AGENT_TOOL_INPUT_INVALID',
      message: 'Tool Search input is invalid.'
    });
    const previousCall = {
      type: 'tool_search_call',
      call_id: callId,
      execution: 'client',
      status: 'completed',
      arguments: arguments_
    };
    const messages: ModelRequest['messages'] = [
      ...(path === 'persisted' ? [providerMessage(previousCall, 'standard')] : []),
      ...(path === 'function'
        ? [
            providerMessage(
              { type: 'function_call', name: 'tool_search', call_id: callId, arguments: '{}' },
              'standard'
            )
          ]
        : []),
      { role: 'tool_call', name: 'tool_search', callId, arguments: arguments_, content: '' },
      { role: 'tool_call', name: 'read', callId: 'read-call', arguments: {}, content: '' },
      path === 'no-match'
        ? { role: 'tool', callId, content: '{"tools":[]}', toolSearchTools: [] }
        : { role: 'tool', callId, content: diagnostic },
      { role: 'tool', callId: 'read-call', content: 'Read result.' },
      { role: 'assistant', content: 'Search could not complete.' }
    ];
    const native = path !== 'function' && path !== 'non-native';
    const input = openAiInput(
      messages,
      undefined,
      'standard',
      true,
      true,
      path !== 'non-native',
      [],
      path === 'incremental' ? [previousCall] : []
    );
    expect(input).toMatchObject([
      ...(path !== 'incremental'
        ? [{ type: native ? 'tool_search_call' : 'function_call', call_id: callId }]
        : []),
      { type: 'function_call', call_id: 'read-call' },
      native
        ? {
            type: 'tool_search_output',
            call_id: callId,
            status: 'completed',
            execution: 'client',
            tools: []
          }
        : { type: 'function_call_output', call_id: callId, output: diagnostic },
      { type: 'function_call_output', call_id: 'read-call', output: 'Read result.' },
      ...(native && path !== 'no-match'
        ? [{ role: 'user', content: expect.stringContaining(diagnostic) }]
        : []),
      { role: 'assistant', content: 'Search could not complete.' }
    ]);
  });

  it.each(['incremental', 'full'] as const)(
    'uses the native call type for %s results when generic tool metadata disagrees',
    (path) => {
      const native = [
        { type: 'function_call', call_id: 'function-call', name: 'read', arguments: '{}' },
        { type: 'custom_tool_call', call_id: 'custom-call', name: 'apply_patch', input: 'patch' },
        { type: 'tool_search_call', call_id: 'search-call', execution: 'client', arguments: {} }
      ];
      const messages: ModelRequest['messages'] = [
        ...(path === 'full' ? native.map((item) => providerMessage(item, 'standard')) : []),
        {
          role: 'tool_call',
          callId: 'function-call',
          name: 'read',
          inputMode: 'freeform',
          content: ''
        },
        { role: 'tool_call', callId: 'custom-call', name: 'tool_search', content: '' },
        {
          role: 'tool_call',
          callId: 'search-call',
          name: 'tool_search',
          inputMode: 'freeform',
          content: ''
        },
        { role: 'tool', callId: 'function-call', content: 'Read result.' },
        { role: 'tool', callId: 'custom-call', content: 'Patch result.', toolSearchTools: [] },
        { role: 'tool', callId: 'search-call', content: 'Search result.', toolSearchTools: [] }
      ];
      expect(
        openAiInput(
          messages,
          undefined,
          'standard',
          true,
          true,
          true,
          [],
          path === 'incremental' ? native : []
        )
      ).toEqual([
        ...(path === 'full' ? native : []),
        { type: 'function_call_output', call_id: 'function-call', output: 'Read result.' },
        { type: 'custom_tool_call_output', call_id: 'custom-call', output: 'Patch result.' },
        {
          type: 'tool_search_output',
          call_id: 'search-call',
          status: 'completed',
          execution: 'client',
          tools: []
        }
      ]);
    }
  );

  it.each([true, false])(
    'only suppresses the matching assistant alias within one output (native first: %s)',
    (nativeFirst) => {
      const native = (id: string) => ({
        type: 'message',
        id,
        role: 'assistant',
        content: [{ type: 'output_text', text: 'OK' }]
      });
      const assistant = { role: 'assistant' as const, content: 'OK' };
      const user = { role: 'user' as const, content: 'next' };
      const pair = (id: string, model: string) => {
        const provider = providerMessage(native(id), model);
        return nativeFirst ? [provider, assistant] : [assistant, provider];
      };
      const prefix = [...pair('old', 'previous'), user];
      const input = openAiInput(
        [...prefix, ...pair('new', 'standard'), user, assistant],
        undefined,
        'standard',
        true
      );
      expect(input).toEqual([
        ...openAiInput(prefix, undefined, 'standard', true),
        native('new'),
        user,
        assistant
      ]);
      expect(
        openAiInput(
          [...pair('a', 'standard'), user, ...pair('b', 'standard')],
          undefined,
          'standard',
          true
        )
      ).toEqual([native('a'), user, native('b')]);
    }
  );

  it('limits native call aliases to their pending pair in the request history', () => {
    const callId = 'reused-id';
    const native = {
      type: 'custom_tool_call',
      call_id: callId,
      name: 'apply_patch',
      input: 'patch'
    };
    expect(
      openAiInput(
        [
          { role: 'tool_call', callId, name: 'read', arguments: { path: 'older' }, content: '' },
          { role: 'tool', callId, content: 'Read result.' },
          { role: 'user', content: 'Continue with a patch.' },
          providerMessage(native, 'standard'),
          { role: 'tool_call', callId, name: 'apply_patch', inputMode: 'freeform', content: '' },
          { role: 'tool', callId, content: 'Patch result.' }
        ],
        undefined,
        'standard',
        true
      )
    ).toEqual([
      { type: 'function_call', call_id: callId, name: 'read', arguments: '{"path":"older"}' },
      { type: 'function_call_output', call_id: callId, output: 'Read result.' },
      { role: 'user', content: 'Continue with a patch.' },
      native,
      { type: 'custom_tool_call_output', call_id: callId, output: 'Patch result.' }
    ]);
  });

  it('strips obsolete encoding without changing the standard SDK model configuration', () => {
    const model = {
      ...configuration('https://api.openai.com/v1'),
      apiKey: 'fake-key',
      responsesToolNamespace: 'mar'
    };
    const standard = parseModelCatalog({ version: 1, models: [model] });
    const parsed = parseModelCatalog({
      version: 1,
      models: [{ ...model, responsesEncoding: 'LITE' }]
    });
    expect(parsed).toEqual(standard);
    expect(parsed.models[0]).not.toHaveProperty('responsesEncoding');
    expect(parsed.models[0]).toMatchObject({
      protocol: 'OPENAI_RESPONSES',
      responsesToolNamespace: 'mar'
    });
  });
  it('encodes client tools under mar while keeping hosted web_search top-level over HTTP', async () => {
    const fixture = await startHttpResponsesServer(completedEvents('http-response'));
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesToolNamespace: 'mar',
          hostedWebSearch: true,
          responsesPreviousResponseId: false
        })
      )
    );

    await collect(adapter.start(toolRequest(), new AbortController().signal));

    expect(fixture.requests).toHaveLength(1);
    const body = fixture.requests[0]!;
    expect(body).toMatchObject({
      model: 'test-model',
      stream: true,
      parallel_tool_calls: true,
      include: ['reasoning.encrypted_content', 'web_search_call.action.sources']
    });
    const tools = body.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({
      type: 'namespace',
      name: 'mar',
      description: 'Client-side agent tools.'
    });
    expect(tools[0]?.tools).toEqual([
      expect.objectContaining({
        type: 'function',
        name: 'read',
        strict: true
      }),
      {
        type: 'custom',
        name: 'apply_patch',
        description: 'Apply a patch.'
      }
    ]);
    expect(tools[1]).toEqual({ type: 'web_search' });
    expect(JSON.stringify(tools[0])).not.toContain('"type":"web_search"');
  });

  it('keeps server Tool Search in native history without dispatching a client call', async () => {
    const item = {
      type: 'tool_search_call',
      id: 'server-search-item',
      call_id: 'server-search-call',
      execution: 'server',
      status: 'completed',
      arguments: { query: 'records' }
    };
    const fixture = await startHttpResponsesServer(completedEvents('response', [item]));
    httpFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false
        })
      )
    );
    const events = await collect(
      adapter.start(
        {
          ...toolRequest([]),
          messages: [providerMessage(item, 'standard'), { role: 'user', content: 'Continue' }]
        },
        new AbortController().signal
      )
    );
    expect(events).toContainEqual(expect.objectContaining({ type: 'response.item', item }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'client_tool.call' }));
    expect(fixture.requests[0]!.input).toContainEqual(item);
  });

  it.each([false, true])(
    'replays native Tool Search definitions with Code Mode Only=%s',
    async (only) => {
      const searchCall = {
        type: 'tool_search_call',
        id: 'search-item',
        call_id: 'search-call',
        status: 'completed',
        execution: 'client',
        arguments: { query: 'records', limit: null }
      };
      const fixture = await startHttpResponsesServer(
        completedEvents('search-response', [searchCall])
      );
      httpFixtures.push(fixture);
      const adapter = registerAdapter(
        new OpenAiResponsesAdapter(
          configuration(fixture.baseUrl, {
            responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
            responsesToolNamespace: 'mar',
            responsesPreviousResponseId: false
          })
        )
      );
      const toolSearch = {
        name: 'tool_search',
        description: 'Search deferred tools.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, limit: { type: 'integer' } },
          required: ['query'],
          additionalProperties: false
        },
        nativeType: 'tool_search' as const
      };
      const events = await collect(
        adapter.start(toolRequest([toolSearch, ...clientTools()]), new AbortController().signal)
      );
      expect(events).toContainEqual({
        type: 'client_tool.call',
        callId: 'search-call',
        name: 'tool_search',
        arguments: { query: 'records' }
      });
      expect(events.find(({ type }) => type === 'response.item')).toHaveProperty(
        'item.arguments',
        searchCall.arguments
      );
      expect(fixture.requests[0]!.tools).toEqual([
        expect.objectContaining({ type: 'tool_search', execution: 'client' }),
        expect.objectContaining({ type: 'namespace', name: 'mar' })
      ]);

      await collect(
        adapter.start(
          {
            ...toolRequest([toolSearch, ...clientTools()]),
            messages: [
              { role: 'user', content: 'Find records.' },
              providerMessage(searchCall, 'standard'),
              projectCodeModeSearchResult(
                {
                  role: 'tool',
                  callId: 'search-call',
                  content: '{"tools":["mcp__records__read"]}',
                  toolSearchTools: [
                    {
                      name: 'mcp__records__read',
                      description: 'Read a record.',
                      ...(only ? { inputMode: 'freeform' as const } : {}),
                      inputSchema: {
                        type: 'object',
                        properties: { id: { type: 'string' } },
                        required: ['id'],
                        additionalProperties: false
                      }
                    }
                  ]
                },
                only
              )
            ]
          },
          new AbortController().signal
        )
      );
      expect(fixture.requests[1]!.input).toContainEqual({
        type: 'tool_search_output',
        call_id: 'search-call',
        status: 'completed',
        execution: 'client',
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'mcp__records__read',
            description: only
              ? 'Use tools.mcp__records__read inside run_code.\nRead a record.'
              : 'Read a record.',
            strict: true
          })
        ]
      });

      await collect(
        adapter.start(
          {
            ...toolRequest([toolSearch, ...clientTools()]),
            messages: [
              { role: 'user', content: 'Find records.' },
              providerMessage(searchCall, 'standard'),
              {
                role: 'tool',
                callId: 'search-call',
                content: '{"tools":[]}',
                toolSearchTools: []
              }
            ]
          },
          new AbortController().signal
        )
      );
      expect(fixture.requests[2]!.input).toContainEqual({
        type: 'tool_search_output',
        call_id: 'search-call',
        status: 'completed',
        execution: 'client',
        tools: []
      });
    }
  );

  it.each([3, 5])('reconciles function and freeform results after WS cursor %i', async (cursor) => {
    const functionCall = {
      type: 'function_call',
      id: 'function-item',
      call_id: 'function-call',
      name: 'read',
      arguments: '{"path":"README.md"}'
    };
    const freeformCall = {
      type: 'custom_tool_call',
      id: 'freeform-item',
      call_id: 'freeform-call',
      name: 'apply_patch',
      input: '*** Begin Patch\n*** Add File: marker.txt\n+created\n*** End Patch'
    };
    const fixture = await startResponsesWebSocketServer([], {
      responsesByRequest: [
        completedEvents('response-1', [functionCall, freeformCall]),
        completedEvents('response-2', [messageItem('response-2', 'Done')])
      ]
    });
    webSocketFixtures.push(fixture);
    const tools = clientTools();
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(
        configuration(fixture.baseUrl, {
          responsesToolNamespace: 'mar'
        })
      )
    );
    const turn = adapter.createTurnSession();

    try {
      await collect(turn.start(toolRequest(tools), new AbortController().signal));
      // Depending on round settlement, generic calls can be on either side of the cursor.
      turn.commitContinuationInput(cursor);
      await collect(
        turn.start(
          {
            ...toolRequest(tools),
            messages: [
              { role: 'user', content: 'Inspect and patch.' },
              providerMessage(functionCall, 'standard'),
              providerMessage(freeformCall, 'standard'),
              {
                role: 'tool_call',
                callId: 'function-call',
                name: 'read',
                arguments: { path: 'README.md' }
              },
              {
                role: 'tool_call',
                callId: 'freeform-call',
                name: 'apply_patch',
                arguments: freeformCall.input,
                inputMode: 'freeform'
              },
              {
                role: 'tool',
                callId: 'function-call',
                name: 'read',
                content: 'README contents'
              },
              {
                role: 'tool',
                callId: 'freeform-call',
                name: 'apply_patch',
                content: 'Patch applied.',
                inputMode: 'freeform'
              },
              { role: 'user', content: 'What changed?' }
            ]
          },
          new AbortController().signal
        )
      );

      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[0]).not.toHaveProperty('previous_response_id');
      expect(fixture.requests[1]).toMatchObject({ previous_response_id: 'response-1' });
      expect(fixture.requests[1]?.input).toEqual([
        {
          type: 'function_call_output',
          call_id: 'function-call',
          output: 'README contents'
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'freeform-call',
          output: 'Patch applied.'
        },
        { role: 'user', content: 'What changed?' }
      ]);
      expect(fixture.connections()).toBe(1);
    } finally {
      await turn.close();
    }
  });

  it('replays full history when the client tool catalog changes', async () => {
    const functionCall = {
      type: 'function_call',
      id: 'function-item',
      call_id: 'function-call',
      name: 'read',
      arguments: '{"path":"README.md"}'
    };
    const fixture = await startResponsesWebSocketServer([], {
      responsesByRequest: [
        completedEvents('response-1', [functionCall]),
        completedEvents('response-2', [messageItem('response-2', 'Changed tools')])
      ]
    });
    webSocketFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(configuration(fixture.baseUrl, { responsesToolNamespace: 'mar' }))
    );
    const turn = adapter.createTurnSession();

    try {
      await collect(turn.start(toolRequest([clientTools()[0]!]), new AbortController().signal));
      await collect(
        turn.start(
          {
            ...toolRequest([clientTools()[0]!, clientTools()[1]!]),
            messages: [
              { role: 'user', content: 'Inspect.' },
              providerMessage(functionCall, 'standard'),
              { role: 'tool', callId: functionCall.call_id, content: 'File contents' },
              { role: 'user', content: 'Now use the changed catalog.' }
            ]
          },
          new AbortController().signal
        )
      );

      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[1]).not.toHaveProperty('previous_response_id');
      expect(fixture.requests[1]?.input).toEqual([
        { role: 'developer', content: [{ type: 'input_text', text: 'Preserve task state.' }] },
        { role: 'user', content: 'Inspect.' },
        functionCall,
        { type: 'function_call_output', call_id: functionCall.call_id, output: 'File contents' },
        { role: 'user', content: 'Now use the changed catalog.' }
      ]);
      expect(fixture.requests[1]?.tools).toEqual([
        {
          type: 'namespace',
          name: 'mar',
          description: 'Client-side agent tools.',
          tools: [
            expect.objectContaining({ type: 'function', name: 'read' }),
            {
              type: 'custom',
              name: 'apply_patch',
              description: 'Apply a patch.'
            }
          ]
        }
      ]);
    } finally {
      await turn.close();
    }
  });

  it.each(['continue', 'reconnect', 'reject continuation'] as const)(
    'uses the deferred schema from the successful attempt (%s)',
    async (mode) => {
      const deferred = {
        name: 'deferred_probe',
        description: 'Look up a record.',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'integer' }, label: { type: ['string', 'null'] } },
          additionalProperties: false
        }
      };
      const item = {
        type: 'function_call',
        id: 'probe-item',
        call_id: 'probe-call',
        name: deferred.name,
        arguments: '{"limit":null,"label":null}'
      };
      const fixture = await startResponsesWebSocketServer([], {
        closeAfterRequestIndexes: mode === 'reconnect' ? [0] : [],
        responsesByRequest: [
          completedEvents('first', [messageItem('first', 'Ready')]),
          ...(mode === 'reject continuation'
            ? [[{ type: 'error', status: 400, error: { code: 'invalid_previous_response_id' } }]]
            : []),
          completedEvents('second', [item])
        ]
      });
      webSocketFixtures.push(fixture);
      const adapter = registerAdapter(new OpenAiResponsesAdapter(configuration(fixture.baseUrl)));
      const turn = adapter.createTurnSession();
      const request: ModelRequest = {
        ...toolRequest([]),
        messages: [
          { role: 'user', content: 'Find a record.' },
          { role: 'tool_call', callId: 'search', name: 'tool_search', arguments: {} },
          { role: 'tool', callId: 'search', content: 'Found', toolSearchTools: [deferred] }
        ]
      };
      try {
        const signal = new AbortController().signal;
        await collect(turn.start(request, signal));
        turn.commitContinuationInput(request.messages.length + 1);
        if (mode === 'reconnect')
          await vi.waitFor(() => expect(fixture.closedConnections()).toBe(1));
        const rebound = {
          ...deferred,
          inputSchema: {
            ...deferred.inputSchema,
            properties: { ...deferred.inputSchema.properties, limit: { type: ['integer', 'null'] } }
          }
        };
        const events = await collect(
          turn.start(
            {
              ...request,
              messages: [
                ...request.messages.slice(0, -1),
                { role: 'tool', callId: 'search', content: 'Found', toolSearchTools: [rebound] },
                providerMessage(messageItem('first', 'Ready'), 'standard'),
                { role: 'user', content: 'Look it up.' }
              ]
            },
            signal
          )
        );
        if (mode !== 'reconnect')
          expect(fixture.requests[1]).toMatchObject({
            previous_response_id: 'first',
            input: [{ role: 'user', content: 'Look it up.' }]
          });
        if (mode !== 'continue') {
          const fullReplay = fixture.requests.at(-1);
          expect(fullReplay).not.toHaveProperty('previous_response_id');
          expect(fullReplay?.input).toContainEqual(
            expect.objectContaining({ type: 'tool_search_output' })
          );
        }
        expect(events).toContainEqual({
          type: 'client_tool.call',
          callId: 'probe-call',
          name: deferred.name,
          arguments: mode === 'continue' ? { label: null } : { limit: null, label: null }
        });
      } finally {
        await turn.close();
      }
    }
  );

  it('replays full history after a WebSocket reconnect', async () => {
    const message = messageItem('response-1', 'First answer');
    const fixture = await startResponsesWebSocketServer([], {
      closeAfterRequestIndexes: [0],
      responsesByRequest: [
        completedEvents('response-1', [message]),
        completedEvents('response-2', [messageItem('response-2', 'Recovered')])
      ]
    });
    webSocketFixtures.push(fixture);
    const adapter = registerAdapter(
      new OpenAiResponsesAdapter(configuration(fixture.baseUrl, { responsesToolNamespace: 'mar' }))
    );
    const turn = adapter.createTurnSession();

    try {
      await collect(
        turn.start(
          {
            ...toolRequest(),
            messages: [{ role: 'user', content: 'First question.' }]
          },
          new AbortController().signal
        )
      );
      await vi.waitFor(() => expect(fixture.closedConnections()).toBe(1));
      await collect(
        turn.start(
          {
            ...toolRequest(),
            messages: [
              { role: 'user', content: 'First question.' },
              providerMessage(message, 'standard'),
              { role: 'user', content: 'Continue after reconnect.' }
            ]
          },
          new AbortController().signal
        )
      );

      expect(fixture.connections()).toBe(2);
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[1]).not.toHaveProperty('previous_response_id');
      expect(fixture.requests[1]?.input).toEqual([
        { role: 'developer', content: [{ type: 'input_text', text: 'Preserve task state.' }] },
        { role: 'user', content: 'First question.' },
        message,
        { role: 'user', content: 'Continue after reconnect.' }
      ]);
    } finally {
      await turn.close();
    }
  });
});

function configuration(
  baseUrl: string,
  overrides: Partial<AgentModelConfiguration> = {}
): AgentModelConfiguration {
  return {
    id: 'standard',
    name: 'Standard Responses',
    protocol: 'OPENAI_RESPONSES',
    baseUrl,
    apiKey: new SecretValue('test-key'),
    modelId: 'test-model',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4_096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    hostedWebSearch: false,
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: true,
    enabled: true,
    ...overrides
  };
}

function clientTools() {
  return [
    {
      name: 'read',
      description: 'Read a known file.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false
      }
    },
    {
      name: 'apply_patch',
      description: 'Apply a patch.',
      inputSchema: { type: 'string' },
      inputMode: 'freeform' as const
    }
  ];
}

function toolRequest(tools: ModelRequest['tools'] = clientTools()): ModelRequest {
  return {
    system: 'Preserve task state.',
    messages: [{ role: 'user', content: 'Inspect and patch.' }],
    tools,
    allowTools: true,
    toolChoice: 'auto',
    reasoningEffort: 'high'
  };
}

function providerMessage(
  item: Record<string, unknown>,
  providerModelId: string
): {
  role: 'provider';
  provider: 'OPENAI_RESPONSES';
  providerModelId: string;
  content: string;
  item: Record<string, unknown>;
} {
  return {
    role: 'provider',
    provider: 'OPENAI_RESPONSES',
    providerModelId,
    content: '',
    item
  };
}

function messageItem(responseId: string, text: string): Record<string, unknown> {
  return {
    type: 'message',
    id: `${responseId}-message`,
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text }]
  };
}

function completedEvents(
  responseId: string,
  outputItems: readonly Record<string, unknown>[] = []
): unknown[] {
  return [
    { type: 'response.created', response: { id: responseId } },
    ...outputItems.map((item) => ({ type: 'response.output_item.done', item })),
    {
      type: 'response.completed',
      response: {
        id: responseId,
        output: outputItems,
        usage: {
          input_tokens: 20,
          output_tokens: 5,
          input_tokens_details: { cached_tokens: 0 }
        }
      }
    }
  ];
}

function registerAdapter(adapter: OpenAiResponsesAdapter): OpenAiResponsesAdapter {
  adapters.push(adapter);
  return adapter;
}

async function collect(source: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

async function startHttpResponsesServer(events: readonly unknown[]): Promise<HttpFixture> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('HTTP fixture unavailable');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

async function closeServer(server: { close(callback: (error?: Error) => void): void }) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
