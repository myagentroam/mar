import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host/local-agent-host.js';
import { applyCodeModeStateMutations } from '../../src/session/code-state.js';
import { observationModelText } from '../../src/session/code-observation-projection.js';
import { CodeCells } from '../../src/tools/code-mode/cells.js';
import { codeModeToolDefinition } from '../../src/tools/code-mode/index.js';
import { structuredToolEventData } from '../../src/tools/output-projection.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../../src/tools/execution-limits.js';
import { execToolDefinition, execWaitToolDefinition } from '../../src/tools/local/exec.js';
import { applyPatchToolDefinition } from '../../src/tools/local/apply-patch.js';
import { skillToolDefinition } from '../../src/tools/agent/skill.js';
import { readToolDefinition } from '../../src/tools/local/read.js';
import type { ToolExecutionContext, ToolExecutionResult } from '../../src/sdk/types.js';

const hosts: LocalAgentHost[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const context = (signal = new AbortController().signal): ToolExecutionContext => ({
  sessionId: 'session',
  executionId: 'first',
  mode: 'run',
  signal,
  codeMode: { tools: [], invoke: async () => ({ content: '' }) }
});
const data = (result: ToolExecutionResult) =>
  result.data as { cellId: string; status: string; output: string; cached: boolean };
async function fixture(files: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'mar-code-exec-'));
  roots.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  await Promise.all(
    Object.entries(files).map(([path, text]) => writeFile(join(workspace, path), text))
  );
  const host = new LocalAgentHost({ homeDirectory: home, workspace });
  hosts.push(host);
  return host;
}

describe('Code Mode heredocs', () => {
  const command = [
    "python3 - <<'PY'",
    "print('Run `npm install` before ${action}.\\n')",
    'PY',
    ''
  ].join('\n');
  const example = codeModeToolDefinition.description.match(
    /^(const cmd = <<'HDOC_SH'\n[\s\S]*?^HDOC_SH)\n\n[^\n]+\n\/\/ \.\.\./mu
  );

  it('allows the declared text to be used without exec', async () => {
    const host = await fixture();
    const result = await host.executeTool(
      { name: 'run_code', arguments: example![1] + '\nobserve.text(cmd);' },
      context()
    );
    expect(data(result).output).toBe(command);
    const code = example![1]!;
    const source = {
      kind: 'CODE',
      text: code + '\nobserve.text(cmd);',
      inputPresentation: {
        language: 'javascript',
        heredocRanges: [[code.indexOf('<<'), code.length]]
      }
    };
    expect(structuredToolEventData('run_code', result.eventData)).toMatchObject({
      executionSource: source
    });
    expect(result.data).not.toHaveProperty('executionSource');
    const project = (inputPresentation: unknown) =>
      structuredToolEventData('run_code', {
        ...(result.eventData as object),
        executionSource: { ...source, inputPresentation }
      });
    const future = { language: 'javascript', future: { flags: [1, 2] } };
    expect(project(future)).toMatchObject({ executionSource: { inputPresentation: future } });
    expect(project({ future: 'x'.repeat(8193) })).not.toHaveProperty(
      'executionSource.inputPresentation'
    );
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      context()
    );
    expect(structuredToolEventData('run_code_wait', replay.eventData)).toMatchObject({
      executionSource: source
    });
  });

  it('passes the literal command to exec in the tool description example', async () => {
    const host = await fixture();
    const ctx = context();
    const invoke = vi.fn(async () => ({ content: 'ok' }));
    ctx.codeMode = { tools: [execToolDefinition], invoke };
    expect(example).not.toBeNull();
    await host.executeTool({ name: 'run_code', arguments: example![0] }, ctx);
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'run_command',
        arguments: { command }
      }),
      expect.any(AbortSignal)
    );
  });

  it('passes Python regex escapes through a nested shell heredoc without JavaScript decoding', async () => {
    const host = await fixture();
    const ctx = context();
    const invoke = vi.fn(async () => ({ content: 'ok' }));
    ctx.codeMode = { tools: [execToolDefinition], invoke };
    const script = String.raw`python3 - <<'PY'
import re
print(re.search(r'\b(\d+)\.\1\b', '42.42'))
PY
`;
    const code = `await tools.run_command({command: <<'SH'
${script}SH
});`;
    await host.executeTool({ name: 'run_code', arguments: code }, ctx);
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'run_command', arguments: { command: script } }),
      expect.any(AbortSignal)
    );
  });

  it('runs the patch example from the tool description with literal backticks and interpolation', async () => {
    const host = await fixture();
    const ctx = context();
    ctx.codeMode = {
      tools: [applyPatchToolDefinition],
      invoke: (call, signal) => host.executeTool(call, { ...ctx, signal })
    };
    const description = codeModeToolDefinition.description;
    expect(description).toContain('Use Code Mode heredocs');
    const patch = description.match(
      /^await tools[.]apply_patch[(]<<'HDOC_PATCH'[\s\S]*?^HDOC_PATCH\n[)];/mu
    );
    expect(patch).not.toBeNull();
    await host.executeTool({ name: 'run_code', arguments: patch![0] }, ctx);
    expect(await readFile(join(roots[0]!, 'workspace', 'example.md'), 'utf8')).toContain(
      'Run `npm test` before ${action}.'
    );
  });

  it('preserves multiple literal blocks, exact delimiters and the submitted source across a wait', async () => {
    const host = await fixture();
    const pre = 'import json\r\n\r\n';
    const script = '  `Image released.${hint}` \\n\t  \n// @endheredoc\r\n PY\nPY \n';
    const code = [
      '// @options: {"yieldMs":0}',
      "const pre = <<'PY'",
      pre + 'PY',
      'const prefix = pre;',
      "const script = <<'PY'",
      script + 'PY',
      "const __proto__ = <<'EMPTY'",
      'EMPTY',
      'observe.text([prefix + script, __proto__, "script" in globalThis, "hdoc" in globalThis, "raw" in globalThis]);'
    ].join('\r\n');
    const first = await host.executeTool({ name: 'run_code', arguments: { code } }, context());
    expect(data(first).status).toBe('running');
    const result = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      context()
    );
    expect(JSON.parse(data(result).output)).toEqual([pre + script, '', false, false, false]);
    expect(result.eventData).toMatchObject({ executionSource: { text: code } });
  });

  it('counts the entire submitted declaration toward the input limit', async () => {
    const host = await fixture();
    const start = "const text = <<'TEXT'\n";
    const end = '\nTEXT\nobserve.text(text.length);';
    const body = 'x'.repeat(limits.codeMaxInputBytes - start.length - end.length);
    const result = await host.executeTool(
      { name: 'run_code', arguments: start + body + end },
      context()
    );
    expect(data(result).output).toBe(String(body.length + 1));
    await expect(
      host.executeTool({ name: 'run_code', arguments: start + body + 'x' + end }, context())
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  });

  it('leaves lookalikes, shifts and ordinary JavaScript untouched next to declarations', async () => {
    const host = await fixture();
    const literal = "const _hdoc_x = <<'END'\n// @endheredoc";
    const code = [
      'const hdoc = `' + literal + '`;',
      '/* ' + literal + ' */',
      '// ' + literal,
      `const re = /const x = <<'BAD'/; const str = "const x = <<'BAD'";`,
      `const x = <<'DONE'`,
      'text',
      'DONE',
      ';(()=>observe.text([hdoc, re.test(str), 3 << 2, "hdoc" in globalThis, x]))();'
    ].join('\n');
    const result = await host.executeTool({ name: 'run_code', arguments: code }, context());
    expect(JSON.parse(data(result).output)).toEqual([literal, true, 12, false, 'text\n']);
  });

  it('uses lexical scope in branches, loops, functions and template expressions', async () => {
    const host = await fixture();
    const code = [
      'const x = "outer"; let out = x;',
      'for (let i = 0; i < 2; i++) {',
      "  if (i) { const x = <<'E'",
      'one',
      'E',
      "    out += x; } else { const x = <<'E'",
      'zero',
      'E',
      '    out += x; }',
      '}',
      "const tail = `${(()=>{ const x = <<'E'",
      'end',
      'E',
      'return x; })()}`; observe.text(out+tail+x);'
    ].join('\n');
    const result = await host.executeTool({ name: 'run_code', arguments: code }, context());
    expect(data(result).output).toBe('outerzero\none\nend\nouter');
  });

  it('restores local literals without capturing another cell or interpreting their text', async () => {
    const host = await fixture();
    const literal = '"; throw new Error(); // ` ${missing} \\n\u0000\u2028\u2029\r\n';
    const ctx = context();
    const next = context();
    ctx.codeMode!.commitState = async (entries) => {
      const saved = entries.filter((e) => e.operation === 'set');
      next.codeMode!.state = structuredClone(saved);
      return saved;
    };
    const code = [
      'state.set("fn", async function read(){',
      "  const local = <<'E'",
      literal + 'E',
      '  return local;',
      '});',
      'observe.text(JSON.stringify(await state.get("fn")()));'
    ].join('\n');
    const first = await host.executeTool({ name: 'run_code', arguments: code }, ctx);
    expect(JSON.parse(data(first).output)).toBe(literal);
    const second = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          "const local = <<'E'\nwrong\nE\nobserve.text(JSON.stringify(await state.get('fn')()));"
      },
      next
    );
    expect(JSON.parse(data(second).output)).toBe(literal);
  });

  it('charges encoded function source to the state limit and keeps prior writes on overflow', async () => {
    const host = await fixture();
    const ctx = context();
    const commit = vi.fn(async () => []);
    ctx.codeMode!.commitState = commit;
    const code =
      "state.set('before',1); state.set('fn',()=>{ const x = <<'X'\n" +
      '\\'.repeat(limits.codeStateMaxValueBytes / 2) +
      '\nX\nreturn x; });';
    await expect(
      host.executeTool({ name: 'run_code', arguments: code }, ctx)
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      publicMessage: expect.stringContaining('State value is too large')
    });
    expect(commit.mock.calls[0]).toMatchObject([
      [{ operation: 'set', key: 'before', value: 1 }],
      ['before'],
      []
    ]);
  });

  it('uses a standard for separator and accepts an exact final tag at EOF', async () => {
    const host = await fixture();
    const code = [
      "for (const x = <<'HDOC_X'",
      'loop',
      'HDOC_X',
      '; x.length; ) {observe.text(x);break;}',
      "const x = <<'HDOC_X'",
      'HDOC_X'
    ].join('\n');
    const result = await host.executeTool({ name: 'run_code', arguments: code }, context());
    expect(data(result).output).toBe('loop\n');
  });

  it('accepts a semicolon at EOF or CRLF without swallowing it or reinterpreting existing body lines', async () => {
    const host = await fixture();
    const code = [
      "const a = <<'T'",
      'body',
      'T; (x=>observe.text(x))(a);',
      "const b = <<'U'",
      'U;',
      'literal',
      'U',
      'observe.text(b);',
      "const c = <<'Z'",
      'Z;'
    ].join('\r\n');
    const result = await host.executeTool({ name: 'run_code', arguments: code }, context());
    expect(data(result).output).toContain('body\r\n');
    expect(data(result).output).toContain('U;\r\nliteral\r\n');
  });

  it.each([
    ["const value = 'open", 'Unterminated string literal.', 'Close the string'],
    [
      "const example = '`'; const value = 'open",
      'Unterminated string literal.',
      'Close the string'
    ],
    ['const value = `prefix${"open', 'Unterminated string literal.', 'Close the string'],
    ['const value = `open', 'Unterminated template literal.', 'Close the template'],
    ['const value = `prefix${1', 'Unterminated template literal.', 'Close the template'],
    ['const value = /open', 'Unterminated regular expression.', 'Close the regular expression'],
    ['const value = 1; const value = 2;', 'Duplicate lexical declaration.', 'Rename the binding'],
    [
      "const value = <<'BLOCK'\nprivate\n BLOCK",
      'Invalid heredoc at line 1:',
      'without indentation'
    ],
    ['const value = <<EOF\nprivate\nEOF', 'Invalid heredoc at line 1:', 'single-quoted tag']
  ])('returns a targeted repair without running the cell %#', async (code, title, hint) => {
    const host = await fixture();
    const failure = await host
      .executeTool({ name: 'run_code', arguments: code }, context())
      .catch((error) => error);
    expect(failure.publicMessage.startsWith(title)).toBe(true);
    expect(failure.publicMessage).toContain(hint);
    expect(failure.publicMessage).toContain('No tools were executed.');
    expect(failure.publicMessage).not.toContain('private');
  });

  it.each([
    'const value = `prefix${',
    String.raw`const value = "\xgg"`,
    'const value = /ok/zz;',
    'const value = 1 / ;',
    '/* unfinished',
    'const example = "unexpected end of string"; const broken = ;'
  ])('does not guess a literal repair from unrelated syntax %#', async (code) => {
    const host = await fixture();
    const failure = await host
      .executeTool({ name: 'run_code', arguments: code }, context())
      .catch((error) => error);
    expect(failure.code).toBe('MAR_AGENT_CODE_SYNTAX_ERROR');
    expect(failure.publicMessage).not.toMatch(
      /Close the |Rename the binding|Unterminated (string|template) literal/u
    );
  });

  const syntax = 'MAR_AGENT_CODE_SYNTAX_ERROR';
  const invalid = 'MAR_AGENT_TOOL_INPUT_INVALID';
  it.each([
    ['invalid assignment target', "1 = <<'X'\nX", syntax],
    ['literal as assignment target', "<<'X'\nprivate\nX\n= 1;", syntax],
    ['missing for separator', "for (const x = <<'T'\nvalue\nT\nx.length; ) {}", syntax],
    ['multiline tag', "const x = <<'A\u2028B'\nA\u2028B", invalid],
    ['paragraph break in tag', "const x = <<'A\u2029B'\nA\u2029B", invalid],
    ['empty tag', "const x = <<''\n", invalid],
    ['unquoted tag', 'const x = <<EOF\nEOF', invalid],
    ['double quotes', 'const x = <<"EOF"\nEOF', invalid],
    ['unclosed field', "let x = { value: <<'X'\nX", syntax],
    ['missing expression tag', "observe.text(<<'X'\nprivate", invalid],
    ['duplicate name', "const x = <<'X'\nX\nconst x = <<'Y'\nY", syntax],
    ['missing tag', "const x = <<'X'\n X\nX ", invalid],
    ['invalid continuation', "const x = <<'X'\nX; doMore(]", syntax],
    ['missing tag after a longer identifier', "const x = <<'X'\nXmore; doMore()", invalid],
    ['empty field tag', "const obj = {value: <<''\n};", invalid]
  ])('rejects %s before registering or executing a cell', async (_, body, code) => {
    const cells = new CodeCells();
    const run = vi.fn(async () => ({ content: '' }));
    try {
      await expect(
        cells.start('await tools.run_command({});\n' + body, context(), run)
      ).rejects.toMatchObject({
        code,
        publicMessage: expect.stringMatching(
          code === invalid ? /heredoc at line 2:/iu : /Line \d+, column \d+/u
        )
      });
      expect(run).not.toHaveBeenCalled();
      expect(cells.snapshot('session')).toEqual([]);
    } finally {
      await cells.dispose();
    }
  });

  it('does not consume a second line as the options JSON before a heredoc', async () => {
    const host = await fixture();
    const code = ['// @options: ', '{}', example![1], 'observe.text(cmd);'].join('\r\n');
    await expect(
      host.executeTool({ name: 'run_code', arguments: code }, context())
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      publicMessage: 'Code Mode options must be valid JSON.'
    });
  });

  it.each([
    ['CR', '\r'],
    ['LS', '\u2028'],
    ['PS', '\u2029']
  ])('uses the JS comment boundary for options (%s)', async (_, separator) => {
    const host = await fixture();
    const code = "const msg = <<'HDOC_TEXT'\nkept\nHDOC_TEXT\nobserve.text(msg);";
    const broken = '// @options: {"note":"' + separator + 'observe.text(42);//"}\n' + code;
    await expect(
      host.executeTool({ name: 'run_code', arguments: broken }, context())
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      publicMessage: 'Code Mode options must be valid JSON.'
    });
    const result = await host.executeTool(
      { name: 'run_code', arguments: '// @options: {}' + separator + code },
      context()
    );
    expect(data(result).output).toBe('kept\n');
  });

  it.each([
    'const shift = 1 << 2;',
    "const shift = 4<<'1'",
    "// const example = <<'TAG'",
    "const example = `const x = <<'TAG'\nbody\nTAG`;",
    `const pattern = /= <<'TAG'/;`,
    `const quoted = "const x = <<'TAG'";`
  ])(
    'retains QuickJS syntax previews and failed cell IDs after ordinary JS: %s',
    async (prefix) => {
      const host = await fixture();
      const code = prefix + '\nconst broken = {offset: 1, 230};';
      await expect(
        host.executeTool({ name: 'run_code', arguments: code }, context())
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
        publicMessage: expect.stringContaining(
          `${code.split('\n').length} | const broken = {offset: 1, 230};`
        ),
        result: expect.objectContaining({
          data: expect.objectContaining({ status: 'failed', cellId: expect.any(String) })
        })
      });
    }
  );

  it.each([
    'const next = 4 << 2;',
    "const next = 4 <<'1';",
    'const next = 4 <<"1";',
    "const pattern = /<<'TAG'/;",
    `const quoted = "<<'TAG'";`,
    "// example: <<'TAG' in a comment"
  ])('preserves QuickJS diagnostics before a later non-header: %s', async (tail) => {
    const host = await fixture();
    const code = "// const x = <<'TAG'\nconst broken = {offset: 1, 230};\n" + tail;
    await expect(
      host.executeTool({ name: 'run_code', arguments: code }, context())
    ).rejects.toMatchObject({
      publicMessage: expect.stringContaining('2 | const broken = {offset: 1, 230};'),
      result: expect.objectContaining({
        data: expect.objectContaining({ status: 'failed', cellId: expect.any(String) })
      })
    });
  });

  it.each([
    "const data = <<'HDOC_TEXT'\nprivate\nHDOC_TEXT",
    "await tools.run_command({command: <<'T'  \r\nprivate\r\nT\r\n});",
    `observe.text(<<'T"T'\nprivate\nT"T\n);`,
    'observe.text(<<"TAG"\nprivate\nTAG\n);'
  ])('suppresses excerpts before an unparsed literal header %#', async (tail) => {
    const host = await fixture();
    const code = "// const x = <<'TAG'\nconst broken = {offset: 1, 230};\n" + tail;
    await expect(
      host.executeTool({ name: 'run_code', arguments: code }, context())
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
      publicMessage: 'Invalid JavaScript. Line 2, column 31. No tools were executed.'
    });
  });

  it.each([
    [
      'cmd.replace(/secret\ntest/g, "")',
      'unterminated regular expression',
      14,
      'Close the regular expression'
    ],
    ["const x = 'secret", 'unterminated string literal', 11, 'Close the string'],
    ['const x = `secret', 'unterminated template literal', 12, 'Close the template']
  ] as const)(
    'reports a safe category without echoing the malformed literal %#',
    async (tail, reason, column, hint) => {
      const host = await fixture();
      const ctx = context();
      const invoke = vi.fn(async () => ({ content: 'ok' }));
      ctx.codeMode = { tools: [execToolDefinition], invoke };
      const code = [
        "const cmd = <<'END'",
        'private',
        'END',
        'await tools.run_command({command: cmd});',
        tail
      ].join('\n');
      const failure = await host
        .executeTool({ name: 'run_code', arguments: code }, ctx)
        .catch((error) => error);
      expect(failure).toMatchObject({
        code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
        publicMessage: expect.stringContaining(
          `Invalid JavaScript: ${reason}. Line 5, column ${column}. No tools were executed. ${hint}`
        )
      });
      expect(failure.publicMessage).not.toMatch(/secret|private/u);
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it('leaves unknown string methods to the JavaScript runtime', async () => {
    const host = await fixture();
    await expect(
      host.executeTool(
        { name: 'run_code', arguments: "const value = <<'TAG'\ntext\nTAG.ttim();" },
        context()
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
  });

  it('passes malformed text after a tag boundary to the JS parser', async () => {
    const run = vi.fn(async () => ({ content: '' }));
    await expect(
      new CodeCells().start(
        "await tools.run_command({});\nconst x = <<'TAG'\nprivate\nTAG ttim",
        context(),
        run
      )
    ).rejects.toMatchObject({
      code: syntax,
      publicMessage: 'Invalid JavaScript. Line 4, column 5. No tools were executed.'
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('reports an invalid same-line continuation at the original column without executing earlier tools', async () => {
    const run = vi.fn(async () => ({ content: '' }));
    const cells = new CodeCells();
    await expect(
      cells.start(
        "await tools.run_command({});\r\nconst x = <<'TAG'\r\nprivate\r\nTAG.trim(];",
        context(),
        run
      )
    ).rejects.toMatchObject({
      code: syntax,
      publicMessage: 'Invalid JavaScript. Line 4, column 10. No tools were executed.'
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('reports JavaScript syntax errors against the original line numbers', async () => {
    const host = await fixture();
    await expect(
      host.executeTool(
        {
          name: 'run_code',
          arguments: "const x = <<'X'\nsecret\u2028\u2029\nX\nconst broken = {offset: 1, 230};"
        },
        context()
      )
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
      publicMessage: 'Invalid JavaScript. Line 6, column 31. No tools were executed.'
    });
  });
});

describe('Code Mode retained cells', () => {
  it('silently fills the last slot and evicts the least recently used key across cells', async () => {
    const host = await fixture();
    const ctx = context();
    const mode = ctx.codeMode!;
    mode.state = Array.from({ length: limits.codeStateMaxEntries - 1 }, (_, i) => ({
      key: `k${i}`,
      value: i
    }));
    mode.commitState = async (changes, touches) => {
      mode.state = applyCodeModeStateMutations(mode.state!, changes);
      const existing = new Set(mode.state.map((e) => e.key));
      const order = new Set((mode.stateRecency ?? []).filter((key) => existing.has(key)));
      for (const key of existing) order.add(key);
      for (const key of touches ?? []) {
        order.delete(key);
        order.add(key);
      }
      mode.stateRecency = [...order];
      return mode.state;
    };
    const run = (code: string) => host.executeTool({ name: 'run_code', arguments: code }, ctx);
    const result = await run("state.set('last', 1);");
    const visible = ({ content, observations }: ToolExecutionResult) =>
      observationModelText({ content, observations: observations! });
    expect(JSON.parse(visible(result)!)).toMatchObject({ status: 'completed' });
    expect(JSON.parse(visible(result)!)).not.toHaveProperty('warning');
    expect(result.observations).toEqual([]);
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      ctx
    );
    expect(JSON.parse(visible(replay)!)).toMatchObject({ status: 'completed', cached: true });
    expect(JSON.parse(visible(replay)!)).not.toHaveProperty('warning');
    expect(mode.state.at(-1)).toEqual({ key: 'last', value: 1 });
    await run("state.set('last',2);state.get('k0');");
    await expect(
      run("state.get('k1');state.set('discard',1);throw Error('discard')")
    ).rejects.toThrow();
    const overwrite = await run("state.set('extra',3);");
    expect(JSON.parse(visible(overwrite)!)).not.toHaveProperty('warning');
    expect(mode.state).toHaveLength(256);
    expect(mode.state[0]?.key).toBe('k0');
    expect(mode.state[1]?.key).toBe('k1');
    expect(mode.state.slice(-2).map((e) => e.key)).toEqual(['discard', 'extra']);
    expect(mode.state.at(-1)?.key).toBe('extra');
  });

  it('releases the session even when a thrown diagnostic cannot be read', async () => {
    const cells = new CodeCells();
    const ctx = context();
    const release = vi.fn(async () => {});
    ctx.codeMode!.retainSession = async () => release;
    try {
      await expect(
        cells.start('1', ctx, async () => {
          throw Object.defineProperty(new Error(), 'message', {
            get() {
              throw new Error('unreadable');
            }
          });
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(cells.snapshot(ctx.sessionId)).toMatchObject([{ status: 'failed' }]);
    } finally {
      await cells.dispose();
    }
  });

  it('does not report the key capacity success warning while settlement is pending or fails', async () => {
    const host = await fixture();
    const ctx = context();
    const settling = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    ctx.codeMode!.commitState = async (changes) => applyCodeModeStateMutations([], changes);
    ctx.codeMode!.onSettled = async () => {
      settling.resolve();
      await finish.promise;
      throw new Error('Settlement failed');
    };
    const start = await host.executeTool(
      {
        name: 'run_code',
        arguments: `// @options: {"yieldMs":0}\nfor (let i = 0; i < 256; i++) state.set('k' + i, i);`
      },
      ctx
    );
    const cellId = data(start).cellId;
    const wait = (yieldMs: number) =>
      host.executeTool({ name: 'run_code_wait', arguments: { cellId, yieldMs } }, ctx);
    await settling.promise;
    const pending = await wait(0).finally(() => finish.resolve());
    const failed = await wait(10000);
    expect(data(pending).status).toBe('running');
    expect(data(failed).status).toBe('failed');
    for (const result of [pending, failed])
      expect(JSON.parse(result.content)).not.toHaveProperty('warning');
  });

  it('keeps the original observed read output, not the separate read card summary', async () => {
    const host = await fixture({ 'sample.txt': 'first line\nsecond line\n' });
    const ctx = context();
    const read = await host.executeTool(
      { name: 'read', arguments: { reads: [{ path: 'sample.txt' }] } },
      ctx
    );
    expect(read.content).toContain('second line');
    expect(read.eventSummary).not.toBe(read.content);
    ctx.codeMode = { tools: [readToolDefinition], invoke: async () => read };
    const result = await host.executeTool(
      {
        name: 'run_code',
        arguments: 'observe.result(await tools.read({reads: [{path: "sample.txt"}]}));'
      },
      ctx
    );
    const event = structuredToolEventData('run_code', result.eventData);
    expect(event).toMatchObject({
      observations: [
        { source: { toolName: 'read', input: null }, result: { content: read.content } }
      ]
    });
    expect(event).not.toHaveProperty('observations.0.result.data');
  });

  it('allows only explicitly registered success receipts from the captured tool directory', async () => {
    const host = await fixture();
    const ctx = context();
    ctx.codeMode = {
      tools: [
        { ...skillToolDefinition, name: 'guide', eventObservation: 'success' },
        { ...skillToolDefinition, name: 'other' }
      ],
      invoke: async ({ arguments: args }) => ({
        content:
          (args as { name: string }).name !== 'body' ? '{"success":true}' : 'private guidance'
      })
    };
    const result = await host.executeTool(
      {
        name: 'run_code',
        arguments: `
observe.result(await tools.guide({name:'one'}));
observe.result(await tools.other({name:'two'}));
observe.result(await tools.guide({name:'body'}));`
      },
      ctx
    );
    const event = structuredToolEventData('run_code', result.eventData);
    expect(event).toMatchObject({
      observations: [
        { source: { toolName: 'guide', input: null }, result: { content: '{"success":true}' } }
      ]
    });
    expect(JSON.stringify(event)).not.toContain('private guidance');
  });

  it.each([false, true])(
    'preserves observed Skill receipts in the public cell body (yield: %s)',
    async (yieldFirst) => {
      const host = await fixture();
      const ctx = context();
      const receipt = '{"success":true}';
      ctx.codeMode = {
        tools: [skillToolDefinition],
        invoke: async () => ({ content: receipt, data: { success: true, private: 'not public' } })
      };
      const started = await host.executeTool(
        {
          name: 'run_code',
          arguments: `${yieldFirst ? 'await cell.yield_control();\n' : ''}
const results = await Promise.all(['one', 'two', 'not-observed'].map(name => tools.skill_load({ name })));
observe.text('before');
for (const result of results.slice(0, 2)) observe.result(result);
observe.text('after');`
        },
        ctx
      );
      const poll = () =>
        host.executeTool(
          { name: 'run_code_wait', arguments: { cellId: data(started).cellId } },
          ctx
        );
      expect(data(started).status).toBe(yieldFirst ? 'running' : 'completed');
      const completed = yieldFirst ? await poll() : started;
      const observations = [
        { type: 'value', value: 'before' },
        ...Array.from({ length: 2 }, () => ({
          type: 'tool_result',
          source: { input: null, toolName: 'skill_load' },
          result: { content: receipt }
        })),
        { type: 'value', value: 'after' }
      ];
      expect(data(completed).status).toBe('completed');
      expect(completed.eventData).toMatchObject({ observations });
      const event = structuredToolEventData(
        yieldFirst ? 'run_code_wait' : 'run_code',
        completed.eventData
      );
      expect(event).toMatchObject({ observations });
      expect(JSON.stringify(event)).not.toContain('not public');
      const replay = await poll();
      expect(structuredToolEventData('run_code_wait', replay.eventData)).toMatchObject({
        cached: true,
        observations
      });
    }
  );

  it('publishes a bounded source before retained waits and keeps it available after wait cancellation', async () => {
    const cells = new CodeCells();
    let finish!: () => void;
    const source = '// @options: {"yieldMs":0}\n' + ' '.repeat(10000) + '1;';
    try {
      const started = await cells.start(source, context(), async (_code, _context, output) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        output.text('unconsumed');
        return { content: '' };
      });
      const cellId = data(started).cellId;
      const onExecutionSource = vi.fn();
      await expect(
        cells.wait(
          { cellId },
          {
            ...context(),
            sessionId: 'other',
            onExecutionSource
          }
        )
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_CELL_NOT_FOUND' });
      expect(onExecutionSource).not.toHaveBeenCalled();
      const controller = new AbortController();
      const waiting = cells.wait(
        { cellId, yieldMs: 300000 },
        {
          ...context(controller.signal),
          executionId: 'later',
          onExecutionSource
        }
      );
      expect(onExecutionSource).toHaveBeenCalledWith({
        kind: 'CODE',
        inputPresentation: { language: 'javascript' },
        text: source.slice(0, 10000),
        truncated: true
      });
      controller.abort(new Error('stop wait'));
      await expect(waiting).rejects.toThrow('stop wait');
      finish();
      const completed = await cells.wait({ cellId }, context());
      expect(data(completed).output).toBe('unconsumed');
      onExecutionSource.mockClear();
      const cached = await cells.wait({ cellId }, { ...context(), onExecutionSource });
      expect(data(cached).cached).toBe(true);
      expect(onExecutionSource).toHaveBeenCalledWith(completed.eventData!.executionSource);
      expect(cached.content).not.toContain('executionSource');
      expect(cached.data).not.toHaveProperty('executionSource');
    } finally {
      finish?.();
      await cells.dispose();
    }
  });

  it('keeps the public terminal and cached tail independent from the model capture budget', async () => {
    const host = await fixture();
    const result = await host.executeTool(
      {
        name: 'run_code',
        arguments: `observe.text('model head-' + 'x'.repeat(${limits.codeMaxOutputBytes + 32}) + '😀public tail'); observe.text('after budget');`
      },
      context()
    );
    const expected = {
      truncated: true,
      outputHeadTruncated: true,
      observations: [
        { value: expect.stringMatching(/😀public tail$/u), truncated: true },
        { value: 'after budget' }
      ]
    };
    expect(structuredToolEventData('run_code', result.eventData)).toMatchObject(expected);
    expect(JSON.stringify(result.observations)).toContain('model head-');
    expect(JSON.stringify(result.observations)).not.toContain('public tail');
    expect(JSON.stringify(result.observations)).not.toContain('after budget');
    expect(result.data).not.toHaveProperty('outputHeadTruncated');
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      { ...context(), executionId: 'later' }
    );
    expect(structuredToolEventData('run_code_wait', replay.eventData)).toMatchObject({
      ...expected,
      cached: true
    });
    expect(replay.observations).toEqual(result.observations);
  });
  it('uses observed exec display tails without exposing their event metadata to the guest', async () => {
    const host = await fixture();
    const ctx = context();
    ctx.codeMode = {
      tools: [execToolDefinition],
      invoke: async () => ({
        content: 'model head',
        data: { stdout: 'model head', stderr: '', truncated: true },
        eventData: {
          displayOutput: {
            stdout: 'public tail',
            stderr: 'public error',
            stdoutDroppedBytes: 100,
            stderrDroppedBytes: 0
          }
        },
        truncated: true
      })
    };
    const result = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          'const r = await tools.run_command({ command: "fixture" }); observe.text("eventData" in r); observe.result(r);'
      },
      ctx
    );
    expect(structuredToolEventData('run_code', result.eventData)).toMatchObject({
      truncated: true,
      outputHeadTruncated: true,
      observations: [
        { type: 'value', value: 'false' },
        { type: 'tool_result', result: { data: { stdout: 'public tail', stderr: 'public error' } } }
      ]
    });
    expect(JSON.stringify(result.observations)).toContain('model head');
    expect(JSON.stringify(result.observations)).not.toContain('public tail');
  });
  it('does not infer a discarded display head from a source-only truncation', async () => {
    const host = await fixture();
    const ctx = context();
    ctx.codeMode = {
      tools: [execToolDefinition],
      invoke: async () => ({
        content: 'partial',
        data: { stdout: 'partial', stderr: '' },
        truncated: true
      })
    };
    const result = await host.executeTool(
      {
        name: 'run_code',
        arguments: 'observe.result(await tools.run_command({ command: "fixture" }));'
      },
      ctx
    );
    const event = structuredToolEventData('run_code', result.eventData);
    expect(event).toMatchObject({ truncated: true });
    expect(event).not.toHaveProperty('outputHeadTruncated');
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      { ...context(), executionId: 'later' }
    );
    const cached = structuredToolEventData('run_code_wait', replay.eventData);
    expect(cached).toMatchObject({ truncated: true, cached: true });
    expect(cached).not.toHaveProperty('outputHeadTruncated');
  });
  it('keeps a bounded source on failed cells and cached cancellation without exposing it to the model', async () => {
    const host = await fixture();
    const source = `//${'x'.repeat(10_020)}\nthrow new Error('fixture failure');`;
    const failure = await host
      .executeTool({ name: 'run_code', arguments: source }, context())
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'MAR_AGENT_CODE_FAILED',
      result: {
        eventData: {
          executionSource: { kind: 'CODE', text: source.slice(0, 10_000), truncated: true }
        }
      }
    });
    const result = (failure as { result: ToolExecutionResult }).result;
    expect(result.data).not.toHaveProperty('executionSource');
    expect(result.content).not.toContain('executionSource');
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId, action: 'cancel' } },
      { ...context(), executionId: 'later' }
    );
    expect(replay.eventData).toMatchObject({
      executionSource: { kind: 'CODE', text: source.slice(0, 10_000), truncated: true }
    });
    expect(replay.data).not.toHaveProperty('executionSource');
    expect(replay.content).not.toContain('executionSource');
  });
  it('uses typed short handles and rejects cross-type controls without touching either resource', async () => {
    const host = await fixture();
    const ctx = context();
    const cell = await host.executeTool(
      { name: 'run_code', arguments: 'observe.text("retained cell");' },
      ctx
    );
    const process = await host.executeTool(
      {
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(globalThis.process.execPath)} -e "process.stdout.write('retained process')"`,
          yieldMs: 10000
        }
      },
      ctx
    );
    const cellId = data(cell).cellId;
    const processId = (process.data as { processId: string }).processId;
    expect(cellId).toMatch(/^c_[0-9a-f]{12}$/u);
    expect(processId).toMatch(/^p_[0-9a-f]{12}$/u);
    for (const action of ['poll', 'cancel']) {
      await expect(
        host.executeTool({ name: 'run_code_wait', arguments: { cellId: processId, action } }, ctx)
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH',
        publicMessage: expect.stringContaining('run_command_wait')
      });
    }
    for (const action of ['poll', 'write', 'cancel']) {
      await expect(
        host.executeTool(
          {
            name: 'run_command_wait',
            arguments: { processId: cellId, action, ...(action === 'write' ? { data: 'no' } : {}) }
          },
          ctx
        )
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH',
        publicMessage: expect.stringContaining('run_code_wait')
      });
    }
    const later = { ...ctx, executionId: 'later' };
    const replay = await host.executeTool({ name: 'run_code_wait', arguments: { cellId } }, later);
    expect(replay.data).toMatchObject({ cellId, status: 'completed', cached: true });
    expect(replay.eventData).toMatchObject({
      executionSource: { kind: 'CODE', text: 'observe.text("retained cell");', truncated: false }
    });
    expect(replay.data).not.toHaveProperty('executionSource');
    expect(structuredToolEventData('run_code_wait', replay.eventData)).toMatchObject({
      executionSource: { kind: 'CODE', text: 'observe.text("retained cell");' }
    });
    expect(replay.observations).toEqual(cell.observations);
    expect(
      (
        await host.executeTool(
          { name: 'run_command_wait', arguments: { processId, yieldMs: 0 } },
          later
        )
      ).data
    ).toMatchObject({ processId, stdout: 'retained process', cached: true });
  });

  it('reuses direct exec formatting for original observations and terminal replay', async () => {
    const host = await fixture();
    const input = context();
    input.codeMode!.tools = [execToolDefinition];
    input.codeMode!.invoke = (call, signal) => host.executeTool(call, { ...input, signal });
    const args = {
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('example')"`,
      yieldMs: 10000
    };
    const direct = await host.executeTool({ name: 'run_command', arguments: args }, input);
    const observed = await host.executeTool(
      {
        name: 'run_code',
        arguments: `const result = await tools.run_command(${JSON.stringify(args)});
          if (JSON.stringify(result.data)!==JSON.stringify({exitCode:0,stdout:'example'}) || result.content!==undefined)
            throw new Error("Unexpected programmatic process fields");
          observe.result(result);`
      },
      input
    );
    const first = observed.observations![0];
    if (first?.type !== 'tool_result') throw new Error('Missing original exec observation');
    const { processId: _directId, ...directBody } = JSON.parse(direct.content);
    const { processId: _observedId, ...observedBody } = JSON.parse(first.result.content);
    expect(observedBody).toEqual(directBody);
    expect(directBody).toEqual({
      status: 'completed',
      stdout: 'example',
      exitCode: 0,
      waitOutcome: 'completion'
    });
    expect(direct.data).toMatchObject({ stdoutBytes: 7, stderrBytes: 0, truncated: false });
    expect(first.result.data).toMatchObject({
      stdout: 'example',
      stdoutBytes: 7,
      stderrBytes: 0,
      truncated: false
    });
    expect(observed.content).not.toContain('stdoutBytes');
    expect(observed.content).not.toContain('stderrBytes');
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(observed).cellId } },
      input
    );
    expect(replay.observations).toEqual(observed.observations);
    expect(replay.data).toMatchObject({ cached: true });
    const terminal = await host.executeTool(
      { name: 'run_command_wait', arguments: { processId: _directId, yieldMs: 0 } },
      input
    );
    expect(JSON.parse(terminal.content)).toEqual({
      ...JSON.parse(direct.content),
      cached: true
    });
    expect(terminal.data).toMatchObject({ stdoutBytes: 7, stderrBytes: 0, cached: true });
  });

  it('keeps a cell and real process wait active beyond the former wall deadline', async () => {
    const host = await fixture();
    const ctx = context();
    const processResult = await host.executeTool(
      {
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "process.stdin.resume();process.stdin.once('data',()=>{process.stdout.write('finished');process.exit(0)});"`,
          timeoutMs: 500_000,
          yieldMs: 0
        }
      },
      ctx
    );
    const processId = (processResult.data as { processId: string }).processId;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    ctx.codeMode = {
      tools: [execWaitToolDefinition],
      invoke: (call, signal) => {
        const result = host.executeTool(call, { ...ctx, signal });
        entered();
        return result;
      }
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const initial = host.executeTool(
        {
          name: 'run_code',
          arguments: `observe.result(await tools.run_command_wait({processId:${JSON.stringify(processId)},yieldMs:300000}));`
        },
        ctx
      );
      const settled = initial.then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      await ready;
      await vi.advanceTimersByTimeAsync(limits.codeTimeoutMs + 1);
      const started = await settled;
      expect(started).toMatchObject({ result: { data: { status: 'running' } } });
      if (!('result' in started)) throw new Error('Cell did not remain running.');
      const cellId = data(started.result).cellId;
      await host.executeTool(
        { name: 'run_command_wait', arguments: { processId, action: 'write', data: 'finish\n' } },
        ctx
      );
      const final = await host.executeTool(
        { name: 'run_code_wait', arguments: { cellId, yieldMs: 300000 } },
        ctx
      );
      expect(final).toMatchObject({ data: { status: 'completed' } });
      expect(final.observations).toContainEqual(
        expect.objectContaining({
          type: 'tool_result',
          source: expect.objectContaining({
            toolName: 'run_command_wait',
            input: { processId, yieldMs: 300000 }
          })
        })
      );
      const observation = final.observations?.find(
        (value) => value.type === 'tool_result' && value.source.toolName === 'run_command_wait'
      );
      if (observation?.type !== 'tool_result') throw new Error('Process wait was not observed.');
      expect(JSON.parse(observation.result.content)).toMatchObject({
        processId,
        stdout: 'finished'
      });
      const terminal = await host.executeTool(
        { name: 'run_command_wait', arguments: { processId, yieldMs: 10000 } },
        ctx
      );
      expect(terminal).toMatchObject({ data: { status: 'completed', exitCode: 0 } });
    } finally {
      vi.useRealTimers();
      await host.dispose();
    }
  });
  it('keeps completed tool facts when delivering its result exceeds the bridge limit', async () => {
    const host = await fixture();
    let effects = 0;
    const ctx = context();
    ctx.codeMode = {
      tools: [
        {
          name: 'read_value',
          description: 'fixture',
          inputSchema: { type: 'object' },
          allowedCallers: ['programmatic']
        }
      ],
      invoke: async () => {
        effects++;
        return { content: 'completed', data: { value: 'x'.repeat(limits.codeMaxFrameBytes) } };
      }
    };
    try {
      await host.executeTool({ name: 'run_code', arguments: 'await tools.read_value({});' }, ctx);
      throw new Error('Expected a bridge limit failure.');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT',
        result: {
          calls: [expect.objectContaining({ toolName: 'read_value', status: 'completed' })]
        }
      });
    }
    expect(effects).toBe(1);
  });
  it('stops the cell without rewriting completed calls when retained pictures exceed the budget', async () => {
    const host = await fixture();
    const ctx = context();
    const image = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
    const large = { ...image, dataBase64: image.dataBase64.padEnd(1024 * 1024, 'A') };
    let calls = 0;
    ctx.codeMode = {
      supportsImages: true,
      tools: [readToolDefinition],
      invoke: async () => ({
        content: 'completed',
        images:
          ++calls === 1
            ? [image]
            : Array(limits.codeMaxTransportBytes / large.dataBase64.length).fill(large)
      })
    };
    const error = await host
      .executeTool(
        {
          name: 'run_code',
          arguments: `
      observe.result(await tools.read({}));
      try { await tools.read({}); } catch { observe.text('continued'); }
    `
        },
        ctx
      )
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT',
      result: {
        images: [image],
        calls: [{ status: 'completed' }, { status: 'completed' }],
        data: { status: 'failed' }
      }
    });
    expect(calls).toBe(2);
    const { result } = error as { result: ToolExecutionResult };
    expect(result.content).not.toContain('continued');
    const cached = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      ctx
    );
    expect(cached.images).toEqual([image]);
    expect(cached.calls).toEqual(result.calls);
    expect(calls).toBe(2);
  });
  it('preserves embedded error-code text when adding the outer failure prefix', async () => {
    const cells = new CodeCells();
    const message = 'Failed while decoding MAR_AGENT_CODE_FAILED: keep this text.';
    const original = new Error(message);
    try {
      const failure = await cells
        .start('1', context(), async () => {
          throw original;
        })
        .catch((error) => error);
      expect(failure).toMatchObject({
        code: 'MAR_AGENT_CODE_FAILED',
        message: `MAR_AGENT_CODE_FAILED: ${message}`,
        cause: original
      });
      expect(failure.result.data).toMatchObject({
        status: 'failed',
        error: { code: 'MAR_AGENT_CODE_FAILED', message }
      });
      const replay = await cells.wait({ cellId: data(failure.result).cellId }, context());
      expect(replay.data).toMatchObject({
        status: 'failed',
        cached: true,
        error: { code: 'MAR_AGENT_CODE_FAILED', message }
      });
      expect(structuredToolEventData('run_code_wait', replay.data)).toMatchObject({
        status: 'failed',
        error: { code: 'MAR_AGENT_CODE_FAILED', message }
      });
    } finally {
      await cells.dispose();
    }
  });

  it('polls the same retained cell for omitted, null and explicit poll actions without re-executing it', async () => {
    const host = await fixture();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const input = context();
    const invoke = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return { content: 'done' };
    });
    input.codeMode!.tools = [applyPatchToolDefinition];
    input.codeMode!.invoke = invoke;
    try {
      const started = await host.executeTool(
        {
          name: 'run_code',
          arguments:
            'observe.text("started"); await cell.yield_control(); await tools.apply_patch("fixture"); observe.text("finished");'
        },
        input
      );
      await entered.promise;
      const cellId = data(started).cellId;
      const later = { ...input, executionId: 'later' };
      for (const action of [{}, { action: null }, { action: 'poll' }]) {
        const result = await host.executeTool(
          { name: 'run_code_wait', arguments: { cellId, yieldMs: 0, ...action } },
          later
        );
        expect(result.data).toMatchObject({ cellId, status: 'running', waitOutcome: 'snapshot' });
        expect(invoke).toHaveBeenCalledOnce();
        expect((await host.listSessionResources('session')).codeCells).toMatchObject([
          { cellId, status: 'running' }
        ]);
      }
      release.resolve();
      const completed = await host.executeTool(
        { name: 'run_code_wait', arguments: { cellId, action: null } },
        later
      );
      expect(completed.data).toMatchObject({
        cellId,
        status: 'completed',
        output: 'finished',
        cached: false,
        waitOutcome: 'completion'
      });
      for (const action of [{}, { action: null }, { action: 'poll' }]) {
        const replay = await host.executeTool(
          { name: 'run_code_wait', arguments: { cellId, ...action } },
          later
        );
        expect(replay.data).toMatchObject({ cellId, status: 'completed', cached: true });
        expect(replay.observations).toEqual(completed.observations);
      }
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
    }
  });

  it.each([
    { label: 'omitted', options: {}, expected: 31_000 },
    { label: 'null', options: { action: null }, expected: 31_000 },
    { label: 'poll', options: { action: 'poll' }, expected: 31_000 },
    { label: 'floor', options: { yieldMs: 1 }, expected: 11_000 },
    { label: 'explicit', options: { yieldMs: 60_000 }, expected: 61_000 },
    { label: 'capped grace', options: { yieldMs: 599_999 }, expected: 600_000 },
    { label: 'maximum', options: { yieldMs: 600_000 }, expected: 600_000 }
  ])(
    'bounds initial and subsequent cell waits including grace: $label',
    async ({ options, expected }) => {
      const source = 'yieldMs' in options ? '// @options: ' + JSON.stringify(options) + '\n1' : '1';
      vi.useFakeTimers();
      const cells = new CodeCells();
      let finish!: () => void;
      try {
        let settled = false;
        const starting = cells
          .start(source, context(), async () => {
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            return { content: '' };
          })
          .then((result) => {
            settled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        const started = await starting;
        expect(data(started).status).toBe('running');
        settled = false;
        const waiting = cells
          .wait({ cellId: data(started).cellId, ...options }, context())
          .then((result) => {
            settled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        expect((await waiting).data).toMatchObject({ status: 'running', waitOutcome: 'timeout' });
      } finally {
        finish?.();
        await cells.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('returns a nested thirty-second wait result without an intermediate cell wait', async () => {
    vi.useFakeTimers();
    const cells = new CodeCells();
    try {
      const starting = cells.start('1', context(), async () => {
        await new Promise((resolve) => setTimeout(resolve, 30200));
        return { content: 'process-handle' };
      });
      await vi.advanceTimersByTimeAsync(30200);
      expect(data(await starting).status).toBe('completed');
    } finally {
      await cells.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects waits above ten minutes and supports early completion', async () => {
    const cells = new CodeCells();
    let finish!: () => void;
    const input = context();
    try {
      await expect(
        cells.start('// @options: {"yieldMs":600001}\n1', input, async () => ({ content: '' }))
      ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
      const started = await cells.start('// @options: {"yieldMs":0}\n1', input, async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { content: '' };
      });
      const cellId = data(started).cellId;
      await expect(cells.wait({ cellId, yieldMs: 600001 }, input)).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID'
      });
      vi.useFakeTimers();
      let settled = false;
      const waiting = cells.wait({ cellId, yieldMs: 300000 }, input).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(300999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(data(await waiting).status).toBe('running');
      const completed = cells.wait({ cellId, yieldMs: 300000 }, input);
      finish();
      expect(data(await completed).status).toBe('completed');
    } finally {
      finish?.();
      await cells.dispose();
      vi.useRealTimers();
    }
  });

  it('bounds exec first, removes duplicate content and truncates cell output without stopping later tools or state commit', async () => {
    const host = await fixture();
    const input = context();
    const commitState = vi.fn();
    input.codeMode!.tools = [execToolDefinition, applyPatchToolDefinition];
    input.codeMode!.invoke = (call, signal) => host.executeTool(call, { ...input, signal });
    input.codeMode!.commitState = commitState;
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(1200000));process.stderr.write('y'.repeat(1200000));process.exitCode=7"`;
    const source = `const result = await tools.run_command(${JSON.stringify({ command, yieldMs: 10000 })});
      if (result.data.exitCode !== 7 || !result.data.fragment || !result.truncated ||
          result.data.incomplete.join(',')!=='stdout,stderr' || !result.content.includes('middle omitted') ||
          result.data.stdout.length+result.data.stderr.length>40000 || 'stdoutBytes' in result.data || 'stdoutDroppedBytes' in result.data)
        throw new Error("Invalid exec truncation or programmatic projection");
      observe.text(result);
      await tools.apply_patch("*** Begin Patch\\n*** Add File: after.txt\\n+completed\\n*** End Patch");
      state.set("done",true);`;
    const result = await host.executeTool({ name: 'run_code', arguments: source }, input);
    expect(result.truncated).toBe(true);
    expect(result.data).toMatchObject({
      status: 'completed',
      truncated: true,
      outputBytes: expect.any(Number),
      outputDroppedBytes: expect.any(Number)
    });
    expect(
      result.observations?.some((value) =>
        value.type === 'tool_result' ? value.result.truncated : value.truncated
      )
    ).toBe(true);
    expect(commitState).toHaveBeenCalledOnce();
    expect(await readFile(join(roots.at(-1)!, 'workspace', 'after.txt'), 'utf8')).toBe(
      'completed\n'
    );
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      input
    );
    expect(replay.truncated).toBe(true);
    expect(data(replay)).toMatchObject({
      status: 'completed',
      cached: true,
      output: data(result).output
    });
  });

  it('does not replenish the text budget across waits and retains truncation on failure', async () => {
    const host = await fixture();
    const input = context();
    const commitState = vi.fn();
    input.codeMode!.commitState = commitState;
    const first = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          'observe.text("x".repeat(1048570)); await cell.yield_control(); await cell.sleep(30); observe.text("😀".repeat(100)); state.set("uncommitted",true); throw new Error("later failure");'
      },
      input
    );
    expect(data(first).status).toBe('running');
    await expect
      .poll(async () => (await host.listSessionResources('session')).codeCells?.[0]?.status)
      .toBe('failed');
    const last = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      input
    );
    expect(last.truncated).toBe(true);
    expect(last.data).toMatchObject({
      status: 'failed',
      outputBytes: 400,
      outputDroppedBytes: 396,
      error: { message: expect.stringContaining('later failure') }
    });
    expect(data(last).output).toContain('text bytes omitted');
    expect(data(last).output).not.toContain('\ufffd');
    expect(commitState).toHaveBeenCalledOnce();
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId, maxOutputTokens: 1 } },
      input
    );
    expect(replay.truncated).toBe(true);
    expect(replay.data).toMatchObject({ status: 'failed', truncated: true, cached: true });
  });

  it('preserves prior truncation in an empty terminal result and its cached replay', async () => {
    const host = await fixture();
    const input = context();
    const first = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          'observe.text("x".repeat(2000000)); await cell.yield_control(); await cell.sleep(30);'
      },
      input
    );
    expect(first.truncated).toBe(true);
    await expect
      .poll(async () => (await host.listSessionResources('session')).codeCells?.[0]?.status)
      .toBe('completed');
    const terminal = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      input
    );
    expect(terminal.truncated).toBe(true);
    expect(terminal.data).toMatchObject({ status: 'completed', truncated: true, output: '' });
    const cached = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      input
    );
    expect(cached.truncated).toBe(true);
    expect(cached.data).toMatchObject({ cached: true, truncated: true });
  });

  it('preserves bounded output and images on initial failure while saving state', async () => {
    const host = await fixture();
    const input = context();
    const commitState = vi.fn();
    input.codeMode!.supportsImages = true;
    input.codeMode!.commitState = commitState;
    const image = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
    input.codeMode!.tools = [readToolDefinition];
    input.codeMode!.invoke = async () => ({ content: 'image', images: [image] });
    const failure = await host
      .executeTool(
        {
          name: 'run_code',
          arguments: `state.set("uncommitted", true); observe.text("x".repeat(${limits.codeMaxOutputTokens * 8})); observe.result(await tools.read({})); throw new Error("later failure");`
        },
        input
      )
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      result: {
        truncated: true,
        images: [image],
        data: { status: 'failed', error: { message: expect.stringContaining('later failure') } }
      }
    });
    const result = (failure as { result: ToolExecutionResult }).result;
    expect(result.content).toContain('tokens of tool output omitted');
    expect(commitState).toHaveBeenCalledOnce();
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      input
    );
    expect(data(replay)).toMatchObject({
      status: 'failed',
      cached: true,
      output: data(result).output
    });
    expect(replay.images).toEqual([image]);
  });

  it('retains original observations and cached failures after Promise-job heap growth', async () => {
    const host = await fixture();
    const input = context();
    const commitState = vi.fn();
    const image = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
    input.codeMode = {
      tools: [
        {
          name: 'read_value',
          description: 'fixture',
          inputSchema: { type: 'object' },
          allowedCallers: ['programmatic']
        }
      ],
      invoke: async () => ({ content: 'before-growth', images: [image] }),
      supportsImages: true,
      commitState
    };
    const failure = await host
      .executeTool(
        {
          name: 'run_code',
          arguments: `
          observe.result(await tools.read_value({}));
          const items = [];
          for (let i = 0; i < 200000; i++) items.push({i});
          state.set('uncommitted', true);
          throw new Error('After heap growth.');
        `
        },
        input
      )
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      result: {
        images: [image],
        observations: [
          { type: 'tool_result', outcome: 'completed', result: { content: 'before-growth' } }
        ],
        data: {
          status: 'failed',
          error: {
            code: 'MAR_AGENT_CODE_FAILED',
            message: expect.stringContaining('After heap growth.')
          }
        }
      }
    });
    expect(commitState).toHaveBeenCalledOnce();
    const result = (failure as { result: ToolExecutionResult }).result;
    const replay = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
      input
    );
    expect(data(replay)).toMatchObject({ status: 'failed', cached: true });
    expect(replay.observations).toEqual(result.observations);
    expect(replay.images).toEqual(result.images);
  });

  it('yield ends the wait, not JavaScript execution, and later waits consume only new output', async () => {
    const host = await fixture();
    const first = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          'observe.text("first"); cell.yield_control(); await cell.sleep(30); observe.text("background");'
      },
      context()
    );
    expect(data(first)).toMatchObject({ status: 'running', output: 'first' });
    // No wait call is needed to let the JavaScript cell finish.
    await expect
      .poll(async () => (await host.listSessionResources('session')).codeCells?.[0]?.status)
      .toBe('completed');
    const next = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      { ...context(), executionId: 'second' }
    );
    expect(data(next)).toMatchObject({ status: 'completed', output: 'background', cached: false });
    expect(next.content).not.toContain('first');
    const cached = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(first).cellId } },
      context()
    );
    expect(data(cached)).toMatchObject({ status: 'completed', output: 'background', cached: true });
  });

  it('automatic yield and cancelled model waits retain the cell without consuming output', async () => {
    const host = await fixture();
    const started = await host.executeTool(
      {
        name: 'run_code',
        arguments: '// @options: {"yieldMs":0}\nawait cell.sleep(200); observe.text("retained");'
      },
      context()
    );
    const controller = new AbortController();
    const waiting = host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(started).cellId } },
      context(controller.signal)
    );
    controller.abort(new Error('cancel wait'));
    await expect(waiting).rejects.toThrow('cancel wait');
    const result = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(started).cellId } },
      context()
    );
    expect(data(result)).toMatchObject({ status: 'completed', output: 'retained' });
  });

  it('explicit termination saves state and clears the cell; Session cleanup invalidates ids', async () => {
    const host = await fixture();
    const commitState = vi.fn();
    const input = context();
    input.codeMode!.commitState = commitState;
    const started = await host.executeTool(
      {
        name: 'run_code',
        arguments:
          'state.set("never", true); observe.text("ready"); cell.yield_control(); await cell.sleep(30000);'
      },
      input
    );
    const result = await host.executeTool(
      { name: 'run_code_wait', arguments: { cellId: data(started).cellId, action: 'cancel' } },
      context()
    );
    expect(data(result).status).toBe('cancelled');
    expect(commitState).toHaveBeenCalledOnce();
    await host.disposeSessionResources('session');
    expect((await host.listSessionResources('session')).codeCells).toEqual([]);
    await expect(
      host.executeTool(
        { name: 'run_code_wait', arguments: { cellId: data(started).cellId } },
        context()
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_CELL_NOT_FOUND' });
  });

  it('enforces Session ownership, control-tool exclusion, failure status and bounded wait options', async () => {
    const host = await fixture();
    const started = await host.executeTool(
      {
        name: 'run_code',
        arguments: 'cell.yield_control(); await cell.sleep(20); throw new Error("after yield");'
      },
      context()
    );
    const wait = {
      name: 'run_code_wait',
      arguments: { cellId: data(started).cellId, action: 'poll' }
    };
    await expect(
      host.executeTool(wait, { ...context(), sessionId: 'other' })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_CELL_NOT_FOUND' });
    expect(data(await host.executeTool(wait, context())).status).toBe('failed');
    for (const arguments_ of [
      {},
      { action: null },
      { cellId: null, action: null },
      { cellId: 1, action: null },
      { cellId: '', action: null },
      { cellId: data(started).cellId, yieldMs: -1 },
      { cellId: data(started).cellId, yieldMs: limits.maxYieldMs + 1, action: null },
      { cellId: data(started).cellId, yieldMs: 0.5, action: null },
      { cellId: data(started).cellId, action: false },
      { cellId: data(started).cellId, action: 'unknown' }
    ])
      await expect(
        host.executeTool({ name: 'run_code_wait', arguments: arguments_ }, context())
      ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    await expect(
      host.executeTool({ name: 'run_code', arguments: '// @options: invalid\n1;' }, context())
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    await expect(
      host.executeTool({ name: 'run_code', arguments: 'await tools.run_code_wait({});' }, context())
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_NOT_AVAILABLE' });
  });

  it('ignores removed output options without clipping initial observations', async () => {
    const cells = new CodeCells();
    try {
      const initial = await cells.start(
        '// @options: {"maxOutputTokens":1}\n1',
        context(),
        async (_code, _context, output) => {
          output.text('preserved output');
          return { content: '' };
        }
      );
      expect(initial.truncated).toBe(false);
      expect((initial.data as { output: string }).output).toBe('preserved output');
    } finally {
      await cells.dispose();
    }
  });

  it('bounds running capacity and completed retention without model-adjustable replay budgets', async () => {
    const running = new CodeCells();
    const ctx = context();
    const finishers: (() => void)[] = [];
    try {
      for (let i = 0; i < limits.codeMaxConcurrentCells; i++)
        await running.start(
          '// @options: {"yieldMs":0}\n1',
          ctx,
          async (_code, _context, output) => {
            await new Promise<void>((resolve) => finishers.push(resolve));
            output.text('x'.repeat(1000));
            return { content: '' };
          }
        );
      await expect(running.start('1', ctx, async () => ({ content: '' }))).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_LIMIT'
      });
      finishers.forEach((finish) => finish());
      await expect
        .poll(() => running.snapshot('session').every((cell) => cell.status === 'completed'))
        .toBe(true);
      const cellId = running.snapshot('session')[0]!.cellId;
      await running.wait({ cellId }, ctx);
      const cached = await running.wait({ cellId, maxOutputTokens: 10 }, ctx);
      expect(cached.truncated).toBe(false);
      expect((cached.data as { output: string }).output).toBe('x'.repeat(1000));
      for (let i = 0; i < limits.codeMaxCompletedResults + 1; i++)
        await running.start('1', ctx, async () => ({ content: '' }));
      expect(running.snapshot('session')).toHaveLength(limits.codeMaxCompletedResults);
      await expect(running.wait({ cellId }, ctx)).rejects.toMatchObject({
        code: 'MAR_AGENT_CODE_CELL_NOT_FOUND'
      });
    } finally {
      finishers.forEach((finish) => finish());
      await running.dispose();
    }
  });

  it('shares a generous running limit across sessions and releases failed-cell capacity', async () => {
    const cells = new CodeCells();
    const finishers: (() => void)[] = [];
    const childContext = (index: number) => ({ ...context(), sessionId: `child-${index}` });
    const start = (ctx: ToolExecutionContext, fail = false) =>
      cells.start('// @options: {"yieldMs":0}\n1', ctx, async () => {
        await new Promise<void>((resolve) => finishers.push(resolve));
        if (fail) throw new Error('Expected cell failure.');
        return { content: '' };
      });
    try {
      expect(limits.codeMaxConcurrentCells).toBe(64);
      for (let index = 0; index < 4; index++) await start(childContext(index), index === 0);
      const parent = await start(context());
      expect(data(parent).status).toBe('running');
      for (let index = 5; index < limits.codeMaxConcurrentCells; index++)
        await start(childContext(index));
      await expect(start({ ...context(), sessionId: 'another-session' })).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_LIMIT',
        message: expect.stringContaining('shared running-cell limit (64)')
      });
      finishers[0]!();
      await expect.poll(() => cells.snapshot('child-0')[0]?.status).toBe('failed');
      const replacement = await start({ ...context(), sessionId: 'replacement' });
      expect(data(replacement).status).toBe('running');
      await expect(start(context())).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_LIMIT' });
    } finally {
      finishers.forEach((finish) => finish());
      await cells.dispose();
    }
  });

  it('retains the most recently completed cells rather than the most recently started cells', async () => {
    const cells = new CodeCells();
    let finish!: () => void;
    try {
      const slow = await cells.start(
        '// @options: {"yieldMs":0}\n1',
        context(),
        async (_source, _context, output) => {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          output.text('late completion');
          return { content: '' };
        }
      );
      const first = await cells.start('1', context(), async () => ({ content: '' }));
      for (let index = 1; index < limits.codeMaxCompletedResults; index++)
        await cells.start('1', context(), async () => ({ content: '' }));
      finish();
      await expect
        .poll(() => cells.snapshot('session').filter((cell) => cell.status === 'running').length)
        .toBe(0);
      expect(data(await cells.wait({ cellId: data(slow).cellId }, context())).output).toBe(
        'late completion'
      );
      await expect(cells.wait({ cellId: data(first).cellId }, context())).rejects.toMatchObject({
        code: 'MAR_AGENT_CODE_CELL_NOT_FOUND'
      });
      expect(cells.snapshot('session')).toHaveLength(limits.codeMaxCompletedResults);
    } finally {
      finish?.();
      await cells.dispose();
    }
  });

  it('expires terminal snapshots without read renewal and releases a cancelled initial wait', async () => {
    vi.useFakeTimers();
    const cells = new CodeCells();
    const controller = new AbortController();
    let finish!: () => void;
    const result = cells.start(
      '1;',
      context(controller.signal),
      async (_source, _context, output) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        output.text('kept');
        return { content: 'kept' };
      }
    );
    await Promise.resolve();
    controller.abort(new Error('initial wait cancelled'));
    await expect(result).rejects.toThrow('initial wait cancelled');
    const cellId = cells.snapshot('session')[0]!.cellId;
    await vi.advanceTimersByTimeAsync(limits.codeCompletedRetentionMs + 1);
    expect(cells.snapshot('session')[0]!.status).toBe('running');
    finish();
    const terminal = await cells.wait({ cellId }, context());
    expect(data(terminal).output).toBe('kept');
    const afterFormerDeadlineMs = 5 * 60_000 + 1;
    await vi.advanceTimersByTimeAsync(afterFormerDeadlineMs);
    expect(data(await cells.wait({ cellId }, context())).cached).toBe(true);
    await vi.advanceTimersByTimeAsync(limits.codeCompletedRetentionMs - afterFormerDeadlineMs - 1);
    expect(data(await cells.wait({ cellId }, context())).cached).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(cells.snapshot('session')).toEqual([]);
    await cells.dispose();
  });
});

it('preserves the observation order of mixed attachments for history eviction', async () => {
  const host = await fixture();
  const input = context();
  const audio = {
    mimeType: 'audio/mp4',
    resourceId: 'a'.repeat(64),
    byteSize: 128,
    durationSeconds: 1,
    sampleRate: 24000,
    channels: 1
  };
  const image = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
  input.codeMode = {
    supportsImages: true,
    tools: [readToolDefinition],
    invoke: async ({ arguments: args }) =>
      (args as { image?: boolean }).image
        ? { content: 'image', images: [image] }
        : { content: 'audio', media: [{ type: 'audio', audio }] }
  };
  const result = await host.executeTool(
    {
      name: 'run_code',
      arguments:
        'const sound=await tools.read({});const picture=await tools.read({image:true});observe.result(sound);observe.result(picture);observe.result(sound);observe.result(picture);'
    },
    input
  );
  expect(result.media?.map((part) => part.position)).toEqual([0, 2]);
  expect(result.images).toHaveLength(2);
  const replay = await host.executeTool(
    { name: 'run_code_wait', arguments: { cellId: data(result).cellId } },
    input
  );
  expect(replay.media).toEqual(result.media);
});

it('drains media by observation across yields and replays only the terminal batch', async () => {
  const host = await fixture();
  const input = context();
  const release = Promise.withResolvers<void>();
  const audio = {
    mimeType: 'audio/mp4',
    resourceId: 'a'.repeat(64),
    byteSize: 128,
    durationSeconds: 1,
    sampleRate: 24000,
    channels: 1
  };
  let count = 0;
  input.codeMode = {
    tools: [readToolDefinition],
    invoke: async () => {
      if (++count === 2) await release.promise;
      return { content: String(count), media: [{ type: 'audio', audio }] };
    }
  };
  const first = await host.executeTool(
    {
      name: 'run_code',
      arguments: `observe.result(await tools.read({})); await cell.yield_control(); observe.result(await tools.read({}));`
    },
    input
  );
  release.resolve();
  const wait = { name: 'run_code_wait', arguments: { cellId: data(first).cellId } };
  const last = await host.executeTool(wait, input);
  const cached = await host.executeTool(wait, input);
  for (const item of [first, last, cached]) {
    expect(item.media).toEqual([
      { type: 'audio', audio, position: 0, observationId: item.observations![0]!.id }
    ]);
    expect(item.content).not.toContain(audio.resourceId);
  }
  expect(last.media).not.toEqual(first.media);
  expect(cached.media).toEqual(last.media);
  expect(data(cached).cached).toBe(true);
});
