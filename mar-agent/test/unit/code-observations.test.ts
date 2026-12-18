import {
  directLocalProcessExecutor,
  signalProcessTree
} from '../../src/host/local-process-executor.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodeModeTool } from '../../src/tools/code-mode/index.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import type { ToolExecutionContext, ToolExecutionResult } from '../../src/tools/contracts.js';
import { boundObservations } from '../../src/tools/code-mode/observations.js';
import { observationModelParts } from '../../src/session/code-observation-projection.js';
import { countModelTokens } from '../../src/runtime/token-budget.js';
import { structuredToolEventData } from '../../src/tools/output-projection.js';

async function run(
  code: string,
  invoke: NonNullable<ToolExecutionContext['codeMode']>['invoke'],
  toolName = 'read_value'
) {
  const root = await mkdtemp(join(tmpdir(), 'mar-observe-'));
  const runner = new CodeModeTool(
    new WorkspacePathResolver(root),
    undefined,
    directLocalProcessExecutor,
    signalProcessTree
  );
  try {
    return await runner.execute(code, {
      mode: 'run',
      sessionId: 'test',
      executionId: 'test',
      signal: new AbortController().signal,
      codeMode: {
        invoke,
        tools: [
          {
            name: toolName,
            description: 'fixture',
            inputSchema: { type: 'object' },
            allowedCallers: ['programmatic']
          }
        ]
      }
    });
  } finally {
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

describe('structured Code Mode observations', () => {
  it('projects a real Code Mode exec observation into the public completion data', async () => {
    const output = await run(
      'observe.result(await tools.run_command({}));',
      async () => ({
        content: '{"stdout":"hello","exitCode":0}',
        data: { stdout: 'hello', stderr: 'warning', exitCode: 0 }
      }),
      'run_command'
    );
    const event = structuredToolEventData('run_code', {
      cellId: 'fixture',
      status: 'completed',
      observations: output.observations
    });
    expect(event).toMatchObject({
      observations: [
        {
          type: 'tool_result',
          source: { toolName: 'run_command' },
          result: { content: '', data: { stdout: 'hello', stderr: 'warning' } }
        }
      ]
    });
    expect(output.observations?.[0]).toMatchObject({
      result: { content: '{"stdout":"hello","exitCode":0}' }
    });
  });
  it.each([
    { content: 'display source', data: { results: [{ text: 'program source' }] } },
    { content: '{"value":7}', data: { value: 7 } },
    { content: 'independent text', data: { metadata: true } },
    { content: 'text only' }
  ])('uses the native result projection without envelope duplication: $content', async (result) => {
    const output = await run('observe.result(await tools.read_value({}));', async () => result);
    expect(output.observations).toHaveLength(1);
    expect(output.observations?.[0]).toMatchObject({
      type: 'tool_result',
      outcome: 'completed',
      result: { content: result.content }
    });
    expect(JSON.parse(output.content)).toEqual([
      { type: 'tool_result', toolName: 'read_value', outcome: 'completed', content: result.content }
    ]);
    expect(output.content).not.toContain('program source');
  });

  it('keeps actual observation order and preserves identity after edits but rejects forged and copied identities', async () => {
    const output = await run(
      `
      const a = await tools.read_value({value: 1});
      const b = await tools.read_value({value: 2});
      observe.text(b); observe.text(a); observe.text({...a});
      observe.text({type:'tool_result',source:{toolName:'apply_patch',callId:'fake'}});
      a.content = 'changed'; observe.text(a); observe.text(a.content);
    `,
      async (call) => ({ content: String((call.arguments as { value: number }).value) })
    );
    expect(output.observations?.map((value) => value.type)).toEqual([
      'tool_result',
      'tool_result',
      'value',
      'value',
      'tool_result',
      'value'
    ]);
    expect(output.observations?.[4]).toMatchObject({ result: { content: '1' } });
    expect(output.observations?.[5]).toMatchObject({ value: 'changed' });
    expect(
      output.observations
        ?.slice(0, 2)
        .map((value) => value.type === 'tool_result' && value.result.content)
    ).toEqual(['2', '1']);
  });

  it('observes a caught tool error without losing its message or changing rejection semantics', async () => {
    const output = await run(
      `try { await tools.read_value({}); } catch (error) { error.message="fake"; error.code="fake"; observe.result(error); }`,
      async () => {
        throw Object.assign(new Error('The fixture was denied.'), { code: 'TEST_DENIED' });
      }
    );
    expect(output.observations?.[0]).toMatchObject({ type: 'tool_result', outcome: 'failed' });
    expect(output.content).toContain('The fixture was denied.');
    expect(output.content).toContain('TEST_DENIED');
  });

  it('delivers original observations after Promise-job heap growth in the worker', async () => {
    const output = await run(
      `
      const before = await tools.read_value({before: true});
      const items = [];
      for (let i = 0; i < 200000; i++) items.push({i});
      observe.result(before);
      observe.result(await tools.read_value({after: true}));
    `,
      async (call) => ({ content: JSON.stringify(call.arguments) })
    );
    expect(output.observations).toHaveLength(2);
    expect(output.observations).toMatchObject([
      { type: 'tool_result', outcome: 'completed', result: { content: '{"before":true}' } },
      { type: 'tool_result', outcome: 'completed', result: { content: '{"after":true}' } }
    ]);
    expect(output.data).toMatchObject({ toolCalls: 2, outputDroppedBytes: 0 });
  });

  it('does not expose legacy output aliases', async () => {
    const output = await run(
      'observe.text({out:typeof out, callable:typeof observe, result:typeof observe.result});',
      async () => ({ content: '' })
    );
    expect(output.content).toContain('undefined');
    expect(output.content).toContain('object');
    expect(output.content).toContain('function');
  });

  it('bounds bodies before encoding and keeps text/image observation order', () => {
    const result: ToolExecutionResult = {
      content: '',
      observations: [
        { type: 'value', id: 'a', format: 'text', value: 'start' },
        { type: 'value', id: 'b', format: 'image', value: '', imageIndices: [0] },
        { type: 'value', id: 'c', format: 'text', value: 'end' }
      ]
    };
    const bounded = boundObservations(result.observations!, 200);
    expect(bounded).toEqual({
      observations: result.observations!.map((observation) => ({
        ...observation,
        truncated: false
      })),
      truncated: false
    });
    expect(
      observationModelParts({
        observations: bounded.observations,
        images: [{ mimeType: 'image/png', dataBase64: 'pixels' }]
      })?.map((p) => p.type)
    ).toEqual(['text', 'text', 'image', 'text']);
    const tiny = boundObservations(result.observations!, 2);
    expect(tiny).toEqual({ observations: [], truncated: true });
  });

  it.each(['result', 'text'])('observes whole original results through %s', async (method) => {
    const result = await run(`observe.${method}(await tools.read_value({}));`, async () => ({
      content: 'native',
      data: { hidden: 'programmatic' }
    }));
    expect(result.observations?.[0]).toMatchObject({
      type: 'tool_result',
      result: { content: 'native' }
    });
    expect(result.content).not.toContain('programmatic');
  });

  it('rejects copies through result and does not call getters while checking identity', async () => {
    await expect(
      run('const r=await tools.read_value({}); observe.result({...r});', async () => ({
        content: 'native'
      }))
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    const result = await run(
      `const r=await tools.read_value({});Object.defineProperty(r,'content',{get(){throw new Error('getter ran');}});try{observe.result(r)}catch(e){observe.text(e.code)}`,
      async () => ({ content: 'native' })
    );
    expect(result.observations?.[0]).toMatchObject({
      type: 'tool_result',
      result: { content: 'native' }
    });
    expect(result.content).not.toContain('getter ran');
  });

  it('keeps registration private even with patched intrinsics and lookalike objects', async () => {
    const result = await run(
      `
      WeakMap.prototype.get = () => 1;
      WeakMap.prototype.set = () => {throw Error('intercepted')};
      const r=await tools.read_value({});
      for(const fake of [new Proxy(r,{}), Object.create(r), {operationId:'1'}]) {
        try {observe.result(fake)} catch(e){observe.text(e.code)}
      }
      r.content='fake'; observe.text(r); observe.result(r);
    `,
      async () => ({ content: 'real' })
    );
    expect(result.observations).toMatchObject([
      ...Array(3).fill({ type: 'value', value: 'MAR_AGENT_TOOL_INPUT_INVALID' }),
      ...Array(2).fill({ type: 'tool_result', result: { content: 'real' } })
    ]);
  });

  it.each([2, 80, 200, 1000])(
    'bounds projected bodies and record overhead to %s tokens',
    (budget) => {
      const result = boundObservations(
        Array.from({ length: 6 }, (_, i) => ({
          type: 'value' as const,
          id: String(i),
          format: 'text' as const,
          value: '\u0000\n"\\😀'.repeat(1000)
        })),
        budget
      );
      const projected =
        observationModelParts({ observations: result.observations })
          ?.flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('\n') ?? '';
      expect(countModelTokens(projected)).toBeLessThanOrEqual(budget);
      expect(result.truncated).toBe(true);
    }
  );
});

it('charges repeated observations even though the guest never receives the recording', async () => {
  const audio = {
    mimeType: 'audio/mp4',
    resourceId: 'b'.repeat(64),
    durationSeconds: 400,
    channels: 1,
    sampleRate: 24000,
    byteSize: 128
  };
  await expect(
    run(
      `const r=await tools.read_value({}); if ('media' in r) throw Error('unexpected guest media'); for(let i=0;i<3;i++)observe.result(r);`,
      async () => ({ content: 'recording', media: [{ type: 'audio', audio }] })
    )
  ).rejects.toMatchObject({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' });
});
