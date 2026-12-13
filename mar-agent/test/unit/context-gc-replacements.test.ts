import { describe, expect, it } from 'vitest';
import {
  contextGcCodeModeInputReplacement,
  contextGcCodeModeOutputReplacement,
  contextGcExecInputReplacement,
  contextGcExecOutputReplacement,
  contextGcStaleReadReplacement,
  contextGcToolOutputReplacement,
  contextGcWebOutputReplacement,
  hasGenericContextGcPreview,
  matchesContextGcExecOutputReplacement,
  normalizeContextGcExecResult,
  type ContextGcExecResult
} from '../../src/session/context-gc-replacements.js';
import {
  contextGcSubagentOutputReplacement,
  type ContextGcSubagentSnapshot
} from '../../src/session/context-gc-subagent.js';

const text = 'preview <message> & "quoted"';
const exec: ContextGcExecResult = {
  source: 'STRUCTURED',
  status: 'completed',
  exitCode: null,
  truncated: false,
  stdoutBytes: Buffer.byteLength(text),
  stderrBytes: 0,
  stdoutDroppedBytes: 0,
  stderrDroppedBytes: 0,
  stdout: text,
  stderr: ''
};

describe('context GC structured records and message placeholders', () => {
  it('keeps replacement wording independent of the protection policy', () => {
    const input = {
      code: 'await tools.exec({ command: "test" });',
      inputMode: 'freeform' as const
    };
    for (const summary of [
      contextGcCodeModeInputReplacement(input),
      contextGcCodeModeOutputReplacement(text, false),
      contextGcWebOutputReplacement('web_fetch', text, false),
      contextGcToolOutputReplacement('extension', text, false)
    ])
      expect(summary).toContain('after the protection period.');
  });

  it('keeps generic output and values intact through 1,024 Unicode characters', () => {
    const original = '😀'.repeat(1024);
    expect(hasGenericContextGcPreview(original)).toBe(false);
    expect(hasGenericContextGcPreview(original + '界')).toBe(true);
  });

  it('keeps the same 512 Unicode characters at each end of standard output previews', () => {
    const original = '😀'.repeat(512) + 'MIDDLE' + '界'.repeat(512);
    const expected = '😀'.repeat(512) + '\n...[context GC omitted middle]...\n' + '界'.repeat(512);
    for (const rendered of [
      contextGcToolOutputReplacement('extension', original, false),
      contextGcCodeModeOutputReplacement(original, false),
      contextGcWebOutputReplacement('web_fetch', original, false)
    ]) {
      const value = JSON.parse(rendered);
      expect(value.preview).toBe(expected);
      expect(value.previewComplete).toBe(false);
    }
    const bytes = Buffer.byteLength(original);
    expect(
      JSON.parse(
        contextGcExecOutputReplacement({
          ...exec,
          stdout: original,
          stderr: original,
          stdoutBytes: bytes,
          stderrBytes: bytes
        })
      )
    ).toMatchObject({ stdoutPreview: expected, stderrPreview: expected });
  });

  it('never marks an already truncated result complete even when its visible text fits', () => {
    for (const rendered of [
      contextGcToolOutputReplacement('extension', text, true),
      contextGcCodeModeOutputReplacement(text, true),
      contextGcWebOutputReplacement('web_fetch', text, true)
    ]) {
      expect(JSON.parse(rendered)).toMatchObject({
        truncated: true,
        preview: text,
        previewComplete: false
      });
    }
  });

  it('constructs the current stale-read format without consulting a format selector', () => {
    const input = {
      path: 'src/a.ts',
      content: text,
      evidenceSequence: 17,
      supersededByCallId: 'patch',
      operation: 'modified' as const
    };
    Object.defineProperty(input, 'formatVersion', {
      get() {
        throw new Error('Replacement generation must not select an obsolete format.');
      }
    });
    const value = contextGcStaleReadReplacement(input);
    expect(value).toContain('formatVersion="2"');
    expect(value).not.toContain('Sha256');
  });

  it.each([
    { name: 'Code Mode', render: () => contextGcCodeModeOutputReplacement(text, false) },
    { name: 'Web', render: () => contextGcWebOutputReplacement('web_fetch', text, false) }
  ])('keeps the complete $name replacement as JSON without escaping its preview', ({ render }) => {
    const value = JSON.parse(render());
    expect(value).toMatchObject({
      originalBytes: Buffer.byteLength(text),
      preview: text,
      previewComplete: true,
      contextGc: expect.any(String)
    });
  });

  it('preserves every original exec input field without synthesizing metadata or defaults', () => {
    const input = { command: text, cwd: '/workspace', yieldMs: 12, login: false };
    const value = contextGcExecInputReplacement(input);
    expect(value).toEqual(input);
  });

  it.each([
    {
      tool: 'exec',
      input: { command: 'head-<&\r\n' + 'x'.repeat(2_000) + '-tail>', login: false }
    },
    {
      tool: 'exec_wait',
      input: { processId: 'p_123456789012', action: 'write', data: 'x'.repeat(2_000), yieldMs: 0 }
    }
  ])(
    'reclaims $tool text inside its original field without mutating the source',
    ({ tool, input }) => {
      const original = structuredClone(input);
      const value = contextGcExecInputReplacement(input, tool) as Record<string, unknown>;
      const key = 'command' in input ? 'command' : 'data';
      expect(Object.keys(value).sort()).toEqual(Object.keys(input).sort());
      expect(value[key]).toEqual(
        expect.stringContaining('<mar_context_gc kind="terminal_exec_input"')
      );
      expect(value[key]).toEqual(expect.stringContaining('not executable'));
      if (key === 'command') {
        expect(value[key]).toContain('<command_preview>head-&lt;&amp;\r\n');
        expect(value[key]).toContain('-tail&gt;</command_preview>');
        expect(value[key]).not.toContain('x'.repeat(257));
      } else {
        expect(value[key]).not.toContain('command_preview');
        expect(value[key]).not.toContain('x'.repeat(100));
      }
      for (const field of Object.keys(original))
        if (field !== key) expect(value[field]).toEqual(original[field as keyof typeof original]);
      expect(input).toEqual(original);
    }
  );

  it('keeps 256 Unicode characters at each end across command lines', () => {
    const head = 'set -eu\n' + '😀'.repeat(248);
    const tail = '界'.repeat(251) + '\ndone';
    const input = { command: head + 'script body '.repeat(100) + tail };
    const retained = contextGcExecInputReplacement(input) as typeof input;
    expect(retained.command).toContain(
      `<command_preview>${head}\n...[context GC omitted middle]...\n${tail}</command_preview>`
    );
    expect(retained.command).not.toContain('script body');
  });

  it('keeps short command and stdin fields intact and never previews long stdin', () => {
    const text = '😀'.repeat(512);
    expect(contextGcExecInputReplacement({ command: text })).toEqual({ command: text });
    expect(contextGcExecInputReplacement({ data: text }, 'exec_wait')).toEqual({ data: text });
    expect(contextGcExecInputReplacement({ data: text + 'x' }, 'exec_wait')).toMatchObject({
      data: expect.stringContaining('terminal_exec_input')
    });
  });

  it('keeps commands when the escaped preview and placeholder would cost more', () => {
    const { command: placeholder } = contextGcExecInputReplacement({
      command: 'x'.repeat(2_000)
    }) as { command: string };
    for (const command of ['x'.repeat(513), 'x'.repeat(placeholder.length), '&'.repeat(2_000)]) {
      expect(contextGcExecInputReplacement({ command })).toEqual({ command });
    }
  });

  it('does not add an action to an exec_wait poll or change malformed input shape', () => {
    const input = { processId: 'p_123456789012', yieldMs: 0 };
    expect(contextGcExecInputReplacement(input, 'exec_wait')).toEqual(input);
    for (const malformed of ['opaque input', null, 17, ['command']])
      expect(contextGcExecInputReplacement(malformed)).toEqual(malformed);
  });

  it('preserves null exit codes and exec evidence in current JSON', () => {
    const value = JSON.parse(contextGcExecOutputReplacement(exec));
    expect(value).toMatchObject({
      status: 'completed',
      exitCode: null,
      stdoutBytes: Buffer.byteLength(text),
      stdoutPreview: text,
      stderrPreview: '',
      contextGc: expect.any(String)
    });
    expect(value.contextGcFormatVersion).toBe(3);
    expect(value).not.toHaveProperty('stdoutSha256');
    expect(value).not.toHaveProperty('stderrSha256');
    expect(value).not.toHaveProperty('waitOutcome');
    expect(value).not.toHaveProperty('reason');
    expect(value).not.toHaveProperty('cached');
  });

  it.each([true, false, 'true'])('keeps only an explicit cached replay marker: %j', (cached) => {
    const data = { ...exec, cached, waitOutcome: 'completion' };
    const normalized = normalizeContextGcExecResult(JSON.stringify(data), undefined)!;
    const value = JSON.parse(contextGcExecOutputReplacement(normalized));
    if (cached === true) expect(value).toHaveProperty('cached', true);
    else expect(value).not.toHaveProperty('cached');
    expect(value).not.toHaveProperty('waitOutcome');
  });

  it('still validates a previous wait-only replacement for a cached Host result', () => {
    const result = normalizeContextGcExecResult(
      JSON.stringify({ ...exec, cached: true, waitOutcome: 'interrupted', reason: 'superseded' }),
      undefined
    )!;
    const current = contextGcExecOutputReplacement(result);
    const { cached, ...previous } = JSON.parse(current);
    expect(cached).toBe(true);
    expect(previous).toMatchObject({ waitOutcome: 'interrupted', reason: 'superseded' });
    const waitOnly = { ...previous, contextGcFormatVersion: 4 };
    expect(matchesContextGcExecOutputReplacement(result, current)).toBe(true);
    expect(matchesContextGcExecOutputReplacement(result, JSON.stringify(waitOnly))).toBe(true);
    expect(
      matchesContextGcExecOutputReplacement(
        result,
        JSON.stringify({ ...waitOnly, reason: 'steer' })
      )
    ).toBe(false);
  });

  it.each([
    { waitOutcome: 'timeout' },
    { waitOutcome: 'interrupted', reason: 'steer' },
    { waitOutcome: 'interrupted', reason: 'superseded' },
    { waitOutcome: 'interrupted' }
  ])(
    'retains recorded exceptional waiting metadata without changing process status: %j',
    (wait) => {
      const data = { ...exec, status: 'running', ...wait };
      const normalized = normalizeContextGcExecResult(JSON.stringify(data), undefined)!;
      const value = JSON.parse(contextGcExecOutputReplacement(normalized));
      expect(value).toMatchObject({ status: 'running', exitCode: null, ...wait });
      if (!('reason' in wait)) expect(value).not.toHaveProperty('reason');
    }
  );

  it('keeps a model-truncated exec replacement as a complete JSON record', () => {
    const value = JSON.parse(
      contextGcExecOutputReplacement({
        source: 'MODEL_CONTEXT_TRUNCATED',
        status: 'completed',
        exitCode: 0,
        truncated: true,
        stdoutBytes: 100,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0,
        modelContextContent: text
      })
    );
    expect(value).toMatchObject({
      modelContextTruncated: true,
      modelContextBytes: Buffer.byteLength(text),
      modelContextPreview: text,
      contextGcFormatVersion: 3
    });
  });

  it('uses only recorded wait facts when the truncated model result cannot be parsed', () => {
    const value = normalizeContextGcExecResult('truncated JSON', {
      type: 'tool.completed',
      toolName: 'exec_wait',
      truncated: true,
      data: { ...exec, waitOutcome: 'interrupted', reason: 'steer' }
    });
    expect(JSON.parse(contextGcExecOutputReplacement(value!))).toMatchObject({
      status: 'completed',
      waitOutcome: 'interrupted',
      reason: 'steer',
      modelContextTruncated: true,
      contextGcFormatVersion: 4
    });
  });

  it('retains the cached replay marker from a truncated exec_wait result', () => {
    const value = normalizeContextGcExecResult('truncated JSON', {
      type: 'tool.completed',
      toolName: 'exec_wait',
      truncated: true,
      data: { ...exec, cached: true, waitOutcome: 'completion' }
    });
    const replacement = JSON.parse(contextGcExecOutputReplacement(value!));
    expect(replacement).toMatchObject({
      status: 'completed',
      cached: true,
      modelContextTruncated: true
    });
    expect(replacement).not.toHaveProperty('waitOutcome');
  });

  it('keeps nested Subagent receipt fields in current JSON', () => {
    const source: ContextGcSubagentSnapshot = {
      agentId: 'child',
      description: text,
      status: 'running',
      latestMessage: {
        itemId: 'message',
        turnId: 'turn',
        phase: 'commentary',
        text,
        timestamp: '2026-10-18T00:00:00.000Z',
        truncated: false
      },
      latestActivity: {
        kind: 'tool',
        toolName: 'read',
        status: 'completed',
        timestamp: '2026-10-18T00:00:01.000Z'
      }
    };
    const value = JSON.parse(
      contextGcSubagentOutputReplacement({
        sourceContent: JSON.stringify(source),
        source,
        terminal: { ...source, status: 'completed', turnId: 'turn' }
      })
    );
    expect(value).toMatchObject({
      agentId: 'child',
      description: text,
      status: 'running',
      latestMessage: { textBytes: Buffer.byteLength(text), truncated: false },
      latestActivity: source.latestActivity,
      contextGc: { kind: 'superseded_subagent_snapshot', terminalStatus: 'completed' }
    });
    expect(value.contextGc.formatVersion).toBe(2);
    expect(value.contextGc).not.toHaveProperty('originalSha256');
    expect(value.latestMessage).not.toHaveProperty('textSha256');
    expect(value.latestMessage).not.toHaveProperty('text');
  });

  it('retains escaped mar_ placeholders in free-text inputs, not in structured metadata', () => {
    const value = contextGcCodeModeInputReplacement(
      { inputMode: 'json', code: 'observe.text("done");' },
      [{ command: text }]
    );
    expect(value).toMatchObject({
      code: expect.stringContaining('<mar_context_gc kind="completed_code_mode_input"')
    });
    expect((value as { code: string }).code).toContain('&lt;message&gt; &amp;');
  });
});
