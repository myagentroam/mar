import { expect, it } from 'vitest';
import { normalizeClaudeTool } from '../../src/runner/claude/tool-normalizer.js';
import {
  codexOfficialItems,
  codexLiveConversationItem
} from '../../src/runner/codex/conversation-parser.js';
import { normalizeCodexTool } from '../../src/runner/codex/tool-normalizer.js';
import { normalizeOpenCodeTool } from '../../src/runner/opencode/tool-normalizer.js';
import { fileDeliverySchema } from '@myagentroam/protocol';

it('accepts finished formats, not code, Markdown or path escapes', () => {
  for (const path of [
    'page.htm',
    'page.HTML',
    'file.docx',
    'file.xlsx',
    'file.pptx',
    'a.pdf',
    'a.png',
    'a.mp3',
    'a.webm'
  ])
    expect(fileDeliverySchema.safeParse({ path }).success).toBe(true);
  for (const path of [
    'a.md',
    'a.markdown',
    'page.ts',
    'a.json',
    'a.zip',
    '../a.pdf',
    'https://site/a.html',
    'foo/../a.pdf'
  ])
    expect(fileDeliverySchema.safeParse({ path }).success).toBe(false);
});
it('restores the same delivery from native MCP receipts only', () => {
  const delivered = { path: 'slides.pptx', title: 'Slides' };
  const text = JSON.stringify({ delivered });
  const expected = { kind: 'EXTENSION', name: 'file_delivery', data: delivered };
  const codex = {
    id: 'tool',
    type: 'mcpToolCall',
    server: 'mar',
    tool: 'deliver',
    status: 'completed',
    result: { content: [{ type: 'text', text }] }
  };
  for (const item of [
    codexLiveConversationItem(codex, true),
    normalizeCodexTool({ name: 'mcp__mar__deliver', outputSummary: text }),
    normalizeClaudeTool('mcp__mar__deliver', {}, text, false, false),
    normalizeOpenCodeTool('mar_deliver', { status: 'completed', output: text })
  ])
    expect(item?.payload).toMatchObject({ toolPresentation: expected });
  for (const item of [
    codexLiveConversationItem({ ...codex, server: 'other' }, true),
    normalizeClaudeTool('mcp__mar__deliver', {}, text, true, false),
    normalizeOpenCodeTool('shell', { status: 'completed', output: text })
  ])
    expect(item?.payload).not.toHaveProperty('toolPresentation', expected);
});

it('pairs Codex output with its own delivery call in either history order', () => {
  const delivered = { path: 'slides.pptx' };
  const call = {
    type: 'function_call',
    call_id: 'a',
    name: 'mcp__mar__deliver',
    arguments: JSON.stringify(delivered)
  };
  const result = {
    type: 'function_call_output',
    call_id: 'a',
    output: JSON.stringify({ delivered })
  };
  const project = (values: unknown[]) =>
    codexOfficialItems({ id: 'session' } as never, 'turn', values, 0, 1, 2);
  for (const pair of [
    [call, result],
    [result, call]
  ])
    expect(project(pair)).toMatchObject([
      { payload: { toolPresentation: { name: 'file_delivery', data: delivered } } }
    ]);
  for (const pair of [
    [{ ...call, name: 'other' }, result],
    [call, { ...result, status: 'failed' }],
    [call, { ...result, error: { message: 'not delivered' } }],
    [{ ...call, status: 'failed' }, result],
    [call, { ...result, call_id: 'b' }]
  ])
    for (const item of project(pair)) expect(item.payload).not.toHaveProperty('toolPresentation');
});
it('does not treat truncated receipts as final files', () => {
  const text = JSON.stringify({ delivered: { path: 'report.pdf' } });
  for (const item of [
    normalizeClaudeTool('mcp__mar__deliver', {}, text, false, true),
    normalizeCodexTool({ name: 'mcp__mar__deliver', outputSummary: text, outputTruncated: true })
  ])
    expect(item.payload).not.toHaveProperty('toolPresentation');
});

it('ignores unsuccessful native calls even when they contain a valid-looking result', () => {
  const output = JSON.stringify({ delivered: { path: 'sales.html' } });
  const call = {
    id: 'm',
    type: 'mcpToolCall',
    server: 'mar',
    tool: 'deliver',
    result: { content: [{ type: 'text', text: output }] }
  };
  const dynamic = { type: 'dynamicToolCall', id: 'd', name: 'mcp__mar__deliver', output };
  for (const state of [
    { status: 'failed' },
    { status: 'inProgress' },
    { error: { message: 'failed' } }
  ]) {
    const raw = { ...dynamic, ...state };
    expect(codexLiveConversationItem(raw, true)?.payload).not.toHaveProperty('toolPresentation');
    expect(
      codexOfficialItems({ id: 'session' } as never, 'turn', [raw], 0, 1, 2)[0]?.payload
    ).not.toHaveProperty('toolPresentation');
  }
  const history = (status: string) =>
    codexOfficialItems({ id: 'session' } as never, 'turn', [{ ...call, status }], 0, 1, 2)[0]
      ?.payload;
  expect(history('completed')).toHaveProperty('toolPresentation.name', 'file_delivery');
  for (const status of ['failed', 'inProgress', 'interrupted', 'declined']) {
    expect(history(status)).not.toHaveProperty('toolPresentation');
    expect(codexLiveConversationItem({ ...call, status }, false)?.payload).not.toHaveProperty(
      'toolPresentation'
    );
  }
  expect(
    normalizeOpenCodeTool('mar_deliver', {
      status: 'completed',
      output,
      metadata: { truncated: true }
    }).payload
  ).not.toHaveProperty('toolPresentation');
});
