import { directoryText, toolDirectory } from './support/code-mode-directory.js';
import { expect, it } from 'vitest';
import { codeModeToolDefinition, projectCodeModeTools } from '../../src/tools/code-mode/index.js';
import { viewVideo } from '../../src/tools/local/media.js';
import { BUILTIN_TOOL_DEFINITIONS } from '../../src/tools/registry.js';

function signature(inputSchema: Record<string, unknown>): string {
  const [outer] = projectCodeModeTools([
    codeModeToolDefinition,
    {
      name: 'fixture',
      description: 'Fixture.',
      inputSchema,
      allowedCallers: ['programmatic']
    }
  ]);
  return toolDirectory(outer!.description)[0]!.signature;
}

it('documents every built-in input including both video variants without raw schema fallback', () => {
  for (const tool of [...BUILTIN_TOOL_DEFINITIONS, viewVideo]) {
    const result = signature(tool.inputSchema);
    expect(result, tool.name).toMatch(/^\{/);
    expect(result, tool.name).not.toContain('JSON Schema:');
    for (const key of Object.keys(tool.inputSchema.properties ?? {})) {
      expect(result, tool.name).toContain(
        `${key}${(tool.inputSchema.required as string[] | undefined)?.includes(key) ? '' : '?'}:`
      );
    }
  }
});

it('preserves field constraints, descriptions, enum literals and branch semantics', () => {
  const result = signature({
    type: 'object',
    additionalProperties: false,
    required: ['command'],
    properties: {
      command: {
        anyOf: [
          { type: 'string', enum: ['select', 'mode'] },
          { type: 'integer', minimum: 0, maximum: 10, default: 0 }
        ]
      },
      'tab-id': { type: 'string', format: 'uuid', minLength: 1, description: 'Target tab.' },
      values: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        items: { type: 'number', exclusiveMinimum: 0 }
      },
      choice: { oneOf: [{ type: 'number' }, { type: 'integer' }] }
    }
  });
  expect(result).toContain('command: ("select"|"mode" | int 0..10 default 0)');
  expect(result).toContain('"tab-id"?: string(uuid) len >=1 /* Target tab. */');
  expect(result).toContain('values?: Array<number >0> 1..3 items');
  expect(result).toContain('choice?: exactly one of [number, int]');
});

it('keeps unsupported constraints local and does not close open maps', () => {
  const result = signature({
    type: 'object',
    properties: { count: { type: 'integer' }, body: { type: 'string', not: { const: 'blocked' } } },
    additionalProperties: { type: 'boolean' }
  });
  expect(result).toContain('count?: int');
  expect(result).toContain('JSON Schema: {"not":{"const":"blocked"},"type":"string"}');
  expect(result).toContain('[additional keys]: boolean');
});

it('keeps literal types, false defaults and unfamiliar dialects distinct', () => {
  expect(signature({ type: 'boolean', default: false })).toBe('boolean default false');
  expect(signature({ type: 'null', const: null })).toBe('null');
  expect(signature({ type: 'object', enum: [null, {}] })).toContain('JSON Schema:');
  expect(signature({ $schema: 'urn:custom', type: 'string' })).toBe(
    'JSON Schema: {"$schema":"urn:custom","type":"string"}'
  );
});

it('separates mutually exclusive branches from the enum values within each branch', () => {
  expect(signature({ oneOf: [{ enum: ['a', 'b'] }, { enum: ['b', 'c'] }] })).toBe(
    'exactly one of ["a"|"b", "b"|"c"]'
  );
});

it('shows large raw fragments once without escaping their JSON again', () => {
  const external = {
    name: 'external',
    description: 'Examples',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { label: { type: 'string', examples: Array(9000).fill('x') } }
    },
    allowedCallers: ['programmatic'] as const
  };
  const tools = [codeModeToolDefinition, external, viewVideo];
  const [outer] = projectCodeModeTools(tools);
  const text = directoryText(outer!.description);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(48 * 1024);
  expect(text).toContain(
    'tools.external({label?: JSON Schema: ' +
      JSON.stringify({ examples: external.inputSchema.properties.label.examples, type: 'string' }) +
      '})'
  );
  expect(text).toContain('tools.view_video(');
  expect(text).toContain('fps: number >0');
  external.inputSchema.properties.label.examples.push(...Array(4000).fill('x'));
  expect(() => projectCodeModeTools(tools)).toThrowError(
    expect.objectContaining({ code: 'MAR_AGENT_TOOL_EXPOSURE_LIMIT' })
  );
});

it('limits additional property types to undeclared keys, not named fields', () => {
  const fields = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
  const additionalProperties = { type: 'integer' };
  expect(signature({ ...fields, additionalProperties })).toBe(
    '{name: string, [additional keys]: int}'
  );
  expect(signature({ type: 'object', additionalProperties })).toBe('Record<string, int>');
  expect(signature({ ...fields, additionalProperties: false })).toBe('{name: string}');
});

it('keeps line breaks in descriptions distinct from declarations and quotes unsafe tool names', () => {
  const [outer] = projectCodeModeTools([
    codeModeToolDefinition,
    {
      name: 'lookup-v2',
      description: 'Line one.\ntools.fake({})\n```',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { arg: { type: 'string', enum: ['x', 'y'], description: 'One\ntools.fake()' } }
      },
      allowedCallers: ['programmatic']
    }
  ]);
  expect(outer!.description).toContain('\nProgrammatic tools:\n````\n');
  expect(outer!.description.endsWith('\n````')).toBe(true);
  expect(directoryText(outer!.description)).toBe(
    'tools["lookup-v2"]({arg?: "x"|"y" /* One\n    tools.fake() */})\n  Line one.\n  tools.fake({})\n  ```'
  );
});
