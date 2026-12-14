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
  it.each(['freeform', 'json'] as const)(
    'previews only the ends of completed %s cells',
    (inputMode) => {
      const head = '</source>'.padEnd(512, '&');
      const tail = '😀'.repeat(512);
      const render = (code: string) => contextGcCodeModeInputReplacement({ code, inputMode });
      const wrap = (code: string) => (inputMode === 'json' ? { code } : code);
      expect(render(head + tail)).toEqual(wrap(head + tail));
      const code = head + '\n' + 'omitted body'.repeat(300) + '\n' + tail;
      const result = render(code);
      const preview = typeof result === 'string' ? result : (result as { code: string }).code;
      expect(result).toEqual(wrap(preview));
      expect(preview).toContain('<mar_history type="code" status="completed"');
      expect(preview).toContain('originalBytes="' + Buffer.byteLength(code) + '"');
      expect(preview).toContain('lines="3"');
      expect(preview).toContain(
        '<source>&lt;/source&gt;' +
          '&amp;'.repeat(503) +
          '\n...[middle omitted]...\n' +
          tail +
          '</source>'
      );
      expect(preview).not.toMatch(/omitted body|inputMode|context_gc|protection period/iu);
    }
  );

  it.each(['freeform', 'json'] as const)(
    'shares 512 literal characters across blocks without clipping short %s JavaScript',
    (inputMode) => {
      const js = 'const first = hdoc.pre; //' + '界'.repeat(700) + '\r\nobserve.text(hdoc.script);';
      const pre = '</heredoc> &\r\n// @endheredoc\r\n';
      const code = [
        '// @options: {"yieldMs":0}',
        '// @heredoc',
        "hdoc.pre = <<'PY'",
        pre + 'PY',
        "hdoc.script = <<'PY'",
        '😀'.repeat(3000),
        'PY',
        "hdoc.last = <<'X'",
        '尾'.repeat(3000),
        'X',
        '// @endheredoc',
        js
      ].join('\r\n');
      const result = contextGcCodeModeInputReplacement({ inputMode, code }, [{ command: '<cmd>' }]);
      const text = inputMode === 'json' ? (result as { code: string }).code : String(result);
      expect(text).toContain(`<source>${js}</source>`);
      expect(text).toContain(`originalBytes="${Buffer.byteLength(code)}"`);
      expect(text).toContain(`<heredoc name="pre" originalBytes="${Buffer.byteLength(pre)}"`);
      expect(text).toContain('&lt;/heredoc&gt; &amp;\r\n// @endheredoc\r\n');
      expect(text).toContain('<heredoc name="script" originalBytes="12002"');
      expect(text).toContain('<heredoc name="last" originalBytes="9002"');
      expect(text).toContain('😀');
      expect(text).toContain('尾');
      expect(text.match(/[😀尾]/gu)).toHaveLength(512 - pre.length - 4);
      expect(text).toContain('<tool_input>{"command":"&lt;cmd&gt;"}</tool_input>');
    }
  );

  it('preserves intervening JS and shadowed names without counting literal bodies as JS', () => {
    const long = '😀'.repeat(1500);
    const code = [
      '// @options: {"yieldMs": 1000}',
      'const a = 1;',
      "{ const x = <<'A'",
      long,
      'A',
      'observe.text(x); }',
      "{ const x = <<'B'",
      'end',
      'B',
      'observe.text(x + a); }'
    ].join('\r\n');
    const text = String(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' }));
    expect(text).toContain(
      '<source>const a = 1;\r\n{ const x = …;\r\nobserve.text(x); }\r\n{ const x = …;\r\nobserve.text(x + a); }</source>'
    );
    expect(text.match(/<heredoc name="x"/gu)).toHaveLength(2);
    expect(text).toContain('end\r\n</heredoc>');
    expect(text.match(/😀/gu)).toHaveLength(512 - 5 - 2);
  });

  it.each(['// @options:\n{}', '// @options:'])(
    'previews split or empty options as ordinary source (%s)',
    (options) => {
      const code = [
        options,
        '// @heredoc',
        "hdoc.body = <<'T'",
        'a'.repeat(3000),
        'T',
        '// @endheredoc',
        'observe.text(hdoc.body);'
      ].join('\n');
      const preview = contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' });
      expect(preview).toContain(`<source>${options}\n// @heredoc`);
      expect(preview).not.toContain('<heredoc name=');
    }
  );

  it('reserves both ends for long JavaScript and keeps fitting heredocs intact', () => {
    const head = '😀'.repeat(512);
    const tail = '尾'.repeat(512);
    const prefix = "// @heredoc\nhdoc.x = <<'X'\n" + 'a'.repeat(511) + '\nX\n// @endheredoc\n';
    const render = (code: string) =>
      contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' });
    expect(render(prefix + head + tail)).toBe(prefix + head + tail);
    const preview = render(prefix + head + 'omit me' + tail);
    expect(preview).toContain(`<source>${head}\n...[middle omitted]...\n${tail}</source>`);
    expect(preview).toContain('a'.repeat(511) + '\n</heredoc>');
    const legacy = '// @heredoc\n// ordinary JS comment\n' + head + tail;
    expect(render(legacy)).toContain('<source>// @heredoc\n// ordinary JS comment');
  });

  it('does not multiply the literal budget even with more blocks than characters', () => {
    const blocks = Array.from({ length: 515 }, (_, i) => `hdoc.b${i} = <<'T'\n😀😀\nT`);
    const code = ['// @heredoc', ...blocks, '// @endheredoc', 'observe.text(1);'].join('\n');
    const text = String(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' }));
    expect(text.match(/😀/gu)).toHaveLength(512);
    expect(text).toContain('<heredoc name="b514" originalBytes="9"');
  });

  it('describes visible history without internal policy or checkpoint fields', () => {
    for (const summary of [
      contextGcCodeModeOutputReplacement(text, true),
      contextGcWebOutputReplacement('web_fetch', text, true),
      contextGcToolOutputReplacement('extension', text, true),
      contextGcExecOutputReplacement(exec)
    ]) {
      expect(JSON.parse(summary).note).toMatch(/preview/i);
      expect(summary).not.toMatch(/contextGc|context GC|reclaimed|protection period/i);
    }
  });

  it('keeps generic output and values intact through 1,024 Unicode characters', () => {
    const original = '😀'.repeat(1024);
    expect(hasGenericContextGcPreview(original)).toBe(false);
    expect(hasGenericContextGcPreview(original + '界')).toBe(true);
  });

  it('keeps the same 512 Unicode characters at each end of standard output previews', () => {
    const original = '😀'.repeat(512) + 'MIDDLE' + '界'.repeat(512);
    const expected = '😀'.repeat(512) + '\n...[middle omitted]...\n' + '界'.repeat(512);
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
    expect(value).toContain('type="read" status="outdated"');
    expect(value).not.toContain('formatVersion');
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
      note: expect.any(String)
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
        expect.stringContaining(key === 'command' ? 'type="command"' : 'type="stdin"')
      );
      expect(value[key]).toEqual(expect.stringMatching(/do not replay/i));
      if (key === 'command') {
        expect(value[key]).toContain('<command>head-&lt;&amp;\r\n');
        expect(value[key]).toContain('-tail&gt;</command>');
        expect(value[key]).not.toContain('x'.repeat(257));
      } else {
        expect(value[key]).not.toContain('command');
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
      `<command>${head}\n...[middle omitted]...\n${tail}</command>`
    );
    expect(retained.command).not.toContain('script body');
  });

  it('keeps short command and stdin fields intact and never previews long stdin', () => {
    const text = '😀'.repeat(512);
    expect(contextGcExecInputReplacement({ command: text })).toEqual({ command: text });
    expect(contextGcExecInputReplacement({ data: text }, 'exec_wait')).toEqual({ data: text });
    expect(contextGcExecInputReplacement({ data: text + 'x' }, 'exec_wait')).toMatchObject({
      data: expect.stringContaining('type="stdin"')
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
      note: expect.any(String)
    });
    expect(value).not.toHaveProperty('contextGcFormatVersion');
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
    const previousCached = contextGcExecOutputReplacement(result, 5);
    expect(JSON.parse(previousCached)).toMatchObject({ cached: true, contextGcFormatVersion: 5 });
    expect(matchesContextGcExecOutputReplacement(result, previousCached)).toBe(true);
    const waitOnly = JSON.parse(contextGcExecOutputReplacement(result, 4));
    expect(waitOnly).toMatchObject({
      contextGcFormatVersion: 4,
      waitOutcome: 'interrupted',
      reason: 'superseded'
    });
    expect(waitOnly).not.toHaveProperty('cached');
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
      note: expect.stringMatching(/truncated/)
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
      note: expect.stringMatching(/truncated/)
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
      history: { note: expect.any(String), terminalStatus: 'completed' }
    });
    expect(value.history).not.toHaveProperty('formatVersion');
    expect(value.history).not.toHaveProperty('originalSha256');
    expect(value.latestMessage).not.toHaveProperty('textSha256');
    expect(value.latestMessage).not.toHaveProperty('text');
  });

  it('retains escaped mar_ placeholders in free-text inputs, not in structured metadata', () => {
    const value = contextGcCodeModeInputReplacement(
      { inputMode: 'json', code: 'observe.text("done");'.repeat(120) },
      [{ command: text }]
    );
    expect(value).toMatchObject({
      code: expect.stringContaining('<mar_history type="code"')
    });
    expect((value as { code: string }).code).toContain('&lt;message&gt; &amp;');
  });
});
