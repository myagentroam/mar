import {
  records,
  modelContext,
  successfulRollout,
  requestProjection,
  plan
} from './support/context-gc-observations-fixture.js';
import { formatReadContextItem } from '../../src/prompts/read-context.js';
import { CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS as TEXT_PROTECTION_ROLLOUTS } from '../../src/session/context-gc-protection.js';
import { describe, expect, it } from 'vitest';
import {
  renderObservations,
  type CodeObservation
} from '../../src/session/code-observation-projection.js';
import type { ModelMessage } from '../../src/model/contracts.js';
import {
  codeObservationEvidence,
  retainedCodeInputs
} from '../../src/session/context-gc-observations.js';
import { contextGcMessageTokens } from '../../src/runtime/context/gc-tokens.js';
import { applyContextGcReplacementsToMessages } from '../../src/runtime/context/projection.js';
import {
  validateContextGcCheckpoint,
  parseContextGcCheckpoint
} from '../../src/session/context-gc-checkpoint.js';

function readOutput(path: string, body: string, index = 0): string {
  return formatReadContextItem(
    index,
    {
      path,
      encoding: 'utf-8',
      newline: 'lf',
      startLine: 1,
      endLine: 2,
      eof: true,
      truncated: false
    },
    body
  );
}

describe('Code Mode observation GC parity', () => {
  it('reclaims an observed nested read even while its parent cell remains active', () => {
    const { fixture } = scenario(false);
    for (const record of fixture.values) {
      const payload = record.payload as { toolName?: string; data?: { status: string } };
      if (record.type === 'tool.completed' && payload.toolName === 'run_code' && payload.data)
        payload.data.status = 'running';
    }
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
    const selected = plan(fixture.values);
    expect(
      selected?.draft.replacements.some((replacement) => replacement.kind === 'READ_OUTPUT_ITEMS')
    ).toBe(true);
    expect(
      selected?.draft.replacements.some(
        (replacement) =>
          replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === 'run_code'
      )
    ).toBe(false);
  });
  function scenario(observePatch = true, resultName?: string) {
    const fixture = records();
    modelContext(fixture.add, {
      role: 'tool_call',
      name: 'run_code',
      callId: 'code',
      content: '',
      arguments: 'observe.result(await tools.read({reads:[]}));',
      inputMode: 'freeform'
    });
    const observations: CodeObservation[] = [];
    const nested = (name: string, id: string, input: unknown, content: string, data?: unknown) => {
      fixture.add('tool.started', {
        type: 'tool.started',
        toolName: name,
        callId: id,
        parentCallId: 'code',
        input
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: name,
        callId: id,
        parentCallId: 'code',
        summary: 'done',
        truncated: false,
        ...(data ? { data } : {})
      });
      observations.push({
        type: 'tool_result',
        id: `obs-${id}`,
        source: { callId: id, toolName: name, input },
        outcome: 'completed',
        result: { content, truncated: false }
      });
    };
    nested(
      'read',
      'read',
      { reads: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      readOutput('src/a.ts', '1\t' + 'old source '.repeat(7000), 0) +
        '\n' +
        readOutput('src/b.ts', '1\tKEEP_B', 1)
    );
    nested(
      'apply_patch',
      'patch',
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Update File: src/b.ts\n@@\n KEEP_B\n*** End Patch',
      'PATCH_SUCCESS',
      {
        files: [{ path: 'src/a.ts', operation: 'modified', addedLines: 1, deletedLines: 1 }],
        totals: { files: 1, addedLines: 1, deletedLines: 1 }
      }
    );
    observations.push({ type: 'value', id: 'value', format: 'text', value: 'FINAL_ANALYSIS_KEEP' });
    const patch = observations.find(
      (value) => value.type === 'tool_result' && value.source.toolName === 'apply_patch'
    )!;
    const calls =
      patch.type === 'tool_result'
        ? [{ ...patch.source, status: 'completed' as const, result: { content: '' } }]
        : [];
    if (!observePatch) observations.splice(observations.indexOf(patch), 1);
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code',
      callId: 'code',
      summary: 'done',
      truncated: false,
      data: { cellId: 'cell', status: 'completed' }
    });
    const result = modelContext(fixture.add, {
      role: 'tool',
      callId: 'code',
      ...(resultName === undefined ? {} : { name: resultName }),
      content: renderObservations(observations),
      observations,
      calls
    });
    return { fixture, result, observations };
  }
  it.each(['running', 'failed', 'cancelled'])(
    'associates a completed nested observation with different event input while the cell is %s',
    (status) => {
      const { fixture, result, observations } = scenario();
      const started = fixture.values.find(
        (record) =>
          record.type === 'tool.started' &&
          (record.payload as { callId?: string }).callId === 'read'
      )!;
      (started.payload as { input: unknown }).input = {};
      const outer = fixture.values.find(
        (record) =>
          record.type === 'tool.completed' &&
          (record.payload as { toolName?: string }).toolName === 'run_code'
      )!;
      (outer.payload as { data: { status: string } }).data.status = status;
      const observation = observations[0];
      if (observation.type !== 'tool_result') throw new Error('Expected tool observation');
      expect(codeObservationEvidence(fixture.values, result, observation)?.callId).toBe('read');
    }
  );
  it('associates a successful observation when the outer tool emitted a failure', () => {
    const { fixture, result, observations } = scenario();
    const outer = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { toolName?: string }).toolName === 'run_code'
    )!;
    (outer as { type: string }).type = 'tool.failed';
    (outer.payload as { type: string }).type = 'tool.failed';
    const observation = observations[0];
    if (observation.type !== 'tool_result') throw new Error('Expected tool observation');
    expect(codeObservationEvidence(fixture.values, result, observation)?.callId).toBe('read');
    const nested = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { callId?: string }).callId === 'read'
    )!;
    (nested as { type: string }).type = 'tool.failed';
    (nested.payload as { type: string }).type = 'tool.failed';
    expect(codeObservationEvidence(fixture.values, result, observation)).toBeUndefined();
  });
  it('retains nested inputs from the matching cell call snapshot rather than the event projection', () => {
    const { fixture, result } = scenario(false);
    const read = fixture.values.find(
      (record) =>
        record.type === 'tool.started' && (record.payload as { callId?: string }).callId === 'read'
    )!;
    (read.payload as { input: unknown }).input = {};
    (result.payload as { calls: unknown[] }).calls.push({
      callId: 'read',
      toolName: 'read',
      status: 'completed',
      input: { reads: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      result: { content: 'PRIVATE_RESULT' }
    });
    expect(
      retainedCodeInputs(fixture.values, { callId: 'code', executionId: 'execution' })
    ).toContainEqual({
      callId: 'read',
      toolName: 'read',
      input: { reads: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] }
    });
    expect(
      JSON.stringify(
        retainedCodeInputs(fixture.values, { callId: 'code', executionId: 'execution' })
      )
    ).not.toContain('PRIVATE_RESULT');
  });
  it('associates retained wait snapshots with the correct cell, not a later unrelated cell', () => {
    const fixture = records();
    fixture.add('tool.started', {
      toolName: 'read',
      callId: 'nested',
      parentCallId: 'parent',
      input: { path: 'fallback' }
    });
    fixture.add('tool.completed', {
      toolName: 'run_code',
      callId: 'parent',
      data: { cellId: 'cell' }
    });
    for (const [id, cellId, path] of [
      ['wait-a', 'cell', 'correct'],
      ['wait-b', 'other', 'incorrect']
    ]) {
      fixture.add('tool.completed', {
        toolName: 'run_code_wait',
        callId: id,
        data: { cellId }
      });
      fixture.add('model.context', {
        role: 'tool',
        callId: id,
        content: '',
        calls: [{ callId: 'nested', toolName: 'read', status: 'completed', input: { path } }]
      });
    }
    expect(
      retainedCodeInputs(fixture.values, { callId: 'parent', executionId: 'execution' })
    ).toEqual([{ callId: 'nested', toolName: 'read', input: { path: 'correct' } }]);
  });
  it('uses a later direct wait for a nested process without treating another process as terminal', () => {
    const fixture = records();
    const command = 'nested '.repeat(1000);
    modelContext(fixture.add, {
      role: 'tool_call',
      name: 'run_code',
      callId: 'parent',
      content: '',
      arguments: { code: '' }
    });
    fixture.add('tool.started', {
      toolName: 'run_command',
      callId: 'nested',
      parentCallId: 'parent',
      input: { command }
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'nested',
      parentCallId: 'parent',
      data: { status: 'running', processId: 'nested-process', stdout: '', stderr: '' }
    });
    fixture.add('tool.completed', {
      toolName: 'run_code',
      callId: 'parent',
      data: { cellId: 'cell', status: 'running' }
    });
    modelContext(fixture.add, {
      role: 'tool',
      callId: 'parent',
      content: '',
      calls: [
        { callId: 'nested', toolName: 'run_command', status: 'completed', input: { command } }
      ]
    });
    const wait = (callId: string, processId: string, executionId = 'execution') => {
      fixture.add(
        'model.context',
        {
          role: 'tool_call',
          name: 'run_command_wait',
          callId,
          content: '',
          arguments: { processId }
        },
        executionId
      );
      fixture.add(
        'tool.completed',
        {
          type: 'tool.completed',
          toolName: 'run_command_wait',
          callId,
          truncated: false
        },
        executionId
      );
      fixture.add(
        'model.context',
        {
          role: 'tool',
          name: 'run_command_wait',
          callId,
          content: JSON.stringify({ status: 'completed', processId, stdout: '', stderr: '' })
        },
        executionId
      );
    };
    const selected = (activeProcessIds: ReadonlySet<string> = new Set()) =>
      retainedCodeInputs(
        fixture.values,
        { callId: 'parent', executionId: 'execution' },
        {
          activeProcessIds,
          inputMode: 'json',
          evidenceMature: () => true
        }
      );
    wait('other-wait', 'other-process');
    expect(JSON.stringify(selected())).toContain(command);
    wait('right-wait', 'nested-process');
    expect(JSON.stringify(selected())).not.toContain(command);
    wait('right-wait', 'other-process', 'later-execution');
    expect(JSON.stringify(selected())).not.toContain(command);
    modelContext(fixture.add, {
      role: 'tool_call',
      name: 'run_command_wait',
      callId: 'cached-failed',
      content: '',
      arguments: { processId: 'nested-process' }
    });
    fixture.add('tool.failed', {
      type: 'tool.failed',
      toolName: 'run_command_wait',
      callId: 'cached-failed'
    });
    modelContext(fixture.add, { role: 'tool', callId: 'cached-failed', content: 'poll failed' });
    expect(JSON.stringify(selected())).not.toContain(command);
    expect(JSON.stringify(selected(new Set(['nested-process'])))).toContain(command);
  });
  it.each([false, true])(
    'scans unrelated lifecycle records linearly with real nested exec=%s',
    (withNestedExec) => {
      const accesses = [100, 200, 400].map((count) => {
        const fixture = records();
        if (withNestedExec) {
          modelContext(fixture.add, {
            role: 'tool_call',
            name: 'run_code',
            callId: 'parent',
            content: '',
            arguments: { code: 'run_command' }
          });
          fixture.add('tool.started', {
            toolName: 'run_command',
            callId: 'nested-exec',
            parentCallId: 'parent',
            input: { command: 'x'.repeat(5000) }
          });
          fixture.add('tool.completed', {
            type: 'tool.completed',
            toolName: 'run_command',
            callId: 'nested-exec',
            parentCallId: 'parent',
            data: { status: 'completed', processId: 'p', stdout: '', stderr: '' }
          });
        }
        fixture.add('tool.completed', {
          toolName: 'run_code',
          callId: 'parent',
          data: { cellId: 'cell' }
        });
        if (withNestedExec)
          fixture.add('model.context', {
            role: 'tool',
            callId: 'parent',
            content: '',
            calls: [
              {
                callId: 'nested-exec',
                toolName: 'run_command',
                status: 'completed',
                input: { command: 'x'.repeat(5000) }
              }
            ]
          });
        for (let i = 0; i < count; i++) {
          fixture.add('model.context', {
            role: 'tool_call',
            name: 'run_command',
            callId: `other-${i}`,
            arguments: { command: 'echo unrelated' },
            content: ''
          });
          fixture.add('tool.completed', { toolName: 'run_command', callId: `other-${i}` });
          fixture.add('model.context', {
            role: 'tool',
            callId: `other-${i}`,
            content: '',
            ...(i % 2 === 0
              ? {
                  calls: [
                    { callId: `nested-${i}`, toolName: 'read', status: 'completed', input: {} }
                  ]
                }
              : {})
          });
        }
        let reads = 0;
        const observed = fixture.values.map(
          (record) =>
            new Proxy(record, {
              get(target, key, receiver) {
                if (key === 'type' || key === 'sequence') reads++;
                return Reflect.get(target, key, receiver);
              }
            })
        );
        const inputs = retainedCodeInputs(
          observed,
          { callId: 'parent', executionId: 'execution' },
          {
            activeProcessIds: new Set(),
            inputMode: 'json',
            evidenceMature: () => true
          }
        );
        if (withNestedExec) {
          expect(inputs).toHaveLength(1);
          expect(JSON.stringify(inputs)).not.toContain('x'.repeat(5000));
        } else expect(inputs).toEqual([]);
        expect(reads).toBeLessThan(fixture.values.length * 40);
        return reads;
      });
      expect(accesses[2]).toBeLessThan(accesses[1]! * 2.2);
      expect(accesses[1]).toBeLessThan(accesses[0]! * 2.2);
    }
  );
  it('does not let a later observation delay an older stale read and patch input', () => {
    const { fixture, result, observations } = scenario(false);
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
      fixture.add('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
      modelContext(fixture.add, {
        role: 'provider',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'coding',
        content: '',
        item: { type: 'reasoning', id: `reason-${i}`, encrypted_content: 'opaque', summary: [] }
      });
      fixture.add('usage.updated', {
        type: 'usage.updated',
        inputTokens: 6000,
        contextInputTokens: 6000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });
      fixture.add('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
    }
    modelContext(fixture.add, {
      role: 'tool_call',
      name: 'run_code_wait',
      callId: 'wait',
      content: '',
      arguments: { cellId: 'cell' }
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code_wait',
      callId: 'wait',
      data: { cellId: 'cell', status: 'completed' }
    });
    const late = observations[0];
    if (late.type !== 'tool_result') throw new Error('Expected tool observation');
    const delayed = [{ ...late, id: 'late-read' }];
    const lateResult = modelContext(fixture.add, {
      role: 'tool',
      name: 'run_code_wait',
      callId: 'wait',
      observations: delayed,
      content: renderObservations(delayed)
    });
    const planned = plan(fixture.values, 'OPENAI_RESPONSES');
    expect(planned).toBeDefined();
    expect(
      planned!.draft.replacements.some(
        (replacement) =>
          replacement.kind === 'READ_OUTPUT_ITEMS' &&
          replacement.target.sequence === result.sequence
      )
    ).toBe(true);
    expect(
      planned!.draft.replacements.some(
        (replacement) => replacement.target.sequence === lateResult.sequence
      )
    ).toBe(false);
  });
  it.each(['running', 'failed', 'cancelled'])(
    'accepts successful nested observations from a %s cell but rejects a failed nested result',
    (status) => {
      const { fixture } = scenario(false);
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const planned = plan(fixture.values)!;
      expect(planned).toBeDefined();
      const completed = fixture.values.find(
        (record) =>
          record.type === 'tool.completed' &&
          (record.payload as { toolName: string }).toolName === 'run_code'
      )!;
      (completed.payload as { data: { status: string } }).data.status = status;
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned.draft,
        checkpointId: 'nonterminal-cell',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      fixture.add('code.cell.completed', { cellId: 'cell', status: 'completed' });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      const nested = fixture.values.find(
        (record) =>
          record.type === 'tool.completed' &&
          (record.payload as { callId?: string }).callId === 'read'
      )!;
      (nested as { type: string }).type = 'tool.failed';
      (nested.payload as { type: string }).type = 'tool.failed';
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeUndefined();
    }
  );
  it.each([
    undefined,
    {},
    { files: [{ path: 'src/a.ts' }], totals: { files: 1, addedLines: 1, deletedLines: 1 } }
  ])('retains patch inputs without valid durable file evidence: %j', (data) => {
    const { fixture } = scenario(false);
    const completed = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { toolName: string }).toolName === 'apply_patch'
    )!;
    (completed.payload as { data?: unknown }).data = data;
    expect(
      retainedCodeInputs(fixture.values, { callId: 'code', executionId: 'execution' })
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: 'patch', toolName: 'apply_patch' })
      ])
    );
  });
  it('drops successful patch inputs only with validated file evidence', () => {
    const { fixture } = scenario(false);
    expect(
      retainedCodeInputs(fixture.values, { callId: 'code', executionId: 'execution' })
    ).toEqual([expect.objectContaining({ callId: 'read', toolName: 'read' })]);
    fixture.add('tool.failed', { callId: 'patch', toolName: 'apply_patch', parentCallId: 'code' });
    expect(
      retainedCodeInputs(fixture.values, { callId: 'code', executionId: 'execution' })
    ).toEqual(expect.arrayContaining([expect.objectContaining({ callId: 'patch' })]));
  });
  it.each(
    ['cell', 'unrelated-cell'].flatMap((cellId) =>
      [undefined, 'run_code_wait'].map((resultName) => ({ cellId, resultName }))
    )
  )(
    'matches retained observation evidence only to its own wait cell: $cellId, name=$resultName',
    ({ cellId, resultName }) => {
      const { fixture, result, observations } = scenario(false);
      const initial = fixture.values.find(
        (record) =>
          record.type === 'tool.completed' &&
          (record.payload as { toolName: string }).toolName === 'run_code'
      )!;
      (initial.payload as { data: { status: string } }).data.status = 'running';
      const payload = result.payload as ModelMessage;
      const calls = payload.calls;
      payload.observations = [];
      payload.calls = [];
      payload.content = renderObservations([]);
      modelContext(fixture.add, {
        role: 'tool_call',
        name: 'run_code_wait',
        callId: 'wait',
        content: '',
        arguments: { cellId }
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code_wait',
        callId: 'wait',
        truncated: false,
        data: { cellId, status: 'completed' }
      });
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'wait',
        ...(resultName === undefined ? {} : { name: resultName }),
        content: renderObservations(observations),
        observations,
        ...(calls === undefined ? {} : { calls })
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const planned = plan(fixture.values);
      if (cellId !== 'cell') {
        expect(planned).toBeUndefined();
        return;
      }
      expect(planned?.draft.replacements.some((r) => r.kind === 'READ_OUTPUT_ITEMS')).toBe(true);
      const original = requestProjection(fixture.values);
      const projected = applyContextGcReplacementsToMessages(
        original.messages,
        original.messageSources,
        planned!.draft.replacements
      );
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned!.draft,
        checkpointId: 'retained-observation',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      expect(requestProjection(structuredClone(fixture.values))).toEqual(projected);
      const wait = projected.messages.find(
        (value) => value.role === 'tool' && value.callId === 'wait'
      );
      expect(wait).toMatchObject({ observations: expect.any(Array) });
      expect(wait?.name).toBe(resultName);
    }
  );
  it.each(
    [true, false].flatMap((observePatch) =>
      [undefined, 'run_code'].flatMap((resultName) =>
        ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'].map((modelProtocol) => ({
          observePatch,
          resultName,
          modelProtocol
        }))
      )
    )
  )(
    'reclaims and restores stale read items with observed patch=$observePatch, result name=$resultName and protocol=$modelProtocol',
    ({ observePatch, resultName, modelProtocol }) => {
      const { fixture, observations } = scenario(observePatch, resultName);
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const original = requestProjection(fixture.values);
      const planned = plan(fixture.values, modelProtocol);
      expect(planned).toBeDefined();
      const read = planned!.draft.replacements.find((value) => value.kind === 'READ_OUTPUT_ITEMS');
      expect(read?.target.observationId).toBe('obs-read');
      expect(read?.kind === 'READ_OUTPUT_ITEMS' && read.items.map((value) => value.path)).toEqual([
        'src/a.ts'
      ]);
      const projected = applyContextGcReplacementsToMessages(
        ...(() => {
          const projection = requestProjection(fixture.values);
          return [
            projection.messages,
            projection.messageSources,
            planned!.draft.replacements
          ] as const;
        })()
      );
      const result = projected.messages.find(
        (value) => value.callId === 'code' && value.role === 'tool'
      );
      expect(result?.content).toContain('KEEP_B');
      expect(result?.content.includes('PATCH_SUCCESS')).toBe(observePatch);
      expect(result?.content).toContain('FINAL_ANALYSIS_KEEP');
      expect(result?.observations?.map((value) => value.id)).toEqual(
        observations.map((value) => value.id)
      );
      expect(result?.content).not.toContain('old source old source');
      expect(result?.name).toBe(resultName);
      const budget = { modelId: 'coding', modelProtocol, system: 'System.', tools: [] };
      expect(contextGcMessageTokens(budget, projected.messages)).toBeLessThan(
        contextGcMessageTokens(budget, original.messages)
      );
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned!.draft,
        checkpointId: 'observations-checkpoint',
        generation: 1
      });
      expect(parseContextGcCheckpoint(checkpoint)).toBeDefined();
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      const restored = requestProjection(structuredClone(fixture.values));
      expect(restored).toEqual(projected);
      expect(contextGcMessageTokens(budget, restored.messages)).toBe(
        contextGcMessageTokens(budget, projected.messages)
      );
      expect(observations[0]?.type === 'tool_result' && observations[0].result.content).toContain(
        'old source old source'
      );
    }
  );
  it.each(['running', 'failed'] as const)(
    'reclaims an observed value independently of a %s parent cell',
    (status) => {
      const fixture = records();
      modelContext(fixture.add, {
        role: 'tool_call',
        name: 'run_code',
        callId: 'code',
        content: '',
        arguments: 'observe.text(value)',
        inputMode: 'freeform'
      });
      fixture.add(status === 'failed' ? 'tool.failed' : 'tool.completed', {
        type: status === 'failed' ? 'tool.failed' : 'tool.completed',
        toolName: 'run_code',
        callId: 'code',
        summary: status,
        truncated: false,
        data: { cellId: 'cell', status }
      });
      const observation: CodeObservation = {
        type: 'value',
        id: 'value',
        format: 'text',
        value: 'visible value '.repeat(7000)
      };
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'code',
        name: 'run_code',
        content: renderObservations([observation]),
        observations: [observation]
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const original = requestProjection(fixture.values);
      const planned = plan(fixture.values);
      expect(planned?.draft.replacements).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'CODE_MODE_OUTPUT',
            target: expect.objectContaining({ observationId: 'value' })
          })
        ])
      );
      const projected = applyContextGcReplacementsToMessages(
        original.messages,
        original.messageSources,
        planned!.draft.replacements
      );
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned!.draft,
        checkpointId: 'value-checkpoint',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      expect(requestProjection(structuredClone(fixture.values))).toEqual(projected);
    }
  );
  it.each(['toolName', 'observationId'] as const)(
    'rejects forged %s at commit and restores committed observations by identity',
    (field) => {
      const { fixture } = scenario(false, 'run_code');
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const planned = plan(fixture.values)!;
      expect(planned).toBeDefined();
      const replacement = structuredClone(
        planned.draft.replacements.find((value) => value.kind === 'READ_OUTPUT_ITEMS')!
      );
      Object.assign(replacement, {
        target: {
          ...replacement.target,
          [field]: 'forged'
        }
      });
      const original = requestProjection(fixture.values);
      const applied = applyContextGcReplacementsToMessages(
        original.messages,
        original.messageSources,
        [replacement]
      );
      expect(applied).toEqual(original);
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned.draft,
        replacements: [replacement],
        checkpointId: 'forged-observation',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeUndefined();
      expect(requestProjection(structuredClone(fixture.values))).toEqual(applied);
    }
  );
  it('rejects forged tool provenance and does not reclaim original tools by blanket Code Mode output GC', () => {
    const { fixture, result, observations } = scenario();
    if (observations[0]?.type === 'tool_result') observations[0].source.callId = 'forged';
    if (result.payload && typeof result.payload === 'object')
      (result.payload as { content: string }).content = renderObservations(observations);
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
    const planned = plan(fixture.values);
    expect(
      planned?.draft.replacements.some((value) => value.target.observationId === 'obs-read')
    ).not.toBe(true);
    expect(
      planned?.draft.replacements.some(
        (value) => value.kind === 'CODE_MODE_OUTPUT' && value.target.observationId === undefined
      )
    ).not.toBe(true);
  });
  it.each(
    ['run_command', 'run_command_wait', 'web_fetch', 'value'].flatMap((kind) =>
      [undefined, 'run_code'].map((resultName) => ({ kind, resultName }))
    )
  )(
    'collects $kind records independently and validates recovery with result name=$resultName',
    ({ kind, resultName }) => {
      const fixture = records();
      modelContext(fixture.add, {
        role: 'tool_call',
        name: 'run_code',
        callId: 'code',
        content: '',
        arguments: '// ' + 'large source '.repeat(6000),
        inputMode: 'freeform'
      });
      const isExec = kind === 'run_command' || kind === 'run_command_wait';
      const input =
        kind === 'run_command'
          ? { command: 'echo fixture' }
          : kind === 'run_command_wait'
            ? { processId: 'process' }
            : { url: 'https://example.test' };
      const data = isExec
        ? {
            processId: 'process',
            status: 'completed',
            ...(kind === 'run_command_wait' ? { cached: true, waitOutcome: 'completion' } : {}),
            stdout: 'large stdout '.repeat(7000),
            stderr: '',
            exitCode: 0,
            truncated: false,
            stdoutBytes: 91000,
            stderrBytes: 0,
            stdoutDroppedBytes: 0,
            stderrDroppedBytes: 0
          }
        : undefined;
      fixture.add('tool.started', {
        type: 'tool.started',
        toolName: kind,
        callId: 'nested',
        parentCallId: 'code',
        input
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: kind,
        callId: 'nested',
        parentCallId: 'code',
        summary: 'done',
        truncated: false,
        ...(data ? { data } : {})
      });
      const observation: CodeObservation =
        kind === 'value'
          ? { type: 'value', id: 'large', format: 'text', value: 'long analysis '.repeat(7000) }
          : {
              type: 'tool_result',
              id: 'large',
              source: { callId: 'nested', toolName: kind, input },
              outcome: 'completed',
              result: { content: data ? JSON.stringify(data) : 'long web response '.repeat(7000) }
            };
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'code',
        summary: 'done',
        truncated: false,
        data: { cellId: 'cell', status: 'completed' }
      });
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'code',
        ...(resultName === undefined ? {} : { name: resultName }),
        content: renderObservations([observation]),
        observations: [observation]
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const planned = plan(fixture.values);
      expect(planned?.draft.replacements).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: isExec ? 'EXEC_OUTPUT' : kind === 'value' ? 'CODE_MODE_OUTPUT' : 'WEB_OUTPUT',
            target: expect.objectContaining({ observationId: 'large' })
          })
        ])
      );
      const original = requestProjection(fixture.values);
      const projected = applyContextGcReplacementsToMessages(
        original.messages,
        original.messageSources,
        planned!.draft.replacements
      );
      expect(projected.messages).not.toEqual(original.messages);
      if (kind === 'run_command_wait') {
        const replacement = planned!.draft.replacements.find(
          (item) => item.kind === 'EXEC_OUTPUT' && item.target.observationId === 'large'
        )!;
        expect(JSON.parse(replacement.replacementContent)).toHaveProperty('cached', true);
      }
      const checkpoint = fixture.add('context.gc.completed', {
        ...planned!.draft,
        checkpointId: 'recovered',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      expect(requestProjection(structuredClone(fixture.values))).toEqual(projected);
    }
  );
});
