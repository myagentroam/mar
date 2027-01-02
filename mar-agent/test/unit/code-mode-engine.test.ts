import { describe, expect, it, vi } from 'vitest';
import {
  applyCodeModeStateMutations,
  codeModeSnapshot,
  restoreCodeModeSnapshot
} from '../../src/session/code-state.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import { parseCellSource } from '../../src/tools/code-mode/native-parser.js';
import { parseCodeInput } from '../../src/tools/code-mode/source.js';
import { createQuickJSEngine } from '../../src/tools/code-mode/quickjs-engine.js';
import type { QuickJSEngine } from '../../src/tools/code-mode/quickjs-contract.js';
import { BoundedTextOutput } from '../../src/tools/code-mode/text-output.js';

async function executeFull(
  code: string,
  overrides: Partial<Parameters<QuickJSEngine['execute']>[0]> = {}
) {
  const engine = await createQuickJSEngine({
    coreModuleUrl: import.meta.resolve('quickjs-emscripten-core'),
    variantModuleUrl: new URL('../../vendor/quickjs/runtime/index.mjs', import.meta.url).href
  });
  const output: string[] = [];
  const originalBytes: number[] = [];
  try {
    const result = await engine.execute({
      code,
      tools: ['echo'],
      parameterlessTools: [],
      state: [],
      signal: new AbortController().signal,
      limits: {
        memoryBytes: 8_388_608,
        stackBytes: 262_144,
        timeoutMs: 100,
        outputBytes: 4096,
        stateEntries: TOOL_EXECUTION_LIMITS.codeStateMaxEntries,
        stateMutations: TOOL_EXECUTION_LIMITS.codeStateMaxMutations,
        stateKeyBytes: 256,
        stateValueBytes: 65_536,
        stateTotalBytes: TOOL_EXECUTION_LIMITS.codeStateMaxTotalBytes,
        sleepMs: 30_000
      },
      onToolCall: async (call) => ({ content: 'echo', data: call.arguments }),
      onObserve: (observation) => {
        if (observation.type !== 'value') return;
        output.push(observation.value);
        originalBytes.push(observation.originalBytes);
      },
      onYield: () => undefined,
      ...overrides
    });
    return { output, originalBytes, ...result };
  } finally {
    await engine.dispose();
  }
}

async function execute(
  code: string,
  overrides: Partial<Parameters<QuickJSEngine['execute']>[0]> = {}
) {
  return (await executeFull(code, overrides)).output;
}

describe('QuickJS async iterator completion', () => {
  it('awaits iterator cleanup on break and propagates a rejected return in QuickJS', async () => {
    const output = await execute(
      `
      const order = [];
      const values = {
        [Symbol.asyncIterator]() { return this; },
        async next() { return { value: 1, done: false }; },
        async return() {
          order.push('return');
          await Promise.resolve();
          order.push('cleanup');
          throw Error('closed');
        }
      };
      try { for await (const value of values) break; }
      catch (error) { order.push(error.message); }
      order.push('after');
      observe.text(order.join(','));`
    );
    expect(output).toEqual(['return,cleanup,closed,after']);
  });

  it('finishes an async generator before leaving a loop and keeps it exhausted', async () => {
    const output = await execute(`
      const log = [];
      async function* values() {
        try { yield 1; yield 2; }
        finally { await 0; log.push('finally'); }
      }
      const iterator = values();
      for await (const value of iterator) { log.push(value); break; }
      log.push('after', (await iterator.next()).done);
      observe.text(log.join(','));`);
    expect(output).toEqual(['1,finally,after,true']);
  });

  it('does not call return on natural exhaustion', async () => {
    const output = await execute(`
      const empty = {
        [Symbol.asyncIterator]() { return this; },
        async next() { return { done: true }; },
        async return() { throw Error('unexpected close'); }
      };
      for await (const value of empty) throw Error('unexpected value');
      observe.text('done');`);
    expect(output).toEqual(['done']);
  });
});

it('does not close an iterator when next throws during array or argument spread', async () => {
  const output = await execute(`
      const log = [];
      const values = {
        [Symbol.iterator]() { return this; },
        next() { throw Error('next failed'); },
        return() { log.push('closed'); return {}; }
      };
      try { [...values]; } catch (error) { log.push(error.message); }
      try { Math.max(...values); } catch (error) { log.push(error.message); }
      observe.text(log.join(','));`);
  expect(output).toEqual(['next failed,next failed']);
});

describe('Code Mode string expressions', () => {
  async function runCell(code: string) {
    const {
      program: { code: js, ...options }
    } = parseCodeInput(code);
    const output = await execute(js, options);
    return JSON.parse(output[0]!);
  }

  it('returns ordered UTF-16 spans without executing or rewriting scanned source', () => {
    const raw = "<<'界'\r\n}) /* ${notCode} 😀\r\n界";
    const source = [
      'throw new Error(); // never evaluated',
      'const 合法 = true;',
      'const f = (a = ' +
        raw +
        '.trim()) => [a, /"not data"/, "🙂", `outer${`inner${"k"}end`}last`];',
      'const mask = 2 << 1;'
    ].join('\r\n');
    const limits = { maxTokens: 1024, maxDepth: 128 };
    const result = parseCellSource(source, limits);
    expect(result.error).toBeUndefined();
    expect(result.ranges.map((r) => [r.kind, source.slice(r.start, r.end)])).toEqual([
      ['heredoc', raw],
      ['string', '"🙂"'],
      ['template', 'outer'],
      ['template', 'inner'],
      ['string', '"k"'],
      ['template', 'end'],
      ['template', 'last']
    ]);
    expect(parseCellSource(source + ' let bad = ;', limits).ranges).toEqual([]);
    expect(parseCellSource(source, limits)).toEqual(result);
  });

  it('keeps the bridge bounded with a large hidden tool catalog', async () => {
    const tools = Array.from({ length: 10000 }, (_, i) => 'tool_' + i);
    const called: string[] = [];
    const out = await execute(
      `const name='tool_9999';const f=tools[name];await f({});observe.text([f===tools[name],Object.keys(tools)]);`,
      {
        tools,
        listedTools: ['tool_0'],
        onToolCall: async (c) => {
          called.push(c.name);
          return { content: 'ok' };
        }
      }
    );
    expect(called).toEqual(['tool_9999']);
    expect(JSON.parse(out[0]!)).toEqual([true, ['tool_0']]);
  });

  it('keeps binary shifts in arrow defaults distinct from raw operands during lookahead', async () => {
    const code = [
      'const of = 3;',
      "const f = (a = `2` << '1', b = of << 1, c = ({return: 4}).return << '1',",
      "d = `prefix${<<'RAW'",
      '})] /* raw',
      'RAW.trim()}`) => [a,b,c,d];',
      'observe.text(f());'
    ].join('\n');
    const parsed = parseCellSource(code, { maxTokens: 1024, maxDepth: 128 });
    expect(parsed.error).toBeUndefined();
    expect(parsed.heredocs).toBe(1);
    expect(await runCell(code)).toEqual([4, 6, 8, 'prefix})] /* raw']);
  });

  it('compiles the original source, including parenthesis lookahead, without extending dynamic JS', async () => {
    const code = [
      "const f = (arg = <<'K'",
      '})] /* raw',
      'K.trim()) => arg;',
      "const g = () => <<'Y'",
      'source',
      'Y.trim();',
      'const bad="return <<\'X\'\\nbody\\nX;";',
      'const denied = thunk=>{try {thunk();return false;}catch(e){return e instanceof SyntaxError;}};',
      'observe.text([f(), g.toString().includes("<<\'Y\'"),denied(()=>Function(bad)),denied(()=>eval(bad.slice(7))),denied(()=>(0,eval)(bad.slice(7))),denied(()=>(async()=>{}).constructor(bad))]);'
    ].join('\n');
    expect(parseCodeInput(code).program.code).toBe(code);
    expect(await runCell(code)).toEqual(['})] /* raw', true, true, true, true, true]);
  });

  it('passes literal fields, assignments and defaults through QuickJS to a tool', async () => {
    const body = '`${unsafe}` \\n "\u2028\u2029\r\n';
    const code = [
      "let x = <<'X'\nfirst\nX",
      "x += <<'X'\nsecond\nX",
      "var v = <<'V'\nother\nV",
      "const obj = {x, v, body: <<'B'\n" + body + 'B',
      ", empty: <<'E'\nE\n};",
      "obj.field = <<'D'\nfield\nD",
      "obj['other'] ??= /* default */\n<<'D'\nfallback\nD",
      "const {missing = <<'D'\ndefault\nD\n} = obj;",
      "let y; y = <<'Y'\nassigned\nY",
      "observe.text((await tools.echo({obj, missing, y, input: <<'B'\n" + body + 'B\n})).data);'
    ].join('\n');
    expect(await runCell(code)).toEqual({
      obj: {
        x: 'first\nsecond\n',
        v: 'other\n',
        body,
        empty: '',
        field: 'field\n',
        other: 'fallback\n'
      },
      missing: 'default\n',
      y: 'assigned\n',
      input: body
    });
  });

  it('leaves same-line expression continuations and statement boundaries to JavaScript', async () => {
    const code = [
      "const a = <<'A'",
      ' a ',
      'A.trim(); // comment',
      "const b = <<'B'",
      'b',
      'B ; const n = 1;',
      "const c = <<'C'",
      'c',
      'C',
      ';',
      "const d = <<'D'",
      'd',
      'D + n;',
      "const e = {value: <<'E'",
      'e',
      'E};',
      "const f = [<<'F'",
      'f',
      "F, <<'F'",
      'g',
      'F];',
      "observe.text([a,b,c,d,e.value,f,<<'G'",
      'h',
      'G?.[0]]);'
    ].join('\r\n');
    expect(await runCell(code)).toEqual([
      'a',
      'b\r\n',
      'c\r\n',
      'd\r\n1',
      'e\r\n',
      ['f\r\n', 'g\r\n'],
      'h'
    ]);
  });

  it.each(['\n', '\r\n'])(
    'does not borrow a later same-tag block’s standalone close (%j)',
    async (nl) => {
      const code = [
        "const a = <<'T'",
        'first',
        'T;',
        "const b = <<'T'",
        'second',
        'T',
        ';',
        'observe.text([a,b]);'
      ].join(nl);
      const scan = parseCellSource(code, { maxTokens: 1024, maxDepth: 128 });
      expect(scan.ranges.map((r) => code.slice(r.start, r.end))).toEqual([
        "<<'T'" + nl + 'first' + nl + 'T',
        "<<'T'" + nl + 'second' + nl + 'T'
      ]);
      expect(await runCell(code)).toEqual(['first' + nl, 'second' + nl]);
    }
  );

  it('handles a repeated opener on the closing line without matching other tags', async () => {
    const code = [
      "const a = [<<'界'",
      'first',
      "界.trim(), <<'界'  ",
      'second',
      '界',
      '];',
      'observe.text(a);'
    ].join('\n');
    expect(await runCell(code)).toEqual(['first', 'second\n']);
    const body = "T;\ncat <<'OTHER'\nOTHER\n";
    expect(await runCell("observe.text([<<'T'\n" + body + 'T\n]);')).toEqual([body]);
  });

  it('resolves consecutive inline tags without confusing later exact delimiters', () => {
    const inline = "void <<'T'\nx\nT;\n".repeat(3000);
    const { program } = parseCodeInput(inline + "void <<'U'\nU;\nliteral\nU\n;");
    expect(program.code).toContain('U;\nliteral\n');
  });

  it('does not terminate on identifier prefixes, ordinary prose or indentation', async () => {
    const body = 'TXT_more\nTXTin\nTXT42\nTXT$\nTXT中文\nTXT prose\nTXT ttim\n TXT;\n';
    expect(await runCell("observe.text([<<'TXT'\n" + body + 'TXT\n]);')).toEqual([body]);
  });

  it('leaves identifier continuations in the body before an inline delimiter', async () => {
    const body = 'TXT_more\nTXTin\nTXT42\nTXT$\nTXT中文\nTXT\u0301\n TXT;\n';
    expect(await runCell("observe.text([<<'TXT'\n" + body + 'TXT]);')).toEqual([body]);
  });

  it('keeps an exact closing line authoritative over statement-like body text', async () => {
    const body = "T.trim();\nT; throw Error('not code');\n";
    expect(await runCell("observe.text([<<'T'\n" + body + 'T\n]);')).toEqual([body]);
  });

  it('keeps binary keywords, comments and the following line in their JS contexts', async () => {
    expect(
      await runCell(
        [
          "const key = <<'K'",
          'key',
          'K in {"key\\n":true};',
          "const value = <<'V'",
          'v',
          'V /* comment */ instanceof String;',
          "const word = <<'W'",
          'word',
          'W; // ordinary comment',
          'observe.text([key,value,word]);'
        ].join('\n')
      )
    ).toEqual([true, false, 'word\n']);
  });

  it('lets JavaScript decide continuations, precedence and shift operands', async () => {
    const code = [
      "const a = <<'A'\nabc\nA\n[1], n = 2;",
      "function read(x = <<'T'\narg\nT\n) { return <<'T'\nreturn\nT\n+ x; }",
      "function* gen() { yield <<'T'\nyield\nT\n}",
      "const fn = () => <<'T'\narrow\nT\n.trim();",
      "const result = [a, fn(), read(), gen().next().value, n <<'1'",
      ", n << <<'S'\n2\nS",
      ", true ? <<'T'\nyes\nT\n: 'no', `${<<'T'\ntemplate\nT\n}`];",
      "result.push(<<'T'\nlast\nT\n); observe.text(result);"
    ].join('\n');
    expect(await runCell(code)).toEqual([
      'b',
      'arrow',
      'return\narg\n',
      'yield\n',
      4,
      8,
      'yes\n',
      'template\n',
      'last\n'
    ]);
  });
});

describe('restricted Code Mode engine', () => {
  it('retires staggered tool replies before the guest finishes Promise.all', async () => {
    const result = await execute(
      'const replies = await Promise.all([1, 2, 3].map(id => tools.echo({id}))); observe.text(replies.map(r => r.content).join(","));',
      {
        onToolCall: async ({ callId }) => {
          for (let i = 0; i < Number(callId); i++) await Promise.resolve();
          return { content: callId };
        }
      }
    );
    expect(result).toEqual(['1,2,3']);
  });

  it('retains UTF-8 display tails without replenishing the separate model capture', () => {
    const display = new BoundedTextOutput(7, '\n', 'tail');
    const model = new BoundedTextOutput(7);
    for (const output of [display, model]) {
      output.append('old😀');
      output.append('new😀');
    }
    expect(display.drain()).toEqual({
      text: 'new😀',
      originalBytes: 15,
      retainedBytes: 7,
      droppedBytes: 8
    });
    expect(model.drain().text).toBe('old😀');
    display.append('latest😀');
    model.append('latest😀');
    expect(display.snapshot()).toEqual({
      text: 'est😀',
      originalBytes: 10,
      retainedBytes: 7,
      droppedBytes: 3
    });
    expect(model.snapshot()).toEqual({
      text: '',
      originalBytes: 10,
      retainedBytes: 0,
      droppedBytes: 10
    });
  });
  describe('WASM memory growth during Promise jobs', () => {
    const limits = {
      memoryBytes: 33_554_432,
      stackBytes: 524_288,
      timeoutMs: 5000,
      outputBytes: 4096,
      stateEntries: TOOL_EXECUTION_LIMITS.codeStateMaxEntries,
      stateMutations: 128,
      stateKeyBytes: 256,
      stateValueBytes: 65_536,
      stateTotalBytes: 1_048_576,
      sleepMs: 30_000
    };
    const allocate = `
      const items = [];
      for (let i = 0; i < 200000; i++) items.push({ i });
    `;

    it('reads promise handles from the current heap when creation grows WASM', async () => {
      const { QuickJSWASMModule } = await import('quickjs-emscripten-core');
      const original = QuickJSWASMModule.prototype.newRuntime;
      let grew = false;
      const spy = vi
        .spyOn(QuickJSWASMModule.prototype, 'newRuntime')
        .mockImplementationOnce(function (this: InstanceType<typeof QuickJSWASMModule>, options) {
          const runtime = original.call(this, options);
          // Force growth between allocating the two out-pointers and consuming them.
          const { ffi, module } = runtime as unknown as {
            ffi: { QTS_NewPromiseCapability: (...args: number[]) => number };
            module: { HEAPU8: Uint8Array; _malloc(n: number): number; _free(p: number): void };
          };
          const create = ffi.QTS_NewPromiseCapability;
          ffi.QTS_NewPromiseCapability = (...args) => {
            const result = create.apply(ffi, args);
            ffi.QTS_NewPromiseCapability = create;
            const before = module.HEAPU8.byteLength;
            const p = module._malloc(before);
            grew = module.HEAPU8.byteLength > before;
            module._free(p);
            return result;
          };
          return runtime;
        });
      try {
        expect(await execute('observe.text((await tools.echo({})).content)', { limits })).toEqual([
          'echo'
        ]);
        expect(grew).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it.each(['result', 'text'])(
      'retains original results through %s and releases the grown heap',
      async (method) => {
        const observations: string[] = [];
        const result = await executeFull(
          `
          { const before = await tools.echo({ before: true });
          if ('image' in observe) throw Error('Unexpected image helper');
          observe.${method}(before);
          ${allocate}
          observe.text(items.length);
          observe.${method}(before);
          observe.${method}(await tools.echo({ after: true }));
          state.set('done', true); }
        `,
          {
            limits,
            onObserve: (observation) => {
              if (observation.type === 'tool_result') observations.push(observation.operationId);
              else if (observation.type === 'value') observations.push(observation.value);
            }
          }
        );
        expect(observations).toEqual(['1', '200000', '1', '2']);
        expect(result.stateMutations).toEqual([{ operation: 'set', key: 'done', value: true }]);
      }
    );

    it('preserves guest failures instead of replacing them with a disposal assertion', async () => {
      await expect(
        execute(`await tools.echo({}); ${allocate} throw new Error('After growth.');`, { limits })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED', message: 'After growth.' });
    });

    it('rejects copies and retains edited result identity after heap growth', async () => {
      const seen: string[] = [];
      await executeFull(
        `
        const result = await tools.echo({value:1});
        ${allocate}
        try { observe.result({...result}); } catch (error) { observe.text(error.code); }
        result.data.value = 2;
        observe.result(result); observe.text(result.data.value);
      `,
        {
          limits,
          onObserve(o) {
            if (o.type === 'tool_result') seen.push(o.operationId);
            else if (o.type === 'value') seen.push(o.value);
          }
        }
      );
      expect(seen).toEqual(['MAR_AGENT_TOOL_INPUT_INVALID', '1', '2']);
    });
  });

  it.each([
    { source: 'const broken = {offset: 1, 230};', location: 'Line 1, column 31.' },
    {
      source: '\nconst valid = 1;\nconst broken = {offset: 1, 230};',
      location: 'Line 3, column 31.'
    },
    {
      source: '// header\r\nconst broken = {offset: 1, 230};',
      location: 'Line 2, column 31.'
    },
    { source: '// header\rconst broken = {offset: 1, 230};', location: 'Line 2, column 31.' },
    { source: '// header\u2028const broken = {offset: 1, 230};', location: 'Line 2, column 31.' },
    {
      source: 'const text = "你😀";\rconst broken = {offset: 1, 230};',
      location: 'Line 2, column 31.'
    },
    {
      source: 'const broken = {offset: 1, 230};\rconst after = 1;',
      location: 'Line 1, column 31.'
    },
    { source: 'const broken = {', location: 'Line 1, column 17.' }
  ])(
    'reports syntax errors against the submitted source: $location',
    async ({ source, location }) => {
      const failure = await execute(source).catch((error) => error);
      expect(failure).toMatchObject({
        code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
        message: expect.stringContaining('No tools were executed.')
      });
      expect(failure.message).toContain(location);
      expect(failure.message).not.toContain('code-mode.js');
    }
  );

  it.each(['text("private-value");', 'console.log("private-value");'])(
    'explains the observation API without exposing source or adding aliases: %s',
    async (source) => {
      const failure = await execute(source).catch((error) => error);
      expect(failure).toMatchObject({
        code: 'MAR_AGENT_CODE_FAILED',
        message: expect.stringContaining('observe.text(value)')
      });
      expect(failure.message).toContain('is not defined');
      expect(failure.message).not.toContain('private-value');
    }
  );

  it('preserves unrelated reference errors without guessing a recovery action', async () => {
    await expect(execute('throw new ReferenceError("Unrelated failure.");')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_FAILED',
      message: 'Unrelated failure.'
    });
  });

  it('explains undefined original-result observations without invoking tools', async () => {
    let calls = 0;
    await expect(
      execute('observe.result(undefined);', {
        onToolCall: async () => {
          calls++;
          return { data: {} };
        }
      })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      message: expect.stringMatching(/received undefined.*observe\.text\(value\)/)
    });
    expect(calls).toBe(0);
  });

  it.each([
    {
      source: 'observe.text({ exitCode: undefined, status: "running", stderr: undefined });',
      expected: '{"status":"running"}'
    },
    {
      source:
        'observe.text({ nested: { optional: undefined, value: 1 }, "": undefined, empty: { missing: undefined } });',
      expected: '{"nested":{"value":1},"empty":{}}'
    },
    {
      source: 'observe.text([undefined, , { optional: undefined, value: 2 }, [undefined]]);',
      expected: '[null,null,{"value":2},[null]]'
    }
  ])(
    'normalizes optional undefined values in derived text: $expected',
    async ({ source, expected }) => {
      expect(await execute(source)).toEqual([expected]);
    }
  );

  it('normalizes undefined returned by toJSON once per field without changing scalar text', async () => {
    expect(
      await execute(`
      const keys = [];
      const optional = { toJSON(key) { keys.push(key); return undefined; } };
      observe.text({ optional, value: 1 });
      observe.text([optional]);
      observe.text(keys);
      observe.text(undefined);
    `)
    ).toEqual(['{"value":1}', '[null]', '["optional","0"]', 'undefined']);
  });

  it.each([
    {
      source: 'observe.text({ items: [{ invalid: () => 1 }] });',
      path: '$["items"][0]["invalid"]',
      type: 'function'
    },
    {
      source: 'observe.text({ items: [1n] });',
      path: '$["items"][0]',
      type: 'bigint'
    },
    {
      source: 'observe.text({ "private-value": "not echoed", items: [Symbol("secret")] });',
      path: '$["items"][0]',
      type: 'symbol'
    }
  ])('locates non-JSON observation values at $path', async ({ source, path, type }) => {
    const failure = await execute(source).catch((error) => error);
    expect(failure).toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      message: expect.stringContaining(`${path} has type ${type}`)
    });
    expect(failure.message).toContain('null');
    expect(failure.message).not.toContain('not echoed');
    expect(failure.message).not.toContain('secret');
  });

  it('bounds the field path in non-JSON observation errors', async () => {
    const failure = await execute(
      'observe.text({["x".repeat(10000)]: { invalid: () => 1 }});'
    ).catch((error) => error);
    expect(failure.code).toBe('MAR_AGENT_TOOL_INPUT_INVALID');
    expect(failure.message).toContain('has type function');
    expect(failure.message.length).toBeLessThan(500);
  });

  it.each(['unexpected end of string', 'invalid redefinition of lexical identifier'])(
    'does not attach a compiler repair to a runtime error: %s',
    async (message) => {
      await expect(
        execute(`throw new SyntaxError(${JSON.stringify(message)});`)
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_CODE_FAILED',
        message
      });
    }
  );

  it('reserves the compiler error code for failures before execution', async () => {
    await expect(
      execute(
        'throw Object.assign(new SyntaxError("Runtime failure."), {code:"MAR_AGENT_CODE_SYNTAX_ERROR"});'
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED', message: 'Runtime failure.' });
  });

  it('does not use runtime exception fields to invent compiler source locations', async () => {
    await expect(
      execute(
        'throw Object.assign(new SyntaxError("Runtime failure."), {fileName:"code-mode.js",lineNumber:123});'
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED', message: 'Runtime failure.' });
  });

  it.each([
    { source: 'const broken = {offset: 1, 230};', line: 1, column: 31 },
    { source: 'const broken = {', line: 1, column: 17 },
    {
      source: 'const privateText = "你😀";\rconst broken = {offset: 1, 230};',
      line: 2,
      column: 31
    },
    { source: '// private-body\u2028const broken = {offset: 1, 230};', line: 2, column: 31 },
    { source: '// private-body\u2029const broken = {offset: 1, 230};', line: 2, column: 31 },
    { source: 'const text = "你😀";\r\nconst broken = {offset: 1, 230};', line: 2, column: 31 },
    {
      source: 'const text = "你😀"; const broken = {offset: 1, 230};',
      line: 1,
      column: 50,
      caret: 51
    },
    { source: '\tconst broken = {offset: 1, 230};', line: 1, column: 32, caret: 34 },
    { source: 'const broken = {\r\n', line: 2, column: 1 }
  ])(
    'locates compilation failure at $line:$column in the submitted source',
    async ({ source, line, column, caret: expectedCaret }) => {
      const error = await execute(source).catch((error) => error);
      expect(error.code).toBe('MAR_AGENT_CODE_SYNTAX_ERROR');
      expect(error.message).toContain(`Line ${line}, column ${column}.`);
      expect(error.message).toContain(`${line} | `);
      expect(error.message).toContain('^');
      expect(error.message).toContain(source.split(/\r\n|[\r\n\u2028\u2029]/u)[line - 1]!.trim());
      expect(error.message).not.toContain('<source omitted>');
      expect(error.message).not.toContain('<character omitted>');
      expect(error.message).not.toContain('at code-mode');
      expect(error.message.length).toBeLessThan(800);
      const lines = error.message.split('\n');
      const caret = lines.at(-1).indexOf('^') - `${line} | `.length;
      expect(caret).toBe(expectedCaret ?? column - 1);
    }
  );

  it('keeps the caret in bounded compiler diagnostics for long source lines', async () => {
    const error = await execute(`${' '.repeat(20000)}const broken = {offset: 1, 230};`).catch(
      (error) => error
    );
    expect(error.message).toContain('Line 1, column 20031.');
    expect(error.message).toContain('…');
    expect(error.message).toContain('const broken = {offset: 1, 230};');
    expect(error.message).toContain('^');
    expect(error.message.length).toBeLessThan(800);
  });

  it('does not classify echoed source text as an engine memory failure', async () => {
    const error = await execute('const message = "out of memory"; const broken = {x: 1, 2};').catch(
      (error) => error
    );
    expect(error.code).toBe('MAR_AGENT_CODE_SYNTAX_ERROR');
    expect(error.message).toContain('out of memory');
  });

  it('explains unterminated strings using the submitted source and no internal filename', async () => {
    const error = await execute('const message = "hello;').catch((error) => error);
    expect(error).toMatchObject({ code: 'MAR_AGENT_CODE_SYNTAX_ERROR' });
    expect(error.message).toContain('Unterminated string or template literal.');
    expect(error.message).toContain('No tools were executed.');
    expect(error.message).toContain('1 | const message = "hello;');
    expect(error.message).not.toContain('code-mode.js');
  });

  it('keeps arrays, state and observations strict for parameterless tools', async () => {
    for (const code of [
      'await tools.echo([undefined]);',
      'state.set("invalid", undefined);',
      'observe.result(undefined);'
    ]) {
      let calls = 0;
      await expect(
        execute(code, {
          parameterlessTools: ['echo'],
          onToolCall: async () => {
            calls++;
            return { data: {} };
          }
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
      expect(calls).toBe(0);
    }
  });

  it('preserves literal source interpolation syntax in JSON-escaped tool arguments', async () => {
    const text = 'literal `${id}` / None / "quotes" / \\ / 你😀\n';
    const calls: unknown[] = [];
    await execute(`await tools.echo({text:${JSON.stringify(text)}});`, {
      onToolCall: async (call) => {
        calls.push(call.arguments);
        return { data: {} };
      }
    });
    expect(calls).toEqual([{ text }]);
  });

  it('does not repair malformed command keys or execute tools before compilation succeeds', async () => {
    let calls = 0;
    await expect(
      execute('await tools.echo({command": "echo harmless"});', {
        onToolCall: async () => {
          calls++;
          return { content: '' };
        }
      })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
      message: expect.stringContaining('No tools were executed.')
    });
    expect(calls).toBe(0);
  });

  it('streams serialized objects larger than the guest heap without allocating the complete JSON string', async () => {
    const result = await executeFull(
      'observe.text(Array(64).fill("x".repeat(250000))); state.set("done",true);',
      {
        limits: {
          memoryBytes: 8_388_608,
          stackBytes: 262_144,
          timeoutMs: 5000,
          outputBytes: 4096,
          stateEntries: TOOL_EXECUTION_LIMITS.codeStateMaxEntries,
          stateMutations: 128,
          stateKeyBytes: 256,
          stateValueBytes: 65_536,
          stateTotalBytes: 1_048_576,
          sleepMs: 30_000
        }
      }
    );
    expect(result.output[0]).toHaveLength(4096);
    expect(result.originalBytes).toEqual([16_000_193]);
    expect(result.stateMutations).toHaveLength(1);
  });

  it('keeps JSON escaping, toJSON and Unicode intact in streamed text', async () => {
    const source = `({a:["你😀\\n\\"\\\\",true,null,Infinity],b:{toJSON(key){return key;}},c:new String("boxed")})`;
    const result = await executeFull(
      `const value=${source}; observe.text(value); observe.text(JSON.stringify(value));`
    );
    expect(result.output[0]).toBe(result.output[1]);
    expect(result.originalBytes[0]).toBe(Buffer.byteLength(result.output[0]!));
  });

  it('does not expose the trusted text sink through caller introspection', async () => {
    const result = await execute(
      'observe.text({toJSON(){try { return this.toJSON.caller.caller.arguments[1]; } catch { return "blocked"; }}});'
    );
    expect(result).toEqual(['"blocked"']);
  });
  it('imports UTF-8 JSON as data independently of guest JSON.parse', async () => {
    const data = { text: '\0😀\u2028\ud800', ['__proto__']: { v: 1 }, values: [null, true, -2.5] };
    const output = await execute(
      `JSON.parse=()=>{throw Error('replaced')};
      const r=await tools.echo({}); observe.text([r.data.text,r.data.__proto__.v,r.data.values]);`,
      { onToolCall: async () => ({ data }) }
    );
    expect(JSON.parse(output[0]!)).toEqual([data.text, 1, data.values]);
  });

  it('bridges concurrent JSON results and rejects tools with stable diagnostics', async () => {
    expect(
      await execute(`
      const result = await Promise.all([tools.echo({value: 1}), tools.echo({value: 2})]);
      observe.text(result.map(item => item.data.value));
    `)
    ).toEqual(['[1,2]']);
    expect(
      await execute(
        `
      try { await tools.echo({}); } catch (error) { observe.text(error.code); }
    `,
        {
          onToolCall: async () => {
            throw Object.assign(new Error('denied'), { code: 'DENIED' });
          }
        }
      )
    ).toEqual(['DENIED']);
  });

  it('exposes an awaitable tool result that can be consumed with then', async () => {
    expect(
      await execute(`
        const call = tools.echo({value: 1});
        observe.text(call instanceof Promise);
        await call.then(result => observe.text(result.data.value));
      `)
    ).toEqual(['false', '1']);
  });

  it.each(['node:fs', 'node:child_process', 'data:text/javascript,export default 1', './local.js'])(
    'denies every module specifier: %s',
    async (specifier) => {
      expect(
        await execute(`
        try { await import(${JSON.stringify(specifier)}); } catch (error) { observe.text(error.code); }
      `)
      ).toEqual(['MAR_AGENT_CODE_IMPORT_DENIED']);
    }
  );

  it('does not expose Host APIs through constructors or eval', async () => {
    expect(
      await execute(`
      observe.text(Function("return typeof process")());
      observe.text(eval("typeof console"));
      observe.text([typeof require, typeof Buffer, typeof fetch, typeof WebAssembly,
        typeof SharedArrayBuffer, typeof Atomics, typeof TextEncoder, typeof TextDecoder]);
    `)
    ).toEqual([
      'undefined',
      'undefined',
      '["undefined","undefined","undefined","undefined","undefined","undefined","undefined","undefined"]'
    ]);
  });

  it('keeps completed nested edits on timeout without executing more jobs', async () => {
    const saved = vi.fn();
    await expect(
      execute('state.task={step:1}; state.task.step++; while(true){}', { onFailureState: saved })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_TIMEOUT' });
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0]?.[0].stateMutations.at(-1)).toEqual({
      operation: 'set',
      key: 'task',
      value: { step: 2 }
    });
  });

  it('does not retry a rejected state encoding as cancellation cleanup', async () => {
    const saved = vi.fn();
    await expect(
      execute(
        `
        state.task = {step: 1};
        let visits = 0;
        state.task.extra = new Proxy({}, {
          ownKeys() {
            if (++visits === 1) throw Error('rejected');
            return [];
          }
        });
      `,
        { onFailureState: saved }
      )
    ).rejects.toThrow('rejected');
    expect(saved.mock.calls[0]?.[0].stateMutations).toEqual([
      { operation: 'set', key: 'task', value: { step: 1 } }
    ]);
  });

  it('saves nested edits after an interrupted flush at a suspension point', async () => {
    const saved = vi.fn();
    let cancel = false;
    await expect(
      execute(
        'state.task={step:1,inc:x=>x+1}; state.task.step++; cell.yield_control(); await cell.sleep(10)',
        {
          onYield: () => {
            cancel = true;
          },
          interrupted: () => cancel,
          onFailureState: saved
        }
      )
    ).rejects.toThrow();
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0]?.[0].stateMutations.at(-1)).toMatchObject({
      key: 'task',
      kind: 'tree',
      value: [{ step: 2 }, [['inc']]]
    });
  });

  it('interrupts synchronous loops and busy guest job queues', async () => {
    await expect(execute('while (true) {}')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_TIMEOUT'
    });
    await expect(execute('while (true) { await Promise.resolve(); }')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_TIMEOUT'
    });
  });

  it.each(['success', 'failure'] as const)(
    'excludes asynchronous tool waiting from the execution budget (%s)',
    async (outcome) => {
      const output = await execute(
        `
        try { await tools.echo({}); observe.text("success"); }
        catch (error) { observe.text(error.code); }
        const end = Date.now() + 5; while (Date.now() < end) {}
        observe.text("continued");
      `,
        {
          onToolCall: async () => {
            await new Promise((resolve) => setTimeout(resolve, 160));
            if (outcome === 'failure')
              throw Object.assign(new Error('Tool failed.'), { code: 'FAILURE' });
            return { content: 'ok' };
          }
        }
      );
      expect(output).toEqual([outcome === 'success' ? 'success' : 'FAILURE', 'continued']);
    }
  );

  it('excludes cancellable sleep from the execution budget', async () => {
    expect(
      await execute(
        'await cell.sleep(160); const end = Date.now() + 5; while (Date.now() < end) {} observe.text("awake");'
      )
    ).toEqual(['awake']);
  });

  it('charges guest callbacks entered while delivering a rejected Host tool', async () => {
    await expect(
      execute(
        `
      Object.defineProperty(Error.prototype, "code", {set() { while (true) {} }});
      await tools.echo({});
    `,
        {
          onToolCall: async () => {
            throw new Error('Tool failed.');
          }
        }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_TIMEOUT' });
  });

  it('accumulates guest execution across asynchronous tool waits', async () => {
    const output: string[] = [];
    await expect(
      execute(
        `
      function work() { const end = Date.now() + 60; while (Date.now() < end) {} }
      work();
      await tools.echo({});
      observe.text("resumed");
      work();
    `,
        {
          onToolCall: async () => {
            await new Promise((resolve) => setTimeout(resolve, 160));
            return { content: 'ok' };
          },
          onObserve: (observation) => {
            if (observation.type === 'value') output.push(observation.value);
          }
        }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_TIMEOUT' });
    expect(output).toEqual(['resumed']);
  });

  it('bounds guest memory and recursion', async () => {
    await expect(
      execute('const values = []; while (true) { values.push(new Array(10000).fill(1)); }', {
        limits: {
          memoryBytes: 8_388_608,
          stackBytes: 262_144,
          timeoutMs: 5000,
          outputBytes: 4096,
          stateEntries: TOOL_EXECUTION_LIMITS.codeStateMaxEntries,
          stateMutations: 128,
          stateKeyBytes: 256,
          stateValueBytes: 65_536,
          stateTotalBytes: 1_048_576,
          sleepMs: 30_000
        }
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_MEMORY_LIMIT' });
    await expect(execute('function recur() { return recur(); } recur();')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_FAILED'
    });
  });

  it('rejects unresolved work and unsupported values but truncates ordinary text', async () => {
    await expect(execute('await new Promise(() => {});')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_INCOMPLETE'
    });
    const invoked: unknown[] = [];
    const result = await executeFull(
      'observe.text("x".repeat(5000)); await tools.echo({after:true}); state.set("done",true);',
      {
        onToolCall: async (call) => {
          invoked.push(call.arguments);
          return { content: 'ok' };
        }
      }
    );
    expect(result.output.join('')).toHaveLength(4096);
    expect(invoked).toEqual([{ after: true }]);
    expect(result.stateMutations).toHaveLength(1);
    await expect(execute('await tools.echo({value: 1n});')).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await expect(
      execute('await tools.echo({});', {
        onToolCall: async () => ({ content: 'bad', data: 1n })
      })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_ENGINE_FAILED',
      message: expect.stringMatching(/BigInt/)
    });
    await expect(
      execute('tools.echo({}); await cell.sleep(20); observe.text("done");')
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_INCOMPLETE'
    });
  });

  it('releases pending host callbacks safely on cancellation', async () => {
    const controller = new AbortController();
    let release!: (value: { content: string }) => void;
    const run = execute('await tools.echo({});', {
      signal: controller.signal,
      onToolCall: () => {
        controller.abort(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
        return new Promise((resolve) => {
          release = resolve;
        });
      }
    });
    await expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    release({ content: 'late' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('locks all global bindings while allowing state properties and no legacy output aliases', async () => {
    expect(
      await execute(`
        const names = ["tools", "observe", "state", "cell"];
        const before = Object.fromEntries(names.map(name => [name, {
          frozen: Object.isFrozen(globalThis[name]),
          writable: Object.getOwnPropertyDescriptor(globalThis, name).writable,
          configurable: Object.getOwnPropertyDescriptor(globalThis, name).configurable
        }]));
        try { observe.extra = 1; } catch {}
        try { globalThis.observe = {}; } catch {}
        try { delete globalThis.state; } catch {}
        observe.text({ before, extra: typeof observe.extra, aliases: [typeof out, typeof text, typeof image] });
      `)
    ).toEqual([
      JSON.stringify({
        before: Object.fromEntries(
          ['tools', 'observe', 'state', 'cell'].map((name) => [
            name,
            { frozen: name !== 'state', writable: false, configurable: false }
          ])
        ),
        extra: 'undefined',
        aliases: ['undefined', 'undefined', 'undefined']
      })
    ]);
  });

  it('does not emit the JavaScript return value as an observation', async () => {
    expect(await execute('observe.text("observed"); return "not observed";')).toEqual(['observed']);
  });

  it('lists state properties without restoring functions or touching keys on inspection', async () => {
    const result = await executeFull(
      `
      state.__proto__ = { n: 2 };
      state['add-one'] = n => n + 1;
      state.next = () => state['add-one'](state.__proto__.n);
      state.__proto__.n = 99;
      observe.text([state.next(), state.next === state.get('next')]);
      observe.text([Object.keys(state), 'bad' in state, state.keys()]);
      delete state.bad;
      delete state.__proto__;
      delete state['add-one'];
      observe.text(Object.keys(state));
    `,
      { state: [{ key: 'bad', kind: 'function', value: 'not valid source' }] }
    );
    const keys = ['bad', 'add-one', '__proto__', 'next'];
    expect(result.output).toEqual(['[100,true]', JSON.stringify([keys, true, keys]), '["next"]']);
  });

  it('allows any stored name to replace data or functions without exposing the bridge', async () => {
    expect(
      await execute(`
      for (const name of ['get','has','set','keys','delete','constructor','__proto__','fn','var']) {
        state[name] = null;
        if (state[name] !== null) throw Error(name);
        state[name] = x => x + 1;
        if (state[name](1) !== 2) throw Error(name);
        state[name] = 3;
        if (state[name] !== 3 || !delete state[name] || name in state) throw Error(name);
      }
      for (const write of [() => state.x = undefined, () => state.x = { f: Math.max },
        () => Object.defineProperty(state, 'x', {value: 3}), () => Object.freeze(state)]) {
        try { write(); } catch { continue; }
        throw Error('Expected a rejected write');
      }
      observe.text([Object.keys(state), delete state.missing, state.missing === undefined]);
    `)
    ).toEqual(['[[],true,true]']);
  });

  it('distinguishes unsupported state values from circular references', async () => {
    expect(
      await execute(`
        const cycle = {};
        cycle.self = cycle;
        for (const value of [undefined, { nested: Symbol() }, [1n], cycle]) {
          try { state.x = value; } catch (error) { observe.text(error.message); }
        }
      `)
    ).toEqual([
      'State cannot store undefined.',
      'State cannot store symbol.',
      'State cannot store bigint.',
      'State cannot store circular references.'
    ]);
  });

  it('shares 256 LRU slots across functions and data without evicting on type changes', async () => {
    const first = await executeFull(`
      for (let i=0; i<128; i++) {
        state['k'+i] = i;
        state['f'+i] = x => x + 1;
      }
    `);
    const state = restoreCodeModeSnapshot(
      codeModeSnapshot(applyCodeModeStateMutations([], first.stateMutations))
    );
    expect(state).toHaveLength(256);
    const next = await executeFull(
      `
      state.k0++; state.f1(1);
      state.extra = 10; state.helper = () => 11;
      observe.text([Object.keys(state).length, 'k1' in state, 'f0' in state, state.k0, state.f1(3)]);
      state.k2 = () => 13; state.f3 = 42;
      observe.text([Object.keys(state).length, state.f2(2), state.k2(), state.f3]);
    `,
      { state }
    );
    expect(next.output).toEqual(['[256,false,false,1,4]', '[256,3,13,42]']);
    expect(next.stateMutations.filter((m) => m.operation === 'set' && m.evictedKey)).toMatchObject([
      { key: 'extra', evictedKey: 'f0' },
      { key: 'helper', evictedKey: 'k1' }
    ]);
    const replay = applyCodeModeStateMutations(state, next.stateMutations);
    expect(replay.find((e) => e.key === 'k0')).toEqual({ key: 'k0', value: 1 });
    expect(replay.find((e) => e.key === 'k2')?.kind).toBe('function');
    expect(replay.find((e) => e.key === 'f3')).toEqual({ key: 'f3', value: 42 });
    expect(replay).toHaveLength(256);
  });

  it('lists an independent LRU key snapshot without restoring stored functions', async () => {
    const output = await execute(
      `
      const keys = state.keys();
      state.set('a', 1);
      state.set('b', () => 2);
      state.set('a', 3);
      observe.text([keys, state.keys()]);
      state.keys().pop();
      state.delete('bad');
      observe.text(state.keys());
    `,
      { state: [{ key: 'bad', kind: 'function', value: 'not valid source' }] }
    );
    expect(output).toEqual(['[["bad"],["bad","b","a"]]', '["b","a"]']);
  });

  it('preserves embedded NULs in function keys and source across cells', async () => {
    const key = 'fn\0suffix';
    const source = 'x => x //\0\n + 5';
    const first = await executeFull(`
      state.set('fn', 'unchanged');
      state.set(${JSON.stringify(key)}, eval(${JSON.stringify(source)}));
      observe.text([state.get('fn'), state.get(${JSON.stringify(key)})(1)]);
    `);
    expect(first.output).toEqual(['["unchanged",6]']);
    const entry = first.stateMutations.at(-1);
    expect(entry).toEqual({ operation: 'set', key, kind: 'function', value: source });
    if (entry?.operation !== 'set') throw new Error('Missing function mutation');
    expect(
      await execute(`observe.text(state.get(${JSON.stringify(key)})(2));`, { state: [entry] })
    ).toEqual(['7']);
  });

  it('reuses functions within a cell until replacement or deletion, never across cells', async () => {
    const first = await executeFull(`
      { state.set('fn', x => x + 1);
      const fn = state.get('fn');
      observe.text(fn === state.get('fn'));
      state.set('fn', x => x + 2);
      observe.text([fn !== state.get('fn'), state.get('fn')(3)]);
      state.delete('fn');
      observe.text(state.get('fn') === undefined);
      state.set('fn', x => x + 3);
      state.get('fn').local = 1; }
    `);
    expect(first.output).toEqual(['true', '[true,5]', 'true']);
    const last = first.stateMutations.at(-1);
    if (last?.operation !== 'set') throw new Error('Missing function mutation');
    expect(
      await execute(
        `
      const fn = state.get('fn');
      observe.text([fn === state.get('fn'), fn.local === undefined, fn(3)]);
    `,
        { state: [last] }
      )
    ).toEqual(['[true,true,6]']);
  });

  it('rejects non-function expressions in tagged snapshots without running them in the cell', async () => {
    const output = await execute(
      `
      try { state.get('bad'); } catch (error) { observe.text(error.code); }
      observe.text(state.get('valid')(2));
    `,
      {
        state: [
          { key: 'bad', kind: 'function', value: '(observe.text("unexpected"), () => 1)' },
          { key: 'valid', kind: 'function', value: 'class$ => class$ + 1' }
        ]
      }
    );
    expect(output).toEqual(['MAR_AGENT_TOOL_INPUT_INVALID', '3']);
  });

  it('keeps nested aliases, mixed arrays and literal metadata distinct through a checkpoint', async () => {
    const result = await executeFull(`
      const local={rows:[{n:2,fn:x=>x*3}], meta:{kind:'function',value:'not source'}};
      state.work=local;
      const {rows}=state.work;
      rows.push({name:'new'});
      rows[1].run=async x=>x+state.work.rows[0].n;
      delete rows[1].name;
      local.rows[0].n++;
      observe.text([state.work===local,rows[0].fn(4),await rows[1].run(2)]);
    `);
    expect(result.output).toEqual(['[true,12,5]']);
    const state = restoreCodeModeSnapshot(
      codeModeSnapshot(applyCodeModeStateMutations([], result.stateMutations))
    );
    expect(
      await execute(
        `const {rows,meta}=state.work;observe.text([rows[0].fn(5),await rows[1].run(1),'name' in rows[1],meta.value]);`,
        { state }
      )
    ).toEqual(['[15,4,false,"not source"]']);
  });

  it('drops nested closures on suspension without detaching live aliases', async () => {
    const first = await executeFull(`
      { const localOnly = 1;
      const makeProbe = () => () => typeof localOnly;
      state.job = { rows: [{}] };
      const job = state.job, row = job.rows[0];
      job.probe = makeProbe();
      row.probe = makeProbe();
      await cell.sleep(1);
      observe.text([job === state.job, row === state.job.rows[0], job.probe(), row.probe()]);
      const stable = job.probe;
      row.probe = makeProbe();
      await cell.sleep(1);
      observe.text([stable === job.probe, row.probe()]); }
    `);
    expect(first.output).toEqual(['[true,true,"undefined","undefined"]', '[true,"undefined"]']);
    const state = applyCodeModeStateMutations([], first.stateMutations);
    expect(
      await execute('observe.text([state.job.probe(), state.job.rows[0].probe()]);', { state })
    ).toEqual(['["undefined","undefined"]']);
  });

  it('restores only new function slots without rewriting unrelated state properties', async () => {
    expect(
      await execute(`
      { const localOnly = 1;
      state.job = { config: { value: 1 }, rows: [] };
      const job = state.job;
      Object.freeze(job.config);
      job.rows[2] = () => typeof localOnly;
      await cell.sleep(1);
      observe.text([job.rows[2](), 0 in job.rows, job.config.value]); }
    `)
    ).toEqual(['["undefined",false,1]']);
  });

  it('keeps the previous checkpoint when a later nested function cannot be restored', async () => {
    const saved = vi.fn();
    await expect(
      execute(
        `state.job = { step: 1 };
         state.job.step++;
         state.job.probe = () => 1;
         state.job.invalid = Math.max;
         await cell.sleep(1);`,
        { onFailureState: saved }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    expect(saved.mock.calls[0]?.[0].stateMutations).toEqual([
      { operation: 'set', key: 'job', value: { step: 1 } }
    ]);
  });

  it('rejects a malformed nested function before it can run in the caller', async () => {
    expect(
      await execute(`try{state.work;}catch(e){observe.text(e.code)}`, {
        state: [
          {
            key: 'work',
            kind: 'tree',
            value: [{ x: '(observe.text("unexpected"),()=>1)' }, [['x']]]
          }
        ]
      })
    ).toEqual(['MAR_AGENT_TOOL_INPUT_INVALID']);
  });

  it('keeps source-like data inert and only serializes genuine standalone functions', async () => {
    const result = await executeFull(`
      { const source = 'observe.text("unexpected")';
      state.set('str', source);
      state.set('obj', { kind: 'function', value: source });
      const fn = x => x + 1;
      fn.toString = () => source;
      Function.prototype.toString = () => source;
      state.set('fn', fn);
      observe.text([state.get('str') === source, state.get('obj').value === source, state.get('fn')(3)]);
      for (const invalid of [Math.max, fn.bind(null), { nested: Math.max }, class Test { static { observe.text('class'); } },
        Function('return 1;' + ' '.repeat(65536))]) {
        try { state.set('fn', invalid); } catch (error) { observe.text(error.code); }
      }
      observe.text(state.get('fn')(4)); }
    `);
    expect(result.output).toEqual([
      '[true,true,4]',
      'class',
      ...Array(5).fill('MAR_AGENT_TOOL_INPUT_INVALID'),
      '5'
    ]);
    expect(result.stateMutations).toHaveLength(3);
  });

  it('round-trips 256 keys and allows replacement or explicit deletion at capacity', async () => {
    const first = await executeFull(`
      for (let i = 0; i < 256; i++) state.set('k' + i, i);
      state.set('k0', -1); state.set('k0', 0); observe.text(state.get('k0'));
    `);
    expect(first.output).toEqual(['0']);
    expect(first.stateMutations).toHaveLength(256);
    const state = restoreCodeModeSnapshot(
      codeModeSnapshot(applyCodeModeStateMutations([], first.stateMutations))
    );
    expect(state).toHaveLength(256);
    const next = await executeFull(
      `
      state.get('k0');
      state.set('k1', 123);
      state.has('k2'); state.get('missing');
      { const keys = state.keys();
      observe.text([keys[0], keys.slice(-2)]); }
      state.set('extra', 1);
      observe.text([state.keys().length, state.has('k2'), state.keys().slice(0,3), state.get('k0')]);
      state.delete('k255');
      state.set('last', 2);
    `,
      { state }
    );
    expect(next.output).toEqual(['["k2",["k0","k1"]]', '[256,false,["k3","k4","k5"],0]']);
    expect(next.stateMutations).toEqual([
      { operation: 'set', key: 'k1', value: 123 },
      { operation: 'set', key: 'extra', value: 1, evictedKey: 'k2' },
      { operation: 'delete', key: 'k255' },
      { operation: 'set', key: 'last', value: 2 }
    ]);
    expect(next.stateTouches).toEqual(['k1', 'extra', 'k0', 'last']);
    const replaced = await executeFull(
      `
      for(let i=0;i<256;i++) state.set('new'+i, i);
      observe.text([state.keys().length,state.has('k0'),state.has('new255')]);
    `,
      { state }
    );
    expect(replaced.stateMutations).toHaveLength(512);
    expect(replaced.output).toEqual(['[256,false,true]']);
    expect(applyCodeModeStateMutations(state, replaced.stateMutations)[0]?.key).toBe('new0');
  });

  it('evicts only after validation and releases the evicted function identity', async () => {
    const state = Array.from({ length: 256 }, (_, i) => ({
      key: 'k' + i,
      kind: 'function' as const,
      value: '() => 0'
    }));
    const result = await executeFull(
      `
      state.set('k0',()=>1);
      const fn=state.get('k0');
      try { state.set('bad', 'x'.repeat(65537)); } catch(e){ observe.text(e.code); }
      observe.text([state.keys().length,state.has('k1')]);
      for(let i=1;i<256;i++)state.get('k'+i);
      state.set('new',()=>0);
      observe.text([fn(),state.has('k0')]);
      state.set('k0',()=>2);
      observe.text(state.get('k0')());
    `,
      { state }
    );
    expect(result.output).toEqual(['MAR_AGENT_TOOL_INPUT_INVALID', '[256,true]', '[1,false]', '2']);
    expect(result.stateTouches).toHaveLength(256);
  });

  it('evicts multiple LRU entries for a byte-limited write and replays the same victims', async () => {
    const state = Array.from({ length: 128 }, (_, i) => ({
      key: 'k' + i,
      value: i > 0 && i <= 16 ? 'x'.repeat(65000) : ''
    }));
    state[127]!.value = 'x'.repeat(
      TOOL_EXECUTION_LIMITS.codeStateMaxTotalBytes - Buffer.byteLength(JSON.stringify(state))
    );
    const result = await executeFull(
      `
      try { state.xx = 'x'.repeat(65537); } catch (e) { observe.text(e.code); }
      observe.text([state.keys().length, state.keys()[0], state.has('xx')]);
      state.xx = 'x';
      observe.text([state.keys().length, state.keys()[0], state.keys().at(-1)]);
    `,
      { state }
    );
    expect(result.output).toEqual([
      'MAR_AGENT_TOOL_INPUT_INVALID',
      '[128,"k0",false]',
      '[127,"k2","xx"]'
    ]);
    expect(applyCodeModeStateMutations(state, result.stateMutations)).toEqual([
      ...state.slice(2),
      { key: 'xx', value: 'x' }
    ]);
  });

  it('charges exact UTF-8 snapshot bytes across replacement, eviction, deletion and re-insertion', async () => {
    const entry = { key: 'α', value: '💡\n' };
    const state = Array.from({ length: 16 }, (_, i) => ({
      key: String(i),
      value: 'x'.repeat(65000)
    }));
    const pad = { key: 'pad', value: '' };
    state.push(pad);
    pad.value = 'x'.repeat(
      TOOL_EXECUTION_LIMITS.codeStateMaxTotalBytes -
        Buffer.byteLength(JSON.stringify([...state, entry]))
    );
    const result = await executeFull(
      `
      state.set('α', '💡\\n');
      observe.text(state.keys().length); state.set('α', '💡\\n!');
      observe.text(state.get('α'));
      state.set('α', '');
      state.set('α', '💡\\n');
      state.delete('α');
      state.set('β', '💡\\n');
    `,
      { state }
    );
    expect(result.output).toEqual(['18', entry.value + '!']);
    const final = applyCodeModeStateMutations(state, result.stateMutations);
    expect(Buffer.byteLength(JSON.stringify(final))).toBe(
      TOOL_EXECUTION_LIMITS.codeStateMaxTotalBytes - Buffer.byteLength(JSON.stringify(state[0])) - 1
    );
  });

  it('checkpoints changes through native nested references', async () => {
    const result = await executeFull(
      `
        observe.text([state.has("count"), state.get("count")]);
        state.set("count", 2);
        state.set("nested", { ok: true });
        observe.text([state.has("count"), state.get("count"), state.delete("missing")]);
        { const copy = state.get("nested");
        copy.ok = false; }
        observe.text([state.get("missing") === undefined, state.get("nested").ok]);
        state.delete("old");
      `,
      {
        state: [
          { key: 'count', value: 1 },
          { key: 'old', value: true }
        ]
      }
    );
    expect(result.output).toEqual(['[true,1]', '[true,2,false]', '[true,false]']);
    expect(result.stateMutations).toEqual([
      { operation: 'set', key: 'count', value: 2 },
      { operation: 'set', key: 'nested', value: { ok: true } },
      { operation: 'delete', key: 'old' },
      { operation: 'set', key: 'nested', value: { ok: false } }
    ]);
  });

  it('exposes no guest catalog and preserves the captured tool surface', async () => {
    expect(
      await execute(`
        let legacyError;
        try { catalog.tools(); } catch (error) { legacyError = error.name; }
        let hiddenError;
        try { await tools.hidden({}); } catch (error) { hiddenError = error.code; }
        observe.text({
          legacyError,
          hasCatalog: Object.hasOwn(globalThis, 'catalog'),
          names: Object.keys(tools),
          hiddenError
        });
      `)
    ).toEqual([
      JSON.stringify({
        legacyError: 'ReferenceError',
        hasCatalog: false,
        names: ['echo'],
        hiddenError: 'MAR_AGENT_TOOL_NOT_AVAILABLE'
      })
    ]);
  });

  it('sleeps asynchronously and cancels a pending sleep', async () => {
    const started = Date.now();
    expect(await execute('await cell.sleep(20); observe.text("awake");')).toEqual(['awake']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);

    const controller = new AbortController();
    const pending = execute('await cell.sleep(30000);', { signal: controller.signal });
    setTimeout(
      () => controller.abort(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })),
      10
    );
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
describe('Session REPL', () => {
  it('detaches old aliases when replacing a restored binding before yielding', async () => {
    const state = [{ key: 'data', value: { v: 1 } }];
    const run = await executeFull(
      `
      {const old=data; data={v:2}; old.v=3; await cell.sleep(1);observe.text([data.v,old.v]);}
    `,
      { state }
    );
    expect(run.output).toEqual(['[2,3]']);
    expect(run.stateMutations).toEqual([{ operation: 'set', key: 'data', value: { v: 2 } }]);
  });

  it('keeps assigned values live until checkpoint, even if they cannot be restored', async () => {
    const state = [
      { key: 'x', value: 1 },
      { key: 'f', value: 2 },
      { key: 'r', value: 3 }
    ];
    const run = await executeFull(
      `
      x=Promise.resolve(7);
      f=((n)=>()=>n)(9);
      r=await tools.echo({ok:true});
      observe.text([await x,f(),r.data.ok]);
      observe.result(r);
    `,
      { state }
    );
    expect(run.output).toEqual(['[7,9,true]']);
    expect(applyCodeModeStateMutations(state, run.stateMutations)).toEqual([
      { key: 'r', value: { content: 'echo', data: { ok: true } } }
    ]);
  });

  it('does not turn unsupported mutations of a restored object into empty records', async () => {
    const state = [{ key: 'obj', value: { x: 1 } }];
    const run = await executeFull(
      'obj.value=Promise.resolve(4); await cell.sleep(1); observe.text(await obj.value)',
      { state }
    );
    expect(run.output).toEqual(['4']);
    expect(applyCodeModeStateMutations(state, run.stateMutations)).toEqual([]);
  });

  it('restores an assigned standalone function against the next cell rather than its old values', async () => {
    const state = [{ key: 'f', value: 0 }];
    const run = await executeFull('let n=2; f=()=>++n; await cell.sleep(1); observe.text(f())', {
      state
    });
    expect(run.output).toEqual(['3']);
    expect(
      await execute('observe.text(f())', {
        state: applyCodeModeStateMutations(state, run.stateMutations)
      })
    ).toEqual(['4']);
  });

  it('charges terminal binding serialization against the cell budget', async () => {
    await expect(
      execute(`
      state.value = {}; state.value.nested = new Proxy({}, { ownKeys() {
        const end = Date.now() + 300;
        while (Date.now() < end) {}
        return [];
      }});
    `)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_TIMEOUT' });
  });

  it('blocks host effects during suspension checkpoints but restores them on resume', async () => {
    const onYield = vi.fn();
    const onToolCall = vi.fn(async () => ({ content: 'ok' }));
    const result = await executeFull(
      `
      obj.extra = new Proxy({}, {ownKeys() {
        Promise.resolve().then(()=>observe.text('deferred')); observe.text('implicit'); cell.yield_control(); tools.echo({implicit:true}); return [];
      }});
      await cell.sleep(1);
      delete obj.extra;
      observe.text((await tools.echo({explicit:true})).content);
      cell.yield_control();
    `,
      { state: [{ key: 'obj', value: {} }], onToolCall, onYield }
    );
    expect(result.output).toEqual(['ok']);
    expect(onToolCall).toHaveBeenCalledOnce();
    expect(onYield).toHaveBeenCalledOnce();
  });

  it('never runs tools or emits output during terminal binding capture', async () => {
    const onToolCall = vi.fn();
    const result = await executeFull(
      `
      state.legacy = {}; state.legacy.trap = new Proxy({}, {ownKeys(){observe.text('legacy');tools.echo({});return []}});
      const hidden = { nested: new Proxy({}, { ownKeys() {
        observe.text("unexpected"); tools.echo({}); return [];
      }}) };
      const proxy = new Proxy({}, {});const invalid = NaN; const ok = 4;
    `,
      { onToolCall }
    );
    expect(onToolCall).not.toHaveBeenCalled();
    expect(result.output).toEqual([]);
    expect(result.stateMutations.map((change) => change.key)).not.toContain('invalid');
    expect(result.stateMutations.map((change) => change.key)).not.toContain('proxy');
    expect(result.stateMutations.map((change) => change.key)).not.toContain('hidden');
    expect(result.stateMutations).toContainEqual({ operation: 'set', key: 'ok', value: 4 });
  });

  it('uses real reads for LRU and discards unsupported nested values', async () => {
    const state = Array.from({ length: 256 }, (_, i) => ({ key: 'k' + i, value: i }));
    const result = await executeFull(
      'observe.text(k0); const extra=1; const unsupported={p:Promise.resolve(2)};',
      { state }
    );
    expect(result.stateMutations).toEqual([
      { operation: 'set', key: 'extra', value: 1, evictedKey: 'k1' }
    ]);
  });
  it('resolves restored helpers against the current tool directory, never saved handles', async () => {
    const first = await executeFull(
      'async function call(){return (await tools.echo({n:1})).content}'
    );
    const state = applyCodeModeStateMutations([], first.stateMutations);
    expect(await execute('observe.text(await call())', { state })).toEqual(['echo']);
    const invoke = vi.fn();
    expect(
      await execute('try{await call()}catch(e){observe.text(e.code)}', {
        state,
        tools: [],
        onToolCall: invoke
      })
    ).toEqual(['MAR_AGENT_TOOL_NOT_AVAILABLE']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('continues ordinary variables and edits through waits and fresh contexts', async () => {
    const first = await executeFull(`
      const prefix = 'item'; let count = 0; var rows = []; const config = {nested:{enabled:true}};
      function append() { if (config.nested.enabled) rows.push(prefix + ++count); }
    `);
    let state = applyCodeModeStateMutations([], first.stateMutations);
    const second = await executeFull(
      'append(); await cell.sleep(1); config.nested.enabled=false; append()',
      { state }
    );
    state = applyCodeModeStateMutations(state, second.stateMutations);
    const third = await executeFull(
      `
      observe.text([count, rows, config.nested.enabled]);
      count += 3; rows = []; config.nested.enabled=true; await cell.sleep(1); append();
    `,
      { state }
    );
    expect(third.output).toEqual(['[1,["item1"],false]']);
    state = applyCodeModeStateMutations(state, third.stateMutations);
    expect(
      await execute('append(); observe.text([count, rows, config.nested.enabled])', { state })
    ).toEqual(['[6,["item5","item6"],true]']);
  });

  it('resolves live top-level bindings, including destructuring, across fresh engines', async () => {
    const first = await executeFull(`
      const {base} = {base: 2}; let [n] = [1]; var bag = {items: []};
      {const local = 42;}
      function sum() { return base + n; }
      const double = x => x * 2;
      async function calc() { return double(sum()); }
    `);
    const state = applyCodeModeStateMutations([], first.stateMutations);
    const second = await executeFull(
      `
      const base = 6; n++; bag.items.push(await calc());
      observe.text([sum(), typeof local, bag.items]);
    `,
      { state }
    );
    expect(second.output).toEqual(['[8,"undefined",[16]]']);
    expect(
      await execute('observe.text([await calc(),bag.items])', {
        state: applyCodeModeStateMutations(state, second.stateMutations)
      })
    ).toEqual(['[16,[16]]']);
  });

  it('checkpoints initialized bindings on throw without rerunning the cell', async () => {
    const saved = vi.fn();
    await expect(
      execute('const n = 5; function inc(x){return n+x} throw Error("stop"); const later=2;', {
        onFailureState: saved
      })
    ).rejects.toThrow('stop');
    const state = applyCodeModeStateMutations([], saved.mock.calls[0]![0].stateMutations);
    expect(await execute('observe.text([inc(3),typeof later])', { state })).toEqual([
      '[8,"undefined"]'
    ]);
  });

  it('does not resurrect old values when a replacement cannot persist', async () => {
    const prior = [{ key: 'result', value: 1 }];
    const next = await executeFull(
      'const result = Promise.resolve(42); const large="x".repeat(66000); const f=((a)=>()=>a)(1); const ok=3;',
      { state: prior }
    );
    expect(applyCodeModeStateMutations(prior, next.stateMutations)).toEqual([
      { key: 'ok', value: 3 }
    ]);
  });
});
