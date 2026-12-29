import {
  boundedModelToolOutput,
  boundedToolFailureText
} from '../../src/tools/output-projection.js';
import { boundObservations } from '../../src/tools/code-mode/observations.js';
import { formatBatchReadOutput } from '../../src/tools/local/read.js';
import { describe, expect, it } from 'vitest';
import { parseReadContextOutput, formatReadContextItem } from '../../src/prompts/read-context.js';
import { projectModelRequest } from '../../src/sdk/model-input-projection.js';
import type { SessionModelMessage } from '../../src/session/model-request.js';
import type { CodeObservation } from '../../src/session/code-observation-contract.js';
import { BUILTIN_TOOL_DEFINITIONS } from '../../src/tools/registry.js';
import { boundedExecText } from '../../src/session/tool-result-projection.js';
import { historyResultText } from '../../src/session/history-result-projection.js';
import {
  contextGcExecOutputReplacement,
  contextGcStaleReadReplacement,
  contextGcToolOutputReplacement
} from '../../src/session/context-gc-replacements.js';
import { boundReadEvidence, replaceReadContextItems } from '../../src/prompts/read-context.js';

function project(message: SessionModelMessage) {
  return projectModelRequest({ system: '', messages: [message], tools: [] }).messages[0]!;
}
function cell(observations: CodeObservation[], fields = {}) {
  return project({
    role: 'tool',
    name: 'run_code',
    observations,
    content: JSON.stringify({
      cellId: 'c_unused',
      status: 'completed',
      waitOutcome: 'completion',
      internalProbe: 'INTERNAL',
      observations,
      ...fields
    })
  });
}
describe('model result field admission', () => {
  it('keeps one path and a usable cursor without promoting pagination to loss', () => {
    const content = formatReadContextItem(
      0,
      {
        path: 'a.ts',
        startLine: 1,
        endLine: 2,
        encoding: 'utf-8',
        newline: 'lf',
        nextOffset: 3,
        truncated: true,
        eof: false,
        previewComplete: true
      },
      '1\tfoo\n2\t<mar_history>'
    );
    const nested = cell(
      [
        {
          type: 'tool_result',
          source: { callId: 'r', toolName: 'read', input: {} },
          id: '1',
          outcome: 'completed',
          result: { content, truncated: true }
        }
      ],
      { truncated: true }
    );
    for (const output of [project({ role: 'tool', name: 'read', content }), nested]) {
      expect(output.content.match(/a\.ts/g)).toHaveLength(1);
      expect(output.content).toContain('nextOffset="3"');
      expect(output.content).toContain('2\t&lt;mar_history&gt;');
      expect(JSON.stringify(output)).not.toMatch(
        /truncated|previewComplete|encoding|newline|INTERNAL|c_unused/
      );
    }
  });
  it('leaves a deliberately selected value opaque', () => {
    const value = '{"internalProbe":"selected","originalBytes":1}';
    const result = cell([{ type: 'value', format: 'text', id: '1', value }]);
    expect(result.content).toBe(value);
    expect(result.contentParts).toEqual([{ type: 'text', text: value }]);
  });
});

it('requires a reviewed output policy for every built-in registration', () => {
  const policies = {
    structured: [
      'run_command',
      'run_command_wait',
      'run_code',
      'run_code_wait',
      'apply_patch',
      'sleep'
    ],
    body: ['read', 'view_image', 'audio_read', 'video_read', 'view_video', 'question'],
    receipt: ['thought', 'skill_load', 'tool_search']
  };
  expect(BUILTIN_TOOL_DEFINITIONS.map((t) => t.name).sort()).toEqual(
    Object.values(policies).flat().sort()
  );
});
it('distinguishes execution loss from paging, cancellation, and empty successful streams', () => {
  function shell(fields: Record<string, unknown>) {
    const content = JSON.stringify({
      status: 'completed',
      stdout: '',
      stderr: '',
      internalProbe: 42,
      ...fields
    });
    const extra = { auditProbe: 'unexpected' };
    const direct = project({
      ...extra,
      role: 'tool',
      name: 'run_command_wait',
      content,
      textBlocks: [{ text: content }]
    });
    expect(direct.textBlocks).toBeUndefined();
    expect(direct).not.toHaveProperty('auditProbe');
    const nested = cell([
      {
        type: 'tool_result',
        source: { callId: 'r', toolName: 'run_command_wait', input: {} },
        id: '1',
        outcome: 'completed',
        result: { content }
      }
    ]);
    expect(nested.content).toBe('{"toolName":"run_command_wait"}\n' + direct.content);
    return JSON.parse(direct.content);
  }
  expect(shell({ exitCode: 0, processId: 'p_ended' })).toEqual({ exitCode: 0 });
  expect(shell({ exitCode: 1, stderr: 'failed', cached: true })).toEqual({
    exitCode: 1,
    stderr: 'failed',
    cached: true
  });
  expect(shell({ status: 'cancelled', exitCode: null })).toEqual({
    status: 'cancelled',
    exitCode: null
  });
  expect(
    shell({
      exitCode: 0,
      truncated: true,
      stdoutBytes: 0,
      stderrBytes: 512,
      stderrDroppedBytes: 512
    })
  ).toEqual({ exitCode: 0, incomplete: ['stderr'] });
  const waiting = {
    status: 'running',
    processId: 'p_active',
    waitOutcome: 'interrupted',
    reason: 'steer'
  };
  expect(shell(waiting)).toEqual(waiting);
  const body = boundedExecText({ ...waiting, stdout: '<text>'.repeat(500), stderr: 'error' }, 128)!;
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(512);
  expect(body).toContain('<stderr>error</stderr>');
  expect(body).toContain('middle omitted');
  expect(JSON.parse(body.split('\n')[0]!)).toEqual({ ...waiting, fragment: true });
});
it('preserves non-default read facts and treats a literal history marker as data', () => {
  const evidence = formatReadContextItem(
    0,
    {
      path: 'file…',
      pathTruncated: true,
      startLine: 42,
      encoding: 'utf-16le',
      newline: 'crlf',
      previewComplete: false,
      nextOffset: 42
    },
    '<mar_history originalBytes="3">'
  );
  const output = project({ role: 'tool', name: 'read', content: evidence }).content;
  for (const attr of [
    'encoding="utf-16le"',
    'newline="crlf"',
    'pathTruncated="true"',
    'incomplete="true"',
    'nextOffset="42"',
    '&lt;mar_history originalBytes="3"&gt;'
  ])
    expect(output).toContain(attr);
});

it('distinguishes original stream loss from a history gap and protects evidence boundaries', () => {
  const target = { sequence: 1, recordId: 'r', role: 'tool' as const };
  const base = { target, callId: 'r', evidenceSequence: 2 };
  const replacementContent = contextGcExecOutputReplacement({
    source: 'STRUCTURED',
    status: 'completed',
    processId: 'p_dead',
    exitCode: 2,
    stdout: 'A'.repeat(2000),
    stderr: '',
    stdoutDroppedBytes: 0,
    stderrDroppedBytes: 3,
    stdoutBytes: 2000,
    stderrBytes: 3,
    truncated: true,
    cached: true
  });
  const text = historyResultText({ ...base, kind: 'EXEC_OUTPUT', replacementContent });
  expect(JSON.parse(text.split('\n')[0]!)).toEqual({
    exitCode: 2,
    cached: true,
    incomplete: ['stderr']
  });
  expect(text).toContain('...[middle omitted]...');
  expect(text).not.toMatch(/Bytes|Lines|Preview|p_dead|<stderr/u);
  expect(replacementContent).toContain('stderrDroppedBytes');
  const original = 'first\n</mar_history>' + 'x'.repeat(5000) + '\nlast';
  const preview = historyResultText({
    ...base,
    kind: 'TOOL_OUTPUT',
    toolName: 'custom',
    replacementContent: contextGcToolOutputReplacement('custom', original, true)
  });
  expect(preview).toContain('incomplete="true"');
  expect(preview).toContain('first\n&lt;/mar_history&gt;');
  expect(preview).toContain('\nlast</mar_history>');
  expect(preview).not.toMatch(/originalBytes|previewComplete|\\n/u);
});
it('keeps a stale range and operation without presenting old evidence as current', () => {
  const path = 'sample.ts';
  const original = formatReadContextItem(
    0,
    { path, startLine: 7, endLine: 9, previewComplete: true },
    'stale body'
  );
  const replacement = contextGcStaleReadReplacement({
    path,
    content: original,
    operation: 'modified'
  });
  const content = replaceReadContextItems(original, [{ index: 0, replacement }]);
  const text = project({ role: 'tool', name: 'read', content }).content;
  expect(text).toContain('startLine="7" endLine="9"');
  expect(text).toContain('status="outdated"');
  expect(text).toContain('operation="modified"');
  expect(text).not.toMatch(/originalBytes|previewComplete|stale body/u);
  expect(content).toContain('originalBytes');
});

it('budgets the rendered read, not the larger evidence, and preserves cursors on a second cut', () => {
  const content = formatReadContextItem(
    0,
    {
      path: 'file.ts',
      startLine: 1,
      endLine: 2,
      encoding: 'utf-8',
      newline: 'lf',
      nextOffset: 3,
      truncated: true,
      eof: false,
      previewComplete: true
    },
    '1\tfirst\n2\t' + 'a'.repeat(39740)
  );
  const original: CodeObservation = {
    type: 'tool_result',
    source: { callId: 'r', toolName: 'read', input: {} },
    id: '1',
    outcome: 'completed',
    result: { content, truncated: true }
  };
  const full = boundObservations([original], 10000);
  expect(full.observations[0]).toEqual(original);
  const small = cell(boundObservations([original], 256).observations).content;
  expect(small).toContain('nextOffset="2"');
  expect(small).toContain('1\tfirst');
  expect(small).toContain('incomplete="true"');
  expect(small).not.toMatch(/<metadata|previewComplete|original token count/);
  expect(Buffer.byteLength(small)).toBeLessThanOrEqual(1024);
  const oversized = formatBatchReadOutput([
    {
      path: 'long.ts',
      startLine: 1,
      content: '1\t' + 'x'.repeat(50000),
      text: 'x'.repeat(50000),
      encoding: 'utf-8',
      newline: 'lf',
      truncated: false,
      eof: true
    }
  ]);
  const text = cell(
    boundObservations([{ ...original, result: oversized }], 10000).observations
  ).content;
  expect(text).toContain('oversizedLine="1"');
  expect(text).not.toMatch(/<metadata|previewComplete|original token count/);
});
it('keeps recovery details without replaying legacy retry flags', () => {
  const facts = { error: 'MAR_AGENT_PATCH_PARTIAL', message: 'Partial', data: { failedFile: 'b' } };
  const content = JSON.stringify({ ...facts, retryable: true });
  expect(
    JSON.parse(project({ role: 'tool', name: 'apply_patch', isError: true, content }).content)
  ).toEqual(facts);
});

it('only shows the actionable permission source on a direct failure', () => {
  const content = JSON.stringify({
    error: 'MAR_AGENT_PERMISSION_ASK',
    message: 'review',
    permissionStop: {
      action: 'ask',
      reason: 'review',
      source: { toolName: 'read', executionId: 'private', sessionId: 'private', callId: 'private' }
    }
  });
  const visible = project({
    role: 'tool',
    name: 'read',
    content: boundedToolFailureText(content),
    isError: true
  });
  expect(visible.content).not.toContain('private');
  expect(JSON.parse(visible.content)).toMatchObject({
    error: 'MAR_AGENT_PERMISSION_ASK',
    permissionStop: { action: 'ask', reason: 'review', toolName: 'read' }
  });
});

it('exposes only visible lines and error facts before guest processing', () => {
  const content =
    formatReadContextItem(
      0,
      {
        path: 'src.ts',
        startLine: 1,
        endLine: 1,
        previewComplete: false,
        nextOffset: 2,
        truncated: true
      },
      '1\tfirst'
    ) +
    '\n<mar_read_error index="1" path="oops" code="BAD">\n  <message>failed</message>\n</mar_read_error>';
  const result = boundedModelToolOutput('read', content, {
    results: [
      { text: 'first\nsecret', content: '1\tfirst\n2\tsecret', internalProbe: 'secret' },
      {}
    ]
  });
  expect(result.data).toMatchObject({
    results: [
      { path: 'src.ts', text: 'first\n', nextOffset: 2, incomplete: true },
      { path: 'oops', error: { code: 'BAD', message: 'failed' } }
    ]
  });
  expect(JSON.stringify(result.data)).not.toMatch(/secret|previewComplete|internalProbe/);
  expect(result.content).toEqual(project({ role: 'tool', name: 'read', content }).content);
});

it.each([39740, 50000])(
  'preserves the visible line through the shared return boundary at %i bytes',
  (length) => {
    const text = 'x'.repeat(length);
    const data = {
      results: [
        {
          path: 'a',
          encoding: 'utf-8' as const,
          newline: 'lf' as const,
          startLine: 1,
          endLine: 1,
          content: '1\t' + text,
          text,
          eof: true,
          truncated: false
        }
      ]
    };
    const batch = formatBatchReadOutput(data.results);
    const view = boundedModelToolOutput('read', batch.content, data);
    const direct = project({
      role: 'tool',
      name: 'read',
      content: view.evidenceContent ?? view.content
    });
    const nested = cell(
      boundObservations(
        [
          {
            id: 'o',
            type: 'tool_result',
            outcome: 'completed',
            source: { toolName: 'read', input: {}, callId: 'r' },
            result: { content: view.evidenceContent ?? view.content, truncated: batch.truncated }
          }
        ],
        10000
      ).observations
    );
    expect(view.content).toBe(direct.content);
    expect(nested.content).toBe('{"toolName":"read"}\n' + direct.content);
    expect(view.content).toContain('x'.repeat(10000));
    expect(view.content).not.toContain('nextOffset="1"');
    if (length > 40000) {
      expect(view.content).toContain('oversizedLine="1"');
      expect(JSON.stringify(view.data)).not.toContain(text);
    } else expect(view.data).toMatchObject({ results: [{ text }] });
  }
);

it.each(['&', '<', '>', '界', '🌊'])(
  'keeps process fragments on raw character boundaries: %s',
  (point) => {
    const stdout = point.repeat(45000);
    const data = {
      status: 'completed',
      exitCode: 0,
      stdout,
      stderr: '',
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0,
      truncated: false
    };
    const result = boundedModelToolOutput('run_command_wait', JSON.stringify(data), data);
    const preview = (result.data as { stdout: string }).stdout;
    const pieces = preview.split('\n...[middle omitted]...\n');
    expect(pieces).toHaveLength(2);
    for (const piece of pieces) expect(piece === point.repeat(Array.from(piece).length)).toBe(true);
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(40000);
    expect(result.content).not.toContain('incremental');
  }
);
it('keeps incremental wait semantics in a clipped terminal result without exposing counters', () => {
  const data = {
    status: 'completed',
    exitCode: 1,
    stdout: 'x'.repeat(60000),
    stderr: 'failure',
    stdoutBytes: 70000,
    stderrBytes: 7,
    stdoutDroppedBytes: 0,
    stderrDroppedBytes: 0,
    truncated: false
  };
  const result = boundedModelToolOutput('run_command_wait', JSON.stringify(data), data);
  const expected = { incremental: true, fragment: true, exitCode: 1 };
  expect(JSON.parse(result.content.split('\n')[0]!)).toEqual(expected);
  expect(result.data).toMatchObject({ ...expected, stderr: 'failure' });
  expect(result.data).not.toHaveProperty('stdoutBytes');
  const nested = cell(
    boundObservations(
      [
        {
          id: 'o',
          type: 'tool_result',
          outcome: 'completed',
          source: { toolName: 'run_command_wait', input: {}, callId: 'r' },
          result: { content: result.content, data, truncated: true }
        }
      ],
      10000
    ).observations
  );
  expect(nested.content.split('\n').slice(1).join('\n')).toBe(result.content);
});

it('does not report output loss just because JSON escaping exceeded the evidence budget', () => {
  const stdout = '\n'.repeat(23000);
  const data = {
    status: 'completed',
    exitCode: 0,
    stdout,
    stderr: '',
    stdoutBytes: stdout.length,
    stderrBytes: 0,
    stdoutDroppedBytes: 0,
    stderrDroppedBytes: 0,
    truncated: false
  };
  const view = boundedModelToolOutput('run_command', JSON.stringify(data), data);
  expect(view.truncated).toBe(false);
  expect(view.data).toEqual({ exitCode: 0, stdout });
  expect(view.content).toBe('{"exitCode":0}\n<stdout>' + stdout + '</stdout>');
});

it('does not turn an oversized line into a self-referencing cursor when a sibling consumes the Cell budget', () => {
  const text = 'HEAD' + '🌊<&'.repeat(10000) + 'TAIL';
  const batch = formatBatchReadOutput([
    {
      path: 'file.ts',
      startLine: 7,
      content: '7\t' + text,
      text,
      encoding: 'utf-8',
      newline: 'lf',
      truncated: false,
      eof: true
    }
  ]);
  const bounded = boundObservations(
    [
      { type: 'value', format: 'text', value: 'other'.repeat(7400), id: 'v' },
      {
        type: 'tool_result',
        id: 'r',
        source: { toolName: 'read', callId: 'read', input: {} },
        outcome: 'completed',
        result: batch
      }
    ],
    10000
  );
  const output = cell(bounded.observations).content;
  expect(output).toContain('oversizedLine="7"');
  expect(output).not.toMatch(/nextOffset|previewComplete|�/u);
  expect(output).toContain('7\tHEAD');
  expect(output).toContain('TAIL</content>');
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(40000);
  const read = bounded.observations[1];
  if (read?.type !== 'tool_result') throw new Error('missing read evidence');
  const metadata = parseReadContextOutput(read.result.content)?.items[0]?.metadata;
  expect(metadata).toMatchObject({
    previewComplete: false,
    oversizedLine: { line: 7, bytes: Buffer.byteLength(text) }
  });
  const counts = metadata!.oversizedLine as { shownBytes: number; omittedBytes: number };
  expect(counts.shownBytes + counts.omittedBytes).toBe(Buffer.byteLength(text));
  const replay = cell(boundObservations([read], 320).observations).content;
  expect(replay).toContain('oversizedLine="7"');
  expect(replay.match(/bytes omitted from line 7/g)).toHaveLength(1);
  expect(replay).not.toMatch(/nextOffset|�/u);
  expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(1280);
});

it.each(['x'.repeat(3000), 'literal ...[middle omitted]... printed by a tool'])(
  'identifies incremental history from the original streams, never from gap text (%#)',
  (stdout) => {
    const source = {
      source: 'STRUCTURED' as const,
      status: 'completed' as const,
      exitCode: 0,
      stdout,
      stderr: '',
      stdoutBytes: Buffer.byteLength(stdout) + 300,
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0,
      truncated: false
    };
    const item = {
      kind: 'EXEC_OUTPUT' as const,
      target: { sequence: 1, recordId: 'r', role: 'tool' as const },
      callId: 'r',
      evidenceSequence: 2,
      replacementContent: contextGcExecOutputReplacement(source)
    };
    const text = historyResultText(item, JSON.stringify(source));
    expect(JSON.parse(text.split('\n')[0]!)).toEqual({ exitCode: 0, incremental: true });
    expect(text).not.toContain('stdoutBytes');
    const whole = { ...source, stdoutBytes: Buffer.byteLength(stdout) };
    const complete = historyResultText(
      { ...item, replacementContent: contextGcExecOutputReplacement(whole) },
      JSON.stringify(whole)
    );
    expect(JSON.parse(complete.split('\n')[0]!)).toEqual({ exitCode: 0 });
  }
);

describe('Read evidence evolution', () => {
  const file = (path: string, lines: string[]) => ({
    path,
    startLine: 1,
    endLine: lines.length,
    encoding: 'utf-8' as const,
    newline: 'crlf' as const,
    eof: true,
    truncated: false,
    text: lines.join('\r\n'),
    content: lines.map((line, i) => `${i + 1}\t${line}`).join('\n'),
    audit: 'PRIVATE'
  });
  function views(content: string) {
    const view = boundedModelToolOutput('read', content, undefined);
    const observation: CodeObservation = {
      type: 'tool_result',
      source: { callId: 'r', toolName: 'read', input: {} },
      id: '1',
      outcome: 'completed',
      result: { content }
    };
    return [
      view.content,
      project({ role: 'tool', name: 'read', content }).content,
      cell([observation]).content
    ];
  }
  const extend = (s: string) => s.replace('<metadata ', '<metadata extraInfo="PRIVATE" ');
  it('ignores additive metadata only when rendering, never for checkpoint validation', () => {
    const data = { results: [file('a', ['ok']), file('b', ['<metadata extraInfo="literal" />'])] };
    const { content } = formatBatchReadOutput(data.results);
    const evolved = extend(content);
    expect(parseReadContextOutput(evolved)).toBeUndefined();
    expect(views(evolved)).toEqual(views(content));
    expect(views(evolved)[0]).toContain('literal');
    expect(boundedModelToolOutput('read', evolved, data).data).toEqual(
      boundedModelToolOutput('read', content, data).data
    );
  });
  it('keeps unfamiliar evidence ineligible for GC across repeated Cell cuts', () => {
    const { content } = formatBatchReadOutput([file('a', Array(25).fill('x'.repeat(70)))]);
    let current = extend(content);
    for (const budget of [1200, 640]) {
      current = boundReadEvidence(current, budget)!;
      expect(Buffer.byteLength(current)).toBeLessThanOrEqual(budget);
      expect(parseReadContextOutput(current)).toBeUndefined();
      for (const view of views(current)) {
        expect(view).toContain('nextOffset=');
        expect(view).not.toMatch(/PRIVATE|extraInfo|previewComplete/);
      }
    }
  });
  it('never restores an omitted line through script data', () => {
    const data = { results: [file('a', [...Array(500).fill('x'.repeat(100)), 'HIDDEN'])] };
    const { content } = formatBatchReadOutput(data.results);
    expect(content).not.toContain('HIDDEN');
    const result = boundedModelToolOutput('read', extend(content), data);
    expect(result.content).toContain('nextOffset');
    expect(JSON.stringify(result.data)).toContain('\\r\\n');
    expect(JSON.stringify(result.data)).not.toMatch(/PRIVATE|HIDDEN/);
  });
  it('does not charge new metadata against the public preview or restore a different source line', () => {
    const data = { results: [file('a', ['x'.repeat(50000)])] };
    const { content } = formatBatchReadOutput(data.results);
    const evolved = extend(content);
    expect(Buffer.byteLength(evolved)).toBeGreaterThan(40000);
    const view = boundedModelToolOutput('read', evolved, data);
    expect(view.content).toBe(boundedModelToolOutput('read', content, data).content);
    const bounded = boundObservations(
      [
        {
          type: 'tool_result',
          source: { callId: 'r', toolName: 'read', input: {} },
          id: '1',
          outcome: 'completed',
          result: { content: evolved }
        }
      ],
      500
    );
    expect(cell(bounded.observations).content).toContain('oversizedLine="1"');
    const other = { results: [file('a', ['visiblePRIVATE'])] };
    const partial = formatBatchReadOutput([file('a', ['visible'])]);
    expect(
      JSON.stringify(boundedModelToolOutput('read', partial.content, other).data)
    ).not.toContain('PRIVATE');
  });
  it.each([
    '<mar_read_result index="0" path="PRIVATE">broken',
    'PRIVATE future evidence',
    '<mar_read_result index="0" path="a">\n  <content>ok</content>\n  <metadata path="a" startLine="PRIVATE" />\n</mar_read_result>'
  ])('fails closed for unrecognized evidence (%#)', (content) => {
    const data = { results: [file('a', ['PRIVATE'])] };
    for (const text of views(content)) {
      expect(text).toContain('Read result unavailable');
      expect(text).not.toContain('PRIVATE');
    }
    expect(boundedModelToolOutput('read', content, data).data).toBeUndefined();
    expect(boundedModelToolOutput('external', content, data)).toMatchObject({ content, data });
    expect(project({ role: 'tool', name: 'external', content }).content).toBe(content);
  });
});
