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
import { terminalExecLifecycles } from '../../src/session/context-gc-exec-lifecycle.js';
import { formatExecResult, type ExecResult } from '../../src/tools/local/exec.js';
import { planContextGc } from '../../src/runtime/context/gc.js';
import {
  contextGcMessageTokens,
  contextGcReclaimedTokens
} from '../../src/runtime/context/gc-tokens.js';
import { applyContextGcReplacementsToMessages } from '../../src/runtime/context/projection.js';
import { validateContextGcCheckpoint } from '../../src/session/context-gc-checkpoint.js';
import {
  contextGcCodeModeInputReplacement,
  contextGcExecInputReplacement
} from '../../src/session/context-gc-replacements.js';

describe('Code Mode observation GC parity', () => {
  it('only checks missing process results before the first terminal result', () => {
    const result = (status: 'running' | 'completed') => ({
      source: 'STRUCTURED' as const,
      status,
      processId: 'p',
      truncated: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0,
      stdout: '',
      stderr: ''
    });
    const start = {
      value: 'start',
      callId: 'start',
      toolName: 'run_command',
      sequence: 1,
      input: { command: 'run' },
      result: result('running')
    };
    const done = {
      value: 'done',
      callId: 'done',
      toolName: 'run_command_wait',
      sequence: 2,
      input: { processId: 'p' },
      result: result('completed')
    };
    const failed = {
      value: 'failed',
      callId: 'failed',
      toolName: 'run_command_wait',
      sequence: 3,
      input: { processId: 'p' }
    };
    expect(
      terminalExecLifecycles([start, done, failed], new Set()).map((items) =>
        items.map((item) => item.value)
      )
    ).toEqual([['start', 'done']]);
    expect(
      terminalExecLifecycles(
        [start, { ...failed, sequence: 2 }, { ...done, sequence: 3 }],
        new Set()
      )
    ).toEqual([]);
  });
  it('uses a later run_code_wait snapshot and run_command_wait terminal to summarize the whole process lifecycle', () => {
    const f = records();
    const startInput = { command: 'echo fixture\n' + 'S'.repeat(5000) + '\necho done' };
    const waitInput = { processId: 'process', data: 'W'.repeat(5000) };
    const execResult = (status: 'running' | 'completed') => ({
      status,
      processId: 'process',
      exitCode: status === 'completed' ? 1 : null,
      truncated: false,
      stdout: status === 'running' ? 'progress '.repeat(500) : '',
      stderr: '',
      stdoutBytes: status === 'running' ? 4500 : 0,
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0
    });
    const cell = modelContext(f.add, {
      role: 'tool_call',
      name: 'run_code',
      callId: 'cell',
      content: '',
      arguments: { code: 'source '.repeat(9000) }
    });
    f.add('tool.started', {
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'start',
      parentCallId: 'cell',
      input: startInput
    });
    f.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'start',
      parentCallId: 'cell',
      truncated: false,
      data: execResult('running')
    });
    f.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code',
      callId: 'cell',
      truncated: false,
      data: { cellId: 'c1', status: 'running' }
    });
    const value: CodeObservation[] = [
      {
        type: 'tool_result',
        id: 'start-result',
        source: { callId: 'start', toolName: 'run_command', input: startInput },
        outcome: 'completed',
        result: {
          content: JSON.stringify({ ...execResult('running'), waitOutcome: 'timeout' })
        }
      }
    ];
    const startCall = {
      callId: 'start',
      toolName: 'run_command',
      input: startInput,
      status: 'completed' as const,
      result: { content: '' }
    };
    modelContext(f.add, {
      role: 'tool',
      name: 'run_code',
      callId: 'cell',
      content: renderObservations(value),
      observations: value,
      calls: [startCall]
    });
    modelContext(f.add, {
      role: 'tool_call',
      name: 'run_code_wait',
      callId: 'cell-wait',
      arguments: { cellId: 'c1' },
      content: ''
    });
    f.add('tool.started', {
      type: 'tool.started',
      toolName: 'run_command_wait',
      callId: 'wait',
      parentCallId: 'cell',
      input: waitInput
    });
    f.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_command_wait',
      callId: 'wait',
      parentCallId: 'cell',
      truncated: false,
      data: execResult('completed')
    });
    f.add('code.cell.completed', { cellId: 'c1', status: 'completed' });
    f.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code_wait',
      callId: 'cell-wait',
      truncated: false,
      data: { cellId: 'c1', status: 'completed' }
    });
    const later: CodeObservation[] = [
      { type: 'value', id: 'v2', format: 'text', value: 'finished' }
    ];
    modelContext(f.add, {
      role: 'tool',
      name: 'run_code_wait',
      callId: 'cell-wait',
      content: renderObservations(later),
      observations: later,
      calls: [
        startCall,
        {
          callId: 'wait',
          toolName: 'run_command_wait',
          input: waitInput,
          status: 'completed',
          result: { content: '' }
        }
      ]
    });
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(f.add);
    const selected = plan(f.values);
    const replacement = selected?.draft.replacements.find(
      (item) => item.kind === 'TOOL_CALL_INPUT' && item.target.sequence === cell.sequence
    );
    expect(replacement?.kind).toBe('TOOL_CALL_INPUT');
    const rendered = JSON.stringify(replacement);
    expect(rendered.match(/<mar_history type=/g)).toHaveLength(2);
    expect(rendered).toContain('<command>echo fixture');
    expect(rendered).toContain('echo done</command>');
    expect(rendered).not.toContain('S'.repeat(257));
    expect(rendered.includes(startInput.command)).toBe(false);
    expect(rendered.includes(waitInput.data)).toBe(false);
    const output = selected?.draft.replacements.find(
      (item) => item.kind === 'EXEC_OUTPUT' && item.target.observationId === 'start-result'
    );
    expect(output).toBeDefined();
    expect(JSON.parse(output!.replacementContent)).toMatchObject({
      status: 'running',
      waitOutcome: 'timeout'
    });
    const checkpoint = f.add('context.gc.completed', {
      ...selected!.draft,
      checkpointId: 'exec-chain',
      generation: 1
    });
    expect(validateContextGcCheckpoint(f.values, checkpoint)).toBeDefined();
    const legacyInput = contextGcCodeModeInputReplacement(
      { code: 'source '.repeat(9000), inputMode: 'json' },
      [
        {
          callId: 'start',
          toolName: 'run_command',
          input: contextGcExecInputReplacement(startInput, 'run_command', 'legacy')
        },
        {
          callId: 'wait',
          toolName: 'run_command_wait',
          input: contextGcExecInputReplacement(waitInput, 'run_command_wait')
        }
      ]
    );
    expect(
      validateContextGcCheckpoint(f.values, {
        ...checkpoint,
        payload: {
          ...selected!.draft,
          checkpointId: 'legacy-exec-chain',
          generation: 1,
          replacements: selected!.draft.replacements.map((item) =>
            item === replacement ? { ...item, replacementArguments: legacyInput } : item
          )
        }
      })
    ).toBeDefined();
  });
  it.each([
    ['terminal', 5000],
    ['running', 5000],
    ['active', 5000],
    ['failed', 5000],
    ['nested-encoding-expands', 693],
    ['arguments-expand', 705],
    ['freeform', 705],
    ['rounding', 717],
    ['saves-one-token', 718]
  ] as const)(
    'summarizes nested exec inputs only for an eligible lifecycle and a smaller retained input: %s',
    (state, length) => {
      const f = records();
      const command = 'echo '.padEnd(length, 'Z');
      const input = { command };
      const freeform = state === 'freeform';
      const preview = state === 'terminal' || freeform || state === 'saves-one-token';
      if (length < 5000) {
        // These fit the direct field. Only JSON cells add another argument encoding.
        expect(contextGcExecInputReplacement(input)).toMatchObject({
          command: expect.stringContaining('type="command"')
        });
      }
      const result = {
        status: state === 'running' ? 'running' : 'completed',
        processId: 'process',
        exitCode: 2,
        truncated: false,
        stdout: 'result',
        stderr: '',
        stdoutBytes: 6,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      };
      // Even an exact copy of a summary in source must not select it when the
      // real process is protected. Only the retained records follow the preview.
      const lookalike = JSON.stringify({
        callId: 'inner-exec',
        toolName: 'run_command',
        input: contextGcExecInputReplacement(input, 'run_command', 'legacy')
      });
      const code =
        state === 'active'
          ? '/*\n' + lookalike + '\n*/' + ' '.repeat(50000)
          : 'cell-source '.repeat(5000);
      const cell = modelContext(f.add, {
        role: 'tool_call',
        name: 'run_code',
        callId: 'cell-exec',
        content: '',
        inputMode: freeform ? 'freeform' : 'json',
        arguments: freeform ? code : { code }
      });
      f.add('tool.started', {
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'inner-exec',
        parentCallId: 'cell-exec',
        input
      });
      if (state === 'failed')
        f.add('tool.failed', {
          type: 'tool.failed',
          toolName: 'run_command',
          callId: 'inner-exec',
          parentCallId: 'cell-exec',
          code: 'TEST_ERROR'
        });
      else
        f.add('tool.completed', {
          type: 'tool.completed',
          toolName: 'run_command',
          callId: 'inner-exec',
          parentCallId: 'cell-exec',
          truncated: false,
          data: result
        });
      f.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'cell-exec',
        truncated: false,
        data: { cellId: 'cell-exec', status: 'completed' }
      });
      const observations: CodeObservation[] = [
        { type: 'value', id: 'v', format: 'text', value: 'ok' }
      ];
      modelContext(f.add, {
        role: 'tool',
        name: 'run_code',
        callId: 'cell-exec',
        content: renderObservations(observations),
        observations,
        calls: [
          {
            callId: 'inner-exec',
            toolName: 'run_command',
            input,
            status: state === 'failed' ? 'failed' : 'completed',
            result: { content: '' }
          }
        ]
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(f.add);
      const selected = planContextGc({
        records: f.values,
        ...requestProjection(f.values),
        system: 'System.',
        tools: [],
        modelId: 'coding',
        modelProtocol: 'OPENAI_RESPONSES',
        contextWindowTokens: 10000,
        usage: {
          inputTokens: 6000,
          contextInputTokens: 6000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        },
        workspace: '/workspace',
        platform: 'linux',
        activeProcessIds: state === 'active' ? new Set(['process']) : new Set()
      });
      const replacement = selected?.draft.replacements.find(
        (item) => item.kind === 'TOOL_CALL_INPUT' && item.target.sequence === cell.sequence
      );
      expect(replacement?.kind).toBe('TOOL_CALL_INPUT');
      if (replacement?.kind !== 'TOOL_CALL_INPUT') throw new Error('Missing code replacement');
      const args = replacement.replacementArguments;
      const content = typeof args === 'string' ? args : (args as { code: string }).code;
      if (state === 'active') expect(content).toContain('\n' + lookalike + '\n');
      const summary = content.split('\n').at(-1)!;
      expect(summary.includes('<mar_history type=')).toBe(preview);
      expect(summary.includes(command)).toBe(!preview);
      expect(
        validateContextGcCheckpoint(
          f.values,
          f.add('context.gc.completed', {
            ...selected!.draft,
            checkpointId: `exec-${state}`,
            generation: 1
          })
        )
      ).toBeDefined();
    }
  );
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'])(
    'deduplicates visible tool-search definitions by name under %s',
    (protocol) => {
      const f = records();
      const definition = (name: string, version: string) => ({
        name,
        description: `${version} `.repeat(2000),
        inputSchema: { type: 'object', properties: {} }
      });
      const search = (callId: string, tools: ReturnType<typeof definition>[]) => {
        if (protocol === 'OPENAI_RESPONSES')
          modelContext(f.add, {
            role: 'provider',
            provider: 'OPENAI_RESPONSES',
            providerModelId: 'coding',
            content: '',
            item: {
              type: 'tool_search_call',
              id: `item-${callId}`,
              call_id: callId,
              status: 'completed',
              execution: 'client',
              arguments: { query: 'test' }
            }
          });
        modelContext(f.add, {
          role: 'tool_call',
          callId,
          name: 'tool_search',
          content: '',
          arguments: { query: 'test' }
        });
        f.add('tool.completed', {
          type: 'tool.completed',
          toolName: 'tool_search',
          callId,
          truncated: false
        });
        return modelContext(f.add, {
          role: 'tool',
          callId,
          name: 'tool_search',
          content: JSON.stringify({ tools: tools.map((tool) => tool.name) }),
          toolSearchTools: tools
        });
      };
      const old = search('search-old', [definition('A', 'OLD_A'), definition('B', 'OLD_B')]);
      search('search-new', [definition('A', 'NEW_A'), definition('C', 'NEW_C')]);
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
        f.add('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
        f.add('model.context', {
          role: 'provider',
          content: '',
          provider: 'OPENAI_RESPONSES',
          providerModelId: 'coding',
          item: { type: 'reasoning', id: `search-${i}`, encrypted_content: 'opaque', summary: [] }
        });
        f.add('usage.updated', {
          type: 'usage.updated',
          inputTokens: 6000,
          contextInputTokens: 6000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        });
        f.add('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
      }
      const selected = plan(f.values, protocol);
      const replacement = selected?.draft.replacements.find(
        (item) => item.kind === 'TOOL_OUTPUT' && item.target.sequence === old.sequence
      );
      if (protocol === 'ANTHROPIC_MESSAGES') {
        expect(replacement).toBeUndefined();
        return;
      }
      expect(replacement).toMatchObject({ toolName: 'tool_search', retainedToolNames: ['B'] });
      const applied = applyContextGcReplacementsToMessages(
        requestProjection(f.values).messages,
        requestProjection(f.values).messageSources,
        selected!.draft.replacements
      );
      expect(
        applied.messages
          .find((message) => message.callId === 'search-old' && message.role === 'tool')
          ?.toolSearchTools?.map((tool) => tool.name)
      ).toEqual(['B']);
      expect(
        validateContextGcCheckpoint(
          f.values,
          f.add('context.gc.completed', {
            ...selected!.draft,
            checkpointId: 'search',
            generation: 1
          })
        )
      ).toBeDefined();
    }
  );
  it('reclaims a read item only after a later visible read fully covers its range', () => {
    const f = records();
    const read = (id: string, startLine: number, endLine: number, previewComplete: boolean) => {
      modelContext(f.add, {
        role: 'tool_call',
        callId: id,
        name: 'read',
        content: '',
        arguments: { reads: [{ path: 'src/a.ts' }] }
      });
      f.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'read',
        callId: id,
        truncated: false
      });
      return modelContext(f.add, {
        role: 'tool',
        callId: id,
        name: 'read',
        content: formatReadContextItem(
          0,
          {
            path: 'src/a.ts',
            encoding: 'utf-8',
            newline: 'lf',
            startLine,
            endLine,
            eof: false,
            truncated: false,
            previewComplete
          },
          'line '.repeat(5000)
        )
      });
    };
    const old = read('old', 5, 10, true);
    read('partial', 5, 9, true);
    read('incomplete', 1, 20, false);
    const successor = read('successor', 1, 20, true);
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
      f.add('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
      f.add('model.context', {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'coding',
        item: { type: 'reasoning', id: `r-${i}`, encrypted_content: 'opaque', summary: [] }
      });
      f.add('usage.updated', {
        type: 'usage.updated',
        inputTokens: 6000,
        contextInputTokens: 6000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });
      f.add('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
    }
    const selected = plan(f.values);
    expect(selected).toBeDefined();
    const replacement = selected!.draft.replacements.find(
      (item) => item.kind === 'READ_OUTPUT_ITEMS' && item.target.sequence === old.sequence
    );
    expect(replacement).toMatchObject({
      items: [{ supersededByCallId: 'successor', evidenceSequence: successor.sequence }]
    });
    expect(
      validateContextGcCheckpoint(
        f.values,
        f.add('context.gc.completed', {
          ...selected!.draft,
          checkpointId: 'read-cover',
          generation: 1
        })
      )
    ).toBeDefined();
  });
  it.each(['skill', 'web_fetch', 'extension'])(
    'uses the selected observation for %s history',
    (name) => {
      const { values, add } = records();
      modelContext(add, {
        role: 'tool_call',
        name: 'run_code',
        callId: 'cell',
        arguments: { code: 'run()' },
        content: ''
      });
      const input = { name: 'guide' };
      const observations: CodeObservation[] = [];
      for (const id of ['first', 'second']) {
        const call = { toolName: name, parentCallId: 'cell', callId: id };
        add('tool.started', { type: 'tool.started', ...call, input });
        add('tool.completed', { type: 'tool.completed', ...call, truncated: false });
        observations.push({
          type: 'tool_result',
          id,
          outcome: 'completed',
          source: { callId: id, toolName: name, input },
          result: { content: id.repeat(4000), truncated: id === 'second' }
        });
      }
      if (name !== 'skill')
        observations.push({
          type: 'tool_result',
          id: 'repeat',
          outcome: 'completed',
          source: { callId: 'first', toolName: name, input },
          result: { content: 'first'.repeat(2500), truncated: true }
        });
      add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'cell',
        truncated: true,
        data: { cellId: 'cell', status: 'completed' }
      });
      const cellResult = modelContext(add, {
        role: 'tool',
        callId: 'cell',
        observations,
        content: renderObservations(observations)
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(add);
      const planned = plan(values);
      if (name === 'skill') {
        expect(planned).toBeUndefined();
        // The same load can appear first in full and later as an incomplete copy.
        const last = observations[1]!;
        if (last.type !== 'tool_result') throw new Error('Expected a Skill observation');
        observations.splice(1, 0, {
          ...last,
          id: 'full',
          result: { content: 'second'.repeat(6000) }
        });
        Object.assign(cellResult.payload as object, { content: renderObservations(observations) });
        const selected = plan(values)!;
        expect(selected.draft.replacements).toMatchObject([
          { supersededByCallId: 'second', supersededByObservationId: 'full' }
        ]);
        const checkpoint = add('context.gc.completed', {
          ...selected.draft,
          checkpointId: 'repeated',
          generation: 1
        });
        expect(validateContextGcCheckpoint(values, checkpoint)).toBeDefined();
        const forged = {
          ...checkpoint,
          payload: {
            ...(checkpoint.payload as object),
            replacements: [
              { ...selected.draft.replacements[0], supersededByObservationId: 'second' }
            ]
          }
        };
        expect(validateContextGcCheckpoint(values, forged)).toBeUndefined();
        return;
      }
      expect(planned?.draft.replacements).toHaveLength(3);
      const checkpoint = add('context.gc.completed', {
        ...planned!.draft,
        checkpointId: 'observed',
        generation: 1
      });
      expect(validateContextGcCheckpoint(values, checkpoint)).toBeDefined();
      const first = planned!.draft.replacements.find(
        (item) => item.target.observationId === 'first'
      )!;
      const { observationId: _omitted, ...target } = first.target;
      const forged = {
        ...checkpoint,
        payload: { ...(checkpoint.payload as object), replacements: [{ ...first, target }] }
      };
      expect(validateContextGcCheckpoint(values, forged)).toBeUndefined();
      for (const item of planned!.draft.replacements) {
        if (item.kind !== 'WEB_OUTPUT' && item.kind !== 'TOOL_OUTPUT')
          throw new Error('Unexpected replacement');
        const id = item.target.observationId;
        expect(JSON.parse(item.replacementContent)).toMatchObject({
          truncated: id !== 'first',
          preview: expect.stringContaining(id === 'second' ? 'second' : 'first')
        });
      }
    }
  );
  it('only replaces an older Skill after a same-name complete successor is visible and mature', () => {
    const f = records();
    const skill = (id: string, name: string, content: string) => {
      modelContext(f.add, {
        role: 'tool_call',
        callId: id,
        name: 'skill',
        content: '',
        arguments: { name }
      });
      f.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'skill',
        callId: id,
        truncated: false
      });
      return modelContext(f.add, { role: 'tool', callId: id, name: 'skill', content });
    };
    const old = skill('skill-old', 'guide', 'OLD_INSTRUCTION '.repeat(1200));
    const current = skill('skill-current', 'guide', 'CURRENT_INSTRUCTION '.repeat(1200));
    skill('other', 'another', 'OTHER_INSTRUCTION '.repeat(1200));
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
      f.add('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
      f.add('model.context', {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'coding',
        item: { type: 'reasoning', id: `thinking-${i}`, encrypted_content: 'opaque', summary: [] }
      });
      f.add('usage.updated', {
        type: 'usage.updated',
        inputTokens: 6000,
        contextInputTokens: 6000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });
      f.add('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
    }
    const selected = plan(f.values);
    expect(selected).toBeDefined();
    expect(selected!.draft.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'TOOL_OUTPUT',
          target: expect.objectContaining({ sequence: old.sequence }),
          supersededByCallId: 'skill-current',
          replacementContent: expect.not.stringContaining('skill-current')
        })
      ])
    );
    expect(
      selected!.draft.replacements.some(
        (replacement) => replacement.target.sequence === current.sequence
      )
    ).toBe(false);
    const checkpoint = f.add('context.gc.completed', {
      ...selected!.draft,
      checkpointId: 'skill',
      generation: 1
    });
    expect(validateContextGcCheckpoint(f.values, checkpoint)).toBeDefined();
    for (const invalid of [{ content: '' }, { content: '{"success":true}' }]) {
      const incomplete = f.values.map((record) =>
        record === current
          ? { ...record, payload: { ...(current.payload as object), ...invalid } }
          : record
      );
      expect(validateContextGcCheckpoint(incomplete, checkpoint)).toBeUndefined();
      expect(plan(incomplete.slice(0, -1))).toBeUndefined();
    }
    const forged = {
      ...checkpoint,
      payload: {
        ...selected!.draft,
        checkpointId: 'skill',
        generation: 1,
        replacements: selected!.draft.replacements.map((item) =>
          item.kind === 'TOOL_OUTPUT' && item.toolName === 'skill'
            ? { ...item, supersededByCallId: 'other-skill' }
            : item
        )
      }
    };
    expect(validateContextGcCheckpoint(f.values, forged)).toBeUndefined();
  });
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'])(
    'aggregates medium values in one cell while preserving short input, aliases and other observations under %s',
    (modelProtocol) => {
      const fixture = records();
      const code = 'observe.text(state.get("summary"));';
      if (modelProtocol === 'OPENAI_RESPONSES')
        modelContext(fixture.add, {
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          providerModelId: 'coding',
          content: '',
          item: {
            type: 'custom_tool_call',
            call_id: 'values-cell',
            id: 'values-alias',
            name: 'run_code',
            input: code
          }
        });
      modelContext(fixture.add, {
        role: 'tool_call',
        callId: 'values-cell',
        name: 'run_code',
        content: '',
        arguments: modelProtocol === 'OPENAI_RESPONSES' ? code : { code },
        ...(modelProtocol === 'OPENAI_RESPONSES' ? { inputMode: 'freeform' as const } : {})
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        callId: 'values-cell',
        toolName: 'run_code',
        truncated: false,
        data: { cellId: 'values-cell', status: 'completed' }
      });
      const observations: CodeObservation[] = [
        { type: 'value', id: 'keep', format: 'text', value: 'KEEP' },
        ...Array.from({ length: 4 }, (_, i): CodeObservation => ({
          type: 'value',
          id: `medium-${i}`,
          format: 'text',
          value: 'derived '.repeat(700)
        }))
      ];
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'values-cell',
        name: 'run_code',
        content: renderObservations(observations),
        observations,
        calls: []
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS - 1; i++) successfulRollout(fixture.add);
      expect(plan(fixture.values, modelProtocol)).toBeUndefined();
      successfulRollout(fixture.add);
      const selected = plan(fixture.values, modelProtocol)!;
      expect(selected).toBeDefined();
      expect(selected.draft.replacements).toHaveLength(4);
      expect(selected.draft.replacements.every((r) => r.kind === 'CODE_MODE_OUTPUT')).toBe(true);
      const original = requestProjection(fixture.values);
      const applied = applyContextGcReplacementsToMessages(
        original.messages,
        original.messageSources,
        selected.draft.replacements
      );
      expect(
        contextGcReclaimedTokens(
          { modelId: 'coding', modelProtocol, system: 'System.', tools: [] },
          original.messages,
          applied.messages
        )
      ).toBe(selected.metrics.reclaimedTokens);
      const checkpoint = fixture.add('context.gc.completed', {
        ...selected.draft,
        checkpointId: 'medium-values',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      const restored = requestProjection(structuredClone(fixture.values));
      expect(restored).toEqual(applied);
      expect(
        restored.messages.filter((m) => m.role === 'tool_call' || m.role === 'provider')
      ).toEqual(original.messages.filter((m) => m.role === 'tool_call' || m.role === 'provider'));
      const result = restored.messages.find((m) => m.role === 'tool' && m.callId === 'values-cell');
      expect(result?.observations?.[0]).toEqual(observations[0]);
      expect(result?.observations?.map((o) => o.id)).toEqual(observations.map((o) => o.id));
    }
  );
  it.each([
    ['OPENAI_RESPONSES', 'plain'],
    ['ANTHROPIC_MESSAGES', 'plain'],
    ['OPENAI_RESPONSES', 'const'],
    ['ANTHROPIC_MESSAGES', 'const'],
    ['OPENAI_RESPONSES', 'heredoc'],
    ['ANTHROPIC_MESSAGES', 'heredoc'],
    ['OPENAI_RESPONSES', 'legacy'],
    ['ANTHROPIC_MESSAGES', 'legacy']
  ] as const)(
    'retires medium call code independently of tiny observations under %s (%s)',
    (modelProtocol, format) => {
      const fixture = records();
      const namespace = format === 'legacy' ? 'raw' : 'hdoc';
      const body = 'completed work '.repeat(200);
      const code =
        format === 'plain'
          ? '/* ' + body + ' */'
          : format === 'const'
            ? `function read() { const body = <<'HDOC_TXT'\n${body}\nHDOC_TXT\nreturn body; } observe.text(read());`
            : `// @heredoc\n${namespace}.body = <<'TXT'\n${body}\nTXT\n// @endheredoc\nobserve.text(${namespace}.body);`;
      for (let i = 0; i < 4; i++) {
        const id = `source-${i}`;
        if (modelProtocol === 'OPENAI_RESPONSES')
          modelContext(fixture.add, {
            role: 'provider',
            provider: 'OPENAI_RESPONSES',
            providerModelId: 'coding',
            content: '',
            item: {
              type: 'custom_tool_call',
              call_id: id,
              id: `alias-${i}`,
              name: 'run_code',
              input: code
            }
          });
        modelContext(fixture.add, {
          role: 'tool_call',
          callId: id,
          name: 'run_code',
          content: '',
          arguments: modelProtocol === 'OPENAI_RESPONSES' ? code : { code },
          ...(modelProtocol === 'OPENAI_RESPONSES' ? { inputMode: 'freeform' as const } : {})
        });
        fixture.add('tool.completed', {
          type: 'tool.completed',
          callId: id,
          toolName: 'run_code',
          truncated: false,
          data: { cellId: id, status: 'completed' }
        });
        const observations: CodeObservation[] = [
          { type: 'value', id: `keep-${i}`, format: 'text', value: `KEEP_${i}` }
        ];
        modelContext(fixture.add, {
          role: 'tool',
          name: 'run_code',
          callId: id,
          content: renderObservations(observations),
          observations,
          calls: []
        });
      }
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS - 1; i++) successfulRollout(fixture.add);
      expect(plan(fixture.values, modelProtocol)).toBeUndefined();
      successfulRollout(fixture.add);
      const selected = plan(fixture.values, modelProtocol);
      expect(selected).toBeDefined();
      expect(selected!.draft.replacements).toHaveLength(4);
      expect(selected!.draft.replacements.every((r) => r.kind === 'TOOL_CALL_INPUT')).toBe(true);
      const original = requestProjection(fixture.values);
      const checkpoint = fixture.add('context.gc.completed', {
        ...selected!.draft,
        checkpointId: 'medium-source',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      const restored = requestProjection(structuredClone(fixture.values));
      if (format === 'plain') {
        // An already committed XML preview stays byte-identical, but it cannot
        // replace a new draft's independently reconstructed source preview.
        const xml =
          '<mar_history type="code" status="completed"><source>old &amp; raw</source></mar_history>';
        const args = modelProtocol === 'OPENAI_RESPONSES' ? xml : { code: xml };
        const old = {
          ...checkpoint,
          payload: {
            ...selected!.draft,
            checkpointId: 'old-source',
            generation: 1,
            replacements: selected!.draft.replacements.map((item) => ({
              ...item,
              replacementArguments: args
            }))
          }
        };
        const records = fixture.values.map((record) => (record === checkpoint ? old : record));
        expect(validateContextGcCheckpoint(records, old)).toBeUndefined();
        expect(
          requestProjection(records)
            .messages.filter((m) => m.role === 'tool_call')
            .map((m) => m.arguments)
        ).toEqual([args, args, args, args]);
      } else {
        const calls = restored.messages.filter((m) => m.role === 'tool_call');
        expect(calls).toHaveLength(4);
        for (const message of calls) {
          const args = message.arguments;
          const text =
            modelProtocol === 'OPENAI_RESPONSES' ? args : (args as { code: string }).code;
          const start = code.indexOf("<<'");
          const end = code.indexOf('\n', code.indexOf('\n', code.indexOf('\n', start) + 1) + 1);
          expect(text).toBe(
            code.slice(0, start + 64) +
              `[... ${end - start - 128} chars omitted ...]` +
              code.slice(end - 64)
          );
        }
        const forged = JSON.parse(
          JSON.stringify(checkpoint).replace(' chars omitted ...]', ' forged ...]')
        );
        expect(validateContextGcCheckpoint(fixture.values, forged)).toBeUndefined();
      }
      expect(restored.messages.filter((m) => m.role === 'tool')).toEqual(
        original.messages.filter((m) => m.role === 'tool')
      );
      const budget = { modelId: 'coding', modelProtocol, system: '', tools: [] };
      expect(contextGcReclaimedTokens(budget, original.messages, restored.messages)).toBe(
        selected!.metrics.reclaimedTokens
      );
      expect(
        restored.messages.some((m) => m.role === 'provider' && m.item.type === 'custom_tool_call')
      ).toBe(false);
      expect(restored.messages.filter((m) => m.role === 'provider')).toEqual(
        original.messages.filter((m) => m.role === 'provider' && m.item.type === 'reasoning')
      );
      expect(contextGcMessageTokens(budget, restored.messages)).toBeLessThan(
        contextGcMessageTokens(budget, original.messages)
      );
    }
  );
  it.each([
    ['OPENAI_RESPONSES', 'plain'],
    ['ANTHROPIC_MESSAGES', 'plain'],
    ['OPENAI_RESPONSES', 'heredoc'],
    ['ANTHROPIC_MESSAGES', 'heredoc']
  ] as const)(
    'keeps original call code when retained instructions expand its input under %s (%s)',
    (modelProtocol, format) => {
      const fixture = records();
      const prefix =
        format === 'plain'
          ? '/*' + 'x'.repeat(1350) + '*/'
          : "// @heredoc\nhdoc.x = <<'X'\n" + '<'.repeat(1100) + '\nX\n// @endheredoc\n';
      const code = prefix + 'observe.result(await tools.run_command(state.get("arguments")));';
      const call = modelContext(fixture.add, {
        role: 'tool_call',
        name: 'run_code',
        callId: 'cell',
        content: '',
        arguments: modelProtocol === 'OPENAI_RESPONSES' ? code : { code },
        ...(modelProtocol === 'OPENAI_RESPONSES' ? { inputMode: 'freeform' as const } : {})
      });
      if (modelProtocol === 'OPENAI_RESPONSES')
        modelContext(fixture.add, {
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          providerModelId: 'coding',
          content: '',
          item: {
            type: 'custom_tool_call',
            id: 'alias',
            call_id: 'cell',
            name: 'run_code',
            input: code
          }
        });
      const input = {
        command: 'verify ' + 'required argument '.repeat(80),
        cwd: '/' + 'long-path/'.repeat(100)
      };
      fixture.add('tool.started', {
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'nested',
        parentCallId: 'cell',
        input
      });
      const data = {
        processId: 'done',
        status: 'completed',
        exitCode: 1,
        truncated: false,
        stdout: 'verification output '.repeat(1000),
        stderr: '',
        stdoutBytes: Buffer.byteLength('verification output '.repeat(1000)),
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      };
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'nested',
        parentCallId: 'cell',
        data,
        truncated: false
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'cell',
        truncated: false,
        data: { cellId: 'cell', status: 'completed' }
      });
      const observations: CodeObservation[] = [
        {
          type: 'tool_result',
          id: 'exec-body',
          outcome: 'completed',
          source: { callId: 'nested', toolName: 'run_command', input },
          result: { content: formatExecResult(data as ExecResult).content }
        }
      ];
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'cell',
        name: 'run_code',
        observations,
        content: renderObservations(observations)
      });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const selected = plan(fixture.values, modelProtocol);
      expect(selected).toBeDefined();
      expect(
        selected!.draft.replacements.some(
          (r) => r.kind === 'TOOL_CALL_INPUT' && r.toolName === 'run_code'
        )
      ).toBe(false);
      expect(selected!.draft.replacements.some((r) => r.kind === 'EXEC_OUTPUT')).toBe(true);
      const before = requestProjection(fixture.values);
      const applied = applyContextGcReplacementsToMessages(
        before.messages,
        before.messageSources,
        selected!.draft.replacements
      );
      expect(applied.messages.find((m) => m.role === 'tool_call' && m.callId === 'cell')).toEqual(
        call.payload
      );
      expect(applied.messages.filter((m) => m.role === 'provider')).toEqual(
        before.messages.filter((m) => m.role === 'provider')
      );
    }
  );
  it('preserves explicit model text on restore and aligns blocks after a whole-result replacement', () => {
    const f = records();
    const observations: CodeObservation[] = [
      { type: 'value', id: 'original', format: 'text', value: 'original observation' }
    ];
    modelContext(f.add, {
      role: 'tool_call',
      name: 'run_code',
      callId: 'call',
      content: '',
      arguments: {}
    });
    const message: ModelMessage = {
      role: 'tool',
      callId: 'call',
      name: 'run_code',
      content: 'edited observation',
      observations,
      textBlocks: [{ text: 'edited observation', cache: true }]
    };
    const row = modelContext(f.add, message);
    const projected = requestProjection(f.values);
    expect(projected.messages.at(-1)).toEqual(message);
    const gc = applyContextGcReplacementsToMessages(projected.messages, projected.messageSources, [
      {
        kind: 'CODE_MODE_OUTPUT',
        callId: 'call',
        evidenceSequence: row.sequence,
        replacementContent: 'compacted observation',
        target: {
          sequence: row.sequence,
          recordId: row.recordId,
          role: 'tool',
          callId: 'call',
          toolName: 'run_code'
        }
      }
    ]);
    expect(gc.messages.at(-1)).toMatchObject({
      content: 'compacted observation',
      textBlocks: [{ text: 'compacted observation' }],
      observations
    });
    expect(
      applyContextGcReplacementsToMessages(projected.messages, projected.messageSources, [
        {
          kind: 'CODE_MODE_OUTPUT',
          callId: 'call',
          evidenceSequence: row.sequence,
          replacementContent: 'must not apply',
          target: {
            sequence: row.sequence,
            recordId: row.recordId,
            role: 'tool',
            callId: 'call',
            toolName: 'run_command'
          }
        }
      ]).messages.at(-1)
    ).toEqual(message);
    expect(row.payload).toEqual(message);
  });
});
