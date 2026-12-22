import { describe, expect, it } from 'vitest';
import {
  normalizeContextGcCodeModeInput,
  contextGcCodeModeInputReplacement,
  contextGcCodeModeOutputReplacement,
  contextGcCodeValueReplacement,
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
    'keeps raw %s code, folds strings and leaves template expressions visible',
    (inputMode) => {
      const render = (code: string) => contextGcCodeModeInputReplacement({ code, inputMode });
      const wrap = (code: string) => (inputMode === 'json' ? { code } : code);
      const prefix = '// @options: {"yieldMs":0}\r\nif (a < b && b > c) {\n';
      const value = '😀'.repeat(600);
      const code =
        prefix +
        'const x = "' +
        value +
        '";\nobserve.text(`' +
        value +
        '${state.get("key")}' +
        value +
        '`);\n}';
      const edge = '😀'.repeat(64);
      expect(render(code)).toEqual(
        wrap(
          prefix +
            'const x = "' +
            '😀'.repeat(63) +
            '[... 474 chars omitted ...]' +
            '😀'.repeat(63) +
            '";\nobserve.text(`' +
            edge +
            '[... 472 chars omitted ...]' +
            edge +
            '${state.get("key")}' +
            edge +
            '[... 472 chars omitted ...]' +
            edge +
            '`);\n}'
        )
      );
      const simple = '"' + 'a'.repeat(1022) + '"';
      expect(render(simple)).toEqual(wrap(simple));
      expect(render(simple + ';')).toEqual(
        wrap('"' + 'a'.repeat(63) + '[... 896 chars omitted ...]' + 'a'.repeat(63) + '";')
      );
    }
  );

  it('only omits whole interior data lines when both heredoc edges fit', () => {
    const head = "/* 😀 */ const csv = <<'CSV'\r\n";
    const row = '001,user001,92\r\n';
    const tail = 'CSV.trim(); // keep  two spaces\r\nobserve.text(csv);';
    const code = head + row.repeat(100) + tail;
    const result = contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' });
    expect(result).toBe(
      head + row.repeat(3) + '[... 94 lines omitted ...]\r\n' + row.repeat(3) + tail
    );
  });

  it('keeps a bounded activity separate from compacted source and permission', () => {
    const code = 'observe.text(1)';
    const input = normalizeContextGcCodeModeInput({
      activity: 'Display a number',
      code,
      permission: null
    });
    expect(input).toEqual({
      activity: 'Display a number',
      code,
      inputMode: 'json',
      permission: null
    });
    expect(normalizeContextGcCodeModeInput({ activity: '  ', code })).toEqual({
      code,
      inputMode: 'json'
    });
    expect(normalizeContextGcCodeModeInput({ activity: 'x'.repeat(300), code })?.activity).toBe(
      'x'.repeat(239) + '…'
    );
    expect(normalizeContextGcCodeModeInput({ activity: null, code, extra: true })).toBeUndefined();
  });

  it('folds raw heredocs like strings and counts original JS line breaks', () => {
    const head = "await tools.run_command({command: <<'SH'\r\n";
    const first = "<<'SH'\r\n";
    const middle = 'ls\r\n'.repeat(300) + '\u2028\u2029\r';
    const tail = '\r\nSH';
    const code =
      head +
      'x'.repeat(64 - first.length) +
      middle +
      'y'.repeat(64 - tail.length) +
      tail +
      '\r\n});';
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
      code.replace(middle, '\n[... 303 lines omitted ...]\n')
    );
  });

  it('keeps 256-character tokens and preserves non-literal source up to the final cap', () => {
    const code = 'const x="' + '😀'.repeat(254) + '"; /*' + 'x'.repeat(1000) + '*/';
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(code);
    const limit = '/*' + '😀'.repeat(1276) + '*/';
    expect(contextGcCodeModeInputReplacement({ code: limit, inputMode: 'freeform' })).toBe(limit);
    expect(contextGcCodeModeInputReplacement({ code: limit + ';', inputMode: 'freeform' })).toBe(
      '/*' + '😀'.repeat(622) + '[... 33 chars omitted ...]' + '😀'.repeat(621) + '*/;'
    );
  });

  it('includes the last permitted token and nesting level, excluding the async wrapper', () => {
    const literal = '"' + 'x'.repeat(1400) + '"';
    // 1 string + 766 separators + 256 delimiters + 1 number.
    const suffix = ';'.repeat(766) + '('.repeat(128) + '0' + ')'.repeat(128);
    const code = literal + suffix;
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
      literal.slice(0, 64) + '[... 1274 chars omitted ...]' + literal.slice(-64) + suffix
    );
    const over = code + ';';
    expect(contextGcCodeModeInputReplacement({ code: over, inputMode: 'freeform' })).toBe(
      over.slice(0, 624) + `[... ${over.length - 1248} chars omitted ...]` + over.slice(-624)
    );
  });

  it.each([
    ['parentheses', '('.repeat(129) + 'true' + ')'.repeat(129)],
    ['arrays', '['.repeat(129) + '0' + ']'.repeat(129)],
    ['template interpolation', '`${'.repeat(129) + '0' + '}`'.repeat(129)],
    ['deep but executable', '('.repeat(700) + 'true' + ')'.repeat(700)],
    ['dense source', 'x++;'.repeat(350)]
  ])('falls back without partial folds at the GC parser limit: %s', (_name, expression) => {
    const code = '"' + 'x'.repeat(2048) + '";' + expression + ';observe.text(true);';
    const expected =
      code.slice(0, 624) + `[... ${code.length - 1248} chars omitted ...]` + code.slice(-624);
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(expected);
  });

  it('does not count delimiters or program text inside data against parsing limits', () => {
    const data = '({[x++;'.repeat(500);
    const code = "const x = <<'T'\n" + data + '\nT\nobserve.text(x);';
    const left = 64 - "<<'T'\n".length;
    const right = 64 - '\nT'.length;
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
      code.replace(
        data,
        data.slice(0, left) +
          `[... ${data.length - left - right} chars omitted ...]` +
          data.slice(-right)
      )
    );
  });

  it('discards partial token ranges on parser failure and never escapes source', () => {
    const head = ('"' + 'a'.repeat(350) + '"; </source> &&').padEnd(624, 'x');
    const tail = '😀'.repeat(624);
    const code = head + '\r\n' + 'bad'.repeat(500) + '\n' + tail;
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
      head + '\n[... 2 lines omitted ...]\n' + tail
    );
  });

  it('truncates the folded source, merging intersected gaps using original counts', () => {
    const value = 'a'.repeat(1200);
    const code =
      '"' +
      value +
      '"; state.set("key", 1);' +
      ' '.repeat(520) +
      '"' +
      value +
      '";' +
      ' '.repeat(1800);
    const preview = String(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' }));
    expect(preview).toContain('state.set("key", 1);');
    expect(preview.match(/\[\.\.\. \d+ chars omitted \.\.\.\]/gu)).toHaveLength(2);
    expect([...preview].length).toBeLessThanOrEqual(1280);
    for (const reversed of [false, true]) {
      const near = ' '.repeat(552);
      const far = ' '.repeat(2000);
      const str = '"' + value + '"';
      const code = reversed ? far + str + near : near + str + far;
      const head = code.slice(0, reversed ? 624 : 616);
      const tail = code.slice(reversed ? -616 : -624);
      expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
        head + '[... 2514 chars omitted ...]' + tail
      );
    }
  });

  it('keeps repeated tiny blocks under one budget without splitting CRLF', () => {
    const code =
      ' '.repeat(623) +
      '\r\n' +
      "{ const x = <<'T'\n😀😀\nT\n}\n".repeat(515) +
      '\r\n' +
      ' '.repeat(623);
    expect(contextGcCodeModeInputReplacement({ code, inputMode: 'freeform' })).toBe(
      ' '.repeat(623) + '\n[... 2062 lines omitted ...]\n' + ' '.repeat(623)
    );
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

  it('admits independent values only beyond two 384-character ends', () => {
    const head = '😀'.repeat(384);
    const tail = '界'.repeat(384);
    expect(contextGcCodeValueReplacement(head + tail, false)).toBeUndefined();
    const candidate = contextGcCodeValueReplacement(head + 'x' + tail, false);
    expect(candidate).toBeDefined();
    expect(JSON.parse(candidate!).preview).toBe(head + '\n...[middle omitted]...\n' + tail);
  });

  it('keeps generic output intact through 1,024 Unicode characters', () => {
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
      tool: 'run_command',
      input: { command: 'head-<&\r\n' + 'x'.repeat(2_000) + '-tail>', login: false }
    },
    {
      tool: 'run_command_wait',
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
    expect(contextGcExecInputReplacement({ data: text }, 'run_command_wait')).toEqual({
      data: text
    });
    expect(contextGcExecInputReplacement({ data: text + 'x' }, 'run_command_wait')).toMatchObject({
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

  it('does not add an action to an run_command_wait poll or change malformed input shape', () => {
    const input = { processId: 'p_123456789012', yieldMs: 0 };
    expect(contextGcExecInputReplacement(input, 'run_command_wait')).toEqual(input);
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
      toolName: 'run_command_wait',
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

  it('retains the cached replay marker from a truncated run_command_wait result', () => {
    const value = normalizeContextGcExecResult('truncated JSON', {
      type: 'tool.completed',
      toolName: 'run_command_wait',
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

  it('appends retained facts as JSON lines after the raw preview only', () => {
    const code = 'observe.text("done");'.repeat(120);
    const facts = [{ command: text }, { input: '\n</source> & "' }];
    const expected = String(contextGcCodeModeInputReplacement({ inputMode: 'freeform', code }));
    expect(contextGcCodeModeInputReplacement({ inputMode: 'json', code }, facts)).toEqual({
      code: [expected, ...facts.map((f) => JSON.stringify(f))].join('\n')
    });
  });
});
