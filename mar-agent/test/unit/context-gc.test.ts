import {
  records,
  modelContext,
  successfulRollout,
  successfulRolloutWithoutUsage,
  requestProjection,
  plan,
  readOutput,
  addSuccessfulPatchScenario
} from './support/context-gc-fixture.js';
import { formatReadContextItem } from '../../src/prompts/read-context.js';
import { CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS as TEXT_PROTECTION_ROLLOUTS } from '../../src/session/context-gc-protection.js';
import { describe, expect, it } from 'vitest';
import { HISTORY_INPUT_LIMITS } from '../../src/session/history-input-limits.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import type { ModelMessage } from '../../src/model/contracts.js';
import {
  renderObservations,
  type CodeObservation
} from '../../src/session/code-observation-projection.js';
import { contextGcReclaimedTokens } from '../../src/runtime/context/gc-tokens.js';
import { planContextGc } from '../../src/runtime/context/gc.js';
import {
  applyContextGcReplacementsToMessages,
  buildContextProjection,
  restoreModelContext
} from '../../src/runtime/context/projection.js';
import type { ContextGcCheckpointPayload } from '../../src/session/context-gc-checkpoint.js';
import {
  parseContextGcCheckpoint,
  validateContextGcCheckpoint
} from '../../src/session/context-gc-checkpoint.js';
import {
  contextGcCodeModeInputReplacement,
  contextGcCodeModeOutputReplacement
} from '../../src/session/context-gc-replacements.js';
import { parseReadContextOutput, replaceReadContextItems } from '../../src/prompts/read-context.js';

describe('context GC planner', () => {
  it('strictly parses and replaces only selected read result items', () => {
    const original = `${readOutput('src/a.ts', '1\talpha\n2\tbeta')}\n${readOutput(
      'src/b.ts',
      '1\tkeep',
      1
    )}`;
    const parsed = parseReadContextOutput(original);
    expect(parsed?.items.map(({ index, path }) => ({ index, path }))).toEqual([
      { index: 0, path: 'src/a.ts' },
      { index: 1, path: 'src/b.ts' }
    ]);
    const boundedPathOutput = [
      formatReadContextItem(0, { path: 'src/very-long…', pathTruncated: true }, '1 ignored'),
      '<mar_read_error index="1" path="missing&amp;file" pathTruncated="true" code="ENOENT" detailsTruncated="true"><message>missing &lt;file&gt;</message></mar_read_error>',
      readOutput('src/keep.ts', '1 keep', 2)
    ].join('\n');
    expect(parseReadContextOutput(boundedPathOutput)?.items).toEqual([
      expect.objectContaining({ index: 0, path: 'src/very-long…', pathTruncated: true }),
      expect.objectContaining({ index: 2, path: 'src/keep.ts', pathTruncated: false })
    ]);
    const replaced = replaceReadContextItems(original, [
      {
        index: 0,
        replacement:
          '<mar_context_gc kind="stale_read"><instruction>Re-read this path before relying on it.</instruction></mar_context_gc>'
      }
    ]);
    expect(replaced).toContain('kind="stale_read"');
    expect(replaced).not.toContain('1\talpha');
    expect(replaced).toContain('1\tkeep');
    expect(parseReadContextOutput(`${original}\nnot-a-read-block`)).toBeUndefined();
    expect(
      parseReadContextOutput(
        `${readOutput('src/a.ts', '1\talpha')}\n${readOutput('src/b.ts', '1\tbeta')}`
      )
    ).toBeUndefined();
  });
  it('keeps POSIX backslashes distinct from path separators', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    addSuccessfulPatchScenario(fixture, { path: 'src\\a.ts' });
    const completed = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { toolName?: unknown }).toolName === 'apply_patch'
    );
    const data = (completed?.payload as { data?: { files?: Array<{ path?: string }> } }).data;
    data!.files![0]!.path = 'src/a.ts';
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);

    expect(plan(fixture.values)).toBeUndefined();
  });
  it('rejects successful patch evidence whose totals disagree with file details', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    addSuccessfulPatchScenario(fixture);
    const completed = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { toolName?: unknown }).toolName === 'apply_patch'
    );
    const totals = (
      completed?.payload as {
        data?: { totals?: { files?: number; addedLines?: number; deletedLines?: number } };
      }
    ).data?.totals;
    totals!.addedLines = 2;
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);

    expect(plan(fixture.values)).toBeUndefined();
  });
  it('preserves Windows path semantics when validating a persisted checkpoint', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    addSuccessfulPatchScenario(fixture, { path: 'src\\A.ts' });
    const completed = fixture.values.find(
      (record) =>
        record.type === 'tool.completed' &&
        (record.payload as { toolName?: unknown }).toolName === 'apply_patch'
    );
    const data = (completed?.payload as { data?: { files?: Array<{ path?: string }> } }).data;
    data!.files![0]!.path = 'src/a.ts';
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
    const projection = requestProjection(fixture.values);
    const selected = planContextGc({
      records: fixture.values,
      ...projection,
      system: 'System.',
      tools: [],
      modelId: 'coding',
      contextWindowTokens: 10_000,
      usage: {
        inputTokens: 6_000,
        contextInputTokens: 6_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      },
      workspace: '/workspace',
      platform: 'win32',
      activeProcessIds: new Set()
    });
    expect(selected).toBeDefined();
    const checkpoint = fixture.add('context.gc.completed', {
      ...selected!.draft,
      checkpointId: 'checkpoint-windows',
      generation: 1
    });

    expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
  });
  it('evaluates from 50 percent without yielding at the Compact watermarks', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    addSuccessfulPatchScenario(fixture);
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS - 2; i++)
      successfulRolloutWithoutUsage(fixture.add);
    successfulRollout(fixture.add, {
      inputTokens: 4_999,
      contextInputTokens: 4_999,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    });
    successfulRollout(fixture.add, {
      inputTokens: 4_999,
      contextInputTokens: 4_999,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    });
    expect(
      plan(fixture.values, {
        inputTokens: 4_999,
        contextInputTokens: 4_999,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      })
    ).toBeUndefined();
    expect(
      plan(fixture.values, {
        inputTokens: 5_000,
        contextInputTokens: 5_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      })?.stage
    ).toBe('UNIFIED');
    for (const tokens of [8_500, 9_000, 10_000])
      expect(
        plan(fixture.values, {
          inputTokens: tokens,
          contextInputTokens: tokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        })?.stage
      ).toBe('UNIFIED');
  });
  it('protects a successful patch group until the protection period ends', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    const readCall = modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId: 'read-1',
      name: 'read',
      arguments: { reads: [{ path: 'src/a.ts' }] }
    });
    const readResult = modelContext(fixture.add, {
      role: 'tool',
      callId: 'read-1',
      content: readOutput('src/a.ts', `1\t${'alpha '.repeat(2_000)}`)
    });
    const patchText = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-alpha',
      '+beta',
      '*** End Patch'
    ].join('\n');
    const patchCall = modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId: 'patch-1',
      name: 'apply_patch',
      arguments: patchText,
      inputMode: 'freeform'
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'apply_patch',
      callId: 'patch-1',
      summary: 'applied',
      data: {
        files: [
          {
            path: 'src/a.ts',
            operation: 'modified',
            addedLines: 1,
            deletedLines: 1
          }
        ],
        totals: { files: 1, addedLines: 1, deletedLines: 1 }
      }
    });
    const patchResult = modelContext(fixture.add, {
      role: 'tool',
      callId: 'patch-1',
      content: JSON.stringify({
        files: [
          {
            path: 'src/a.ts',
            operation: 'modified',
            addedLines: 1,
            deletedLines: 1
          }
        ],
        totals: { files: 1, addedLines: 1, deletedLines: 1 }
      })
    });

    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS - 1; i++) successfulRollout(fixture.add);
    expect(plan(fixture.values)).toBeUndefined();
    successfulRollout(fixture.add);
    const selected = plan(fixture.values);
    expect(selected?.stage).toBe('UNIFIED');
    expect(selected?.draft.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'READ_OUTPUT_ITEMS',
          target: expect.objectContaining({ sequence: readResult.sequence })
        }),
        expect.objectContaining({
          kind: 'TOOL_CALL_INPUT',
          toolName: 'apply_patch',
          target: expect.objectContaining({ sequence: patchCall.sequence })
        })
      ])
    );
    expect(selected?.metrics.minimumObservedRollouts).toBe(TEXT_PROTECTION_ROLLOUTS);
    const staleRead = selected?.draft.replacements.find(
      (replacement) => replacement.kind === 'READ_OUTPUT_ITEMS'
    );
    expect(staleRead?.items[0]?.replacement).toContain('originalBytes=');
    expect(staleRead?.items[0]?.replacement).not.toContain('Sha256');
    expect(staleRead?.items[0]?.replacement).not.toContain('supersededByCallId=');
    expect(staleRead?.items[0]?.replacement).not.toContain('evidenceSequence=');
    expect(staleRead?.items[0]?.replacement).toContain('operation="modified"');
    const patchInput = selected?.draft.replacements.find(
      (replacement) =>
        replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === 'apply_patch'
    );
    if (patchInput?.kind !== 'TOOL_CALL_INPUT') throw new Error('Missing patch input replacement.');
    expect(patchInput?.replacementArguments).toContain('modified src/a.ts (+1/-1)');
    expect(patchInput?.replacementArguments).toContain('Totals: 1 files, +1/-1');
    expect(patchInput?.replacementArguments).not.toContain('evidenceSequence=');
    expect(patchInput?.replacementArguments).not.toContain('Sha256');
    expect(selected?.draft.replacements).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ sequence: readCall.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: patchResult.sequence })
        })
      ])
    );
    const checkpoint = fixture.add('context.gc.completed', {
      ...selected!.draft,
      checkpointId: 'current-visible-receipts',
      generation: 1
    });
    expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
  });
  it.each(['tool_call', 'provider'] as const)(
    'restores retired names through generic %s history limits without renaming them',
    (role) => {
      const payload = (name: string, code: string) =>
        role === 'tool_call'
          ? { role, callId: 'call', name, arguments: code, inputMode: 'freeform' }
          : {
              role,
              provider: 'OPENAI_RESPONSES',
              providerModelId: 'coding',
              item: { type: 'custom_tool_call', call_id: 'call', name, input: code }
            };
      const largeSource = '\n'.repeat(600_000);
      expect(HISTORY_INPUT_LIMITS.codeMaxInputBytes).toBe(TOOL_EXECUTION_LIMITS.codeMaxInputBytes);
      expect(HISTORY_INPUT_LIMITS.patchMaxBytes).toBe(TOOL_EXECUTION_LIMITS.patchMaxBytes);
      expect(restoreModelContext(payload('run_code', largeSource))).toBeDefined();
      expect(restoreModelContext(payload('apply_patch', largeSource))).toBeDefined();
      expect(restoreModelContext(payload('code_mode', largeSource))).toBeUndefined();
      const short = restoreModelContext(payload('code_mode', 'fixture'));
      expect(short).toBeDefined();
      expect(role === 'provider' ? short?.item?.name : short?.name).toBe('code_mode');
    }
  );
  it('does not collect retired tool names as Code Mode history', () => {
    const fixture = records();
    fixture.add('execution.header', { modelId: 'coding', contextWindowTokens: 10_000 });
    modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId: 'retired-call',
      name: 'code_mode',
      arguments: 'observe.text("' + 'source-'.repeat(3_000) + '");',
      inputMode: 'freeform'
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'code_mode',
      callId: 'retired-call',
      truncated: false,
      data: { cellId: 'retired-cell', status: 'completed' }
    });
    modelContext(fixture.add, {
      role: 'tool',
      callId: 'retired-call',
      content: 'output-'.repeat(3_000)
    });
    for (let rollout = 0; rollout < TEXT_PROTECTION_ROLLOUTS; rollout++)
      successfulRollout(fixture.add);
    const replacements = plan(fixture.values)?.draft.replacements ?? [];
    expect(replacements.some((replacement) => replacement.kind === 'CODE_MODE_OUTPUT')).toBe(false);
    expect(replacements).toContainEqual(
      expect.objectContaining({ kind: 'TOOL_OUTPUT', toolName: 'code_mode' })
    );
  });
  it('retains the source of a successful nested Thought but reclaims unrelated cell output', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    const callId = 'outer';
    modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId,
      name: 'run_code',
      arguments: `await tools.thought({title:'note',content:'${'keep '.repeat(4000)}'})`,
      inputMode: 'freeform'
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'thought',
      callId: 'nested',
      parentCallId: callId,
      summary: '',
      truncated: false
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code',
      callId,
      data: { cellId: 'cell', status: 'completed' },
      summary: '',
      truncated: true
    });
    modelContext(fixture.add, { role: 'tool', callId, content: 'output '.repeat(4000) });
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
    expect(plan(fixture.values)?.draft.replacements.map((r) => r.kind)).toEqual([
      'CODE_MODE_OUTPUT'
    ]);
  });
  it.each([
    ['freeform', (code: string) => code, 'run_code'],
    ['auto code', (code: string) => ({ code, permission: null }), 'run_code'],
    [
      'activity',
      (code: string) => ({ activity: 'Verify restored connectors', code, permission: null }),
      'run_code'
    ],
    ['json', (code: string) => ({ code }), 'run_code']
  ] as const)(
    'collects successful Code Mode %s input and output after the protection period',
    (_inputMode, argumentsFor, toolName) => {
      const fixture = records();
      fixture.add('execution.header', {
        modelId: 'coding',
        contextWindowTokens: 10_000,
        mode: 'run'
      });
      const code = `observe.text("${'source-'.repeat(3_000)}");`;
      const output = `result-${'output-'.repeat(3_000)}`;
      const call = modelContext(fixture.add, {
        role: 'tool_call',
        content: '',
        callId: 'code-mode-1',
        name: toolName,
        arguments: argumentsFor(code),
        inputMode: _inputMode === 'freeform' ? 'freeform' : 'json'
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName,
        data: { cellId: 'cell-1', status: 'running' },
        callId: 'code-mode-1',
        summary: output.slice(0, 2_000),
        truncated: true
      });
      const result = modelContext(fixture.add, {
        role: 'tool',
        callId: 'code-mode-1',
        content: output
      });

      for (let rollout = 0; rollout < TEXT_PROTECTION_ROLLOUTS; rollout++)
        successfulRollout(fixture.add);
      expect(plan(fixture.values)).toBeUndefined();
      fixture.add('code.cell.completed', {
        cellId: 'cell-1',
        callId: 'code-mode-1',
        status: 'completed'
      });
      for (let rollout = 0; rollout < TEXT_PROTECTION_ROLLOUTS - 1; rollout++)
        successfulRollout(fixture.add);
      expect(plan(fixture.values)).toBeUndefined();
      successfulRollout(fixture.add);
      const selected = plan(fixture.values);
      expect(selected?.stage).toBe('UNIFIED');
      const inputReplacement = selected?.draft.replacements.find(
        (replacement) => replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === toolName
      );
      if (inputReplacement?.kind !== 'TOOL_CALL_INPUT')
        throw new Error('Missing Code Mode input replacement.');
      const outputReplacement = selected?.draft.replacements.find(
        (replacement) => replacement.kind === 'CODE_MODE_OUTPUT'
      );
      expect(inputReplacement).toMatchObject({
        target: expect.objectContaining({ sequence: call.sequence }),
        evidenceSequence: result.sequence
      });
      if (_inputMode === 'auto code')
        expect(inputReplacement.replacementArguments).toHaveProperty('permission', null);
      expect(inputReplacement?.replacementArguments).toEqual(
        contextGcCodeModeInputReplacement({
          code,
          ...(_inputMode === 'activity'
            ? { activity: 'Verify restored connectors', permission: null }
            : {}),
          ...(_inputMode === 'auto code' ? { permission: null } : {}),
          inputMode: _inputMode === 'freeform' ? 'freeform' : 'json'
        })
      );
      expect(outputReplacement).toMatchObject({
        target: expect.objectContaining({ sequence: result.sequence }),
        replacementContent: contextGcCodeModeOutputReplacement(output, true),
        evidenceSequence: result.sequence
      });
      expect(outputReplacement?.replacementContent).not.toContain(output);
      expect(JSON.parse(outputReplacement!.replacementContent)).toHaveProperty(
        'previewComplete',
        false
      );

      const checkpoint = fixture.add('context.gc.completed', {
        ...selected!.draft,
        checkpointId: 'checkpoint-code-mode',
        generation: 1
      } satisfies ContextGcCheckpointPayload);
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      expect(inputReplacement.codePreview).toBe('quickjs-v1');
      const old = structuredClone(checkpoint);
      const legacy = (old.payload as ContextGcCheckpointPayload).replacements.find(
        (r) => r.kind === 'TOOL_CALL_INPUT'
      );
      if (legacy?.kind !== 'TOOL_CALL_INPUT') throw Error('Missing legacy input');
      if (_inputMode === 'activity') {
        const args = legacy.replacementArguments as Record<string, unknown>;
        expect(Object.keys(args)).toEqual(['activity', 'code', 'permission']);
        Reflect.deleteProperty(legacy, 'codePreview');
        expect(
          validateContextGcCheckpoint([...fixture.values.slice(0, -1), old], old)
        ).toBeUndefined();
        Object.assign(legacy, { codePreview: 'quickjs-v1' });
        args.activity = 'Unrelated goal';
        expect(
          validateContextGcCheckpoint([...fixture.values.slice(0, -1), old], old)
        ).toBeUndefined();
        delete args.activity;
        const before = requestProjection(fixture.values.slice(0, -1));
        const budget = { modelId: 'coding', system: 'System.', tools: [] };
        const savings = (draft: ContextGcCheckpointPayload) =>
          contextGcReclaimedTokens(
            budget,
            before.messages,
            applyContextGcReplacementsToMessages(
              before.messages,
              before.messageSources,
              draft.replacements
            ).messages
          );
        expect(selected!.metrics.reclaimedTokens).toBe(
          savings(checkpoint.payload as ContextGcCheckpointPayload)
        );
        expect(selected!.metrics.reclaimedTokens).toBeLessThan(
          savings(old.payload as ContextGcCheckpointPayload)
        );
        expect(
          validateContextGcCheckpoint([...fixture.values.slice(0, -1), old], old)
        ).toBeDefined();
      }
      Reflect.deleteProperty(legacy, 'codePreview');
      expect(validateContextGcCheckpoint([...fixture.values.slice(0, -1), old], old)).toBeDefined();
      const altered = structuredClone(checkpoint);
      const changed = (altered.payload as ContextGcCheckpointPayload).replacements.find(
        (r) => r.kind === 'TOOL_CALL_INPUT'
      )!;
      Object.assign(changed, { replacementArguments: argumentsFor('observe.text("modified");') });
      expect(
        validateContextGcCheckpoint([...fixture.values.slice(0, -1), altered], altered)
      ).toBeUndefined();
      const payload = checkpoint.payload as ContextGcCheckpointPayload;
      expect(
        parseContextGcCheckpoint({
          ...checkpoint,
          payload: {
            ...payload,
            replacements: payload.replacements.map((replacement) =>
              replacement.kind === 'TOOL_CALL_INPUT'
                ? {
                    ...replacement,
                    toolName: 'code_mode',
                    target: { ...replacement.target, toolName: 'code_mode' }
                  }
                : replacement
            )
          }
        })
      ).toBeUndefined();
      const projected = applyContextGcReplacementsToMessages(
        requestProjection(fixture.values).messages,
        requestProjection(fixture.values).messageSources,
        selected!.draft.replacements
      );
      expect(
        projected.messages.find(
          (message) => message.role === 'tool_call' && message.callId === 'code-mode-1'
        )?.arguments
      ).toEqual(inputReplacement?.replacementArguments);
      expect(
        projected.messages.find(
          (message) => message.role === 'tool' && message.callId === 'code-mode-1'
        )?.content
      ).toContain('...[middle omitted]...');
      expect(outputReplacement?.replacementContent).toContain('previewComplete');

      const tampered = structuredClone(checkpoint);
      const tamperedPayload = tampered.payload as ContextGcCheckpointPayload;
      const tamperedOutput = tamperedPayload.replacements.find(
        (replacement) => replacement.kind === 'CODE_MODE_OUTPUT'
      );
      if (!tamperedOutput || tamperedOutput.kind !== 'CODE_MODE_OUTPUT')
        throw new Error('Missing Code Mode output replacement.');
      (tamperedOutput as { replacementContent: string }).replacementContent = '{"tampered":true}';
      expect(validateContextGcCheckpoint(fixture.values, tampered)).toBeUndefined();
      const retiredRecords = structuredClone(fixture.values);
      for (const record of retiredRecords) {
        if (record.type === 'model.context') {
          const message = record.payload as ModelMessage;
          if (message.role === 'tool_call' && message.name === 'run_code')
            message.name = 'code_mode';
        } else if (record.type === 'tool.completed') {
          const event = record.payload as { toolName: string };
          if (event.toolName === 'run_code') event.toolName = 'code_mode';
        }
      }
      const retiredOutputCheckpoint = {
        ...checkpoint,
        payload: {
          ...payload,
          replacements: payload.replacements.filter((value) => value.kind === 'CODE_MODE_OUTPUT')
        }
      };
      expect(parseContextGcCheckpoint(retiredOutputCheckpoint)).toBeDefined();
      expect(validateContextGcCheckpoint(retiredRecords, retiredOutputCheckpoint)).toBeUndefined();
      retiredRecords[retiredRecords.length - 1] = retiredOutputCheckpoint;
      const restored = buildContextProjection(retiredRecords);
      expect(restored.checkpoint?.checkpointId).toBe(payload.checkpointId);
      expect(
        restored.entries.find(
          ({ message }) => message?.role === 'tool' && message.callId === 'code-mode-1'
        )?.message?.content
      ).toContain('...[middle omitted]...');
      expect(outputReplacement?.replacementContent).toContain('previewComplete');
    }
  );
  it.each([
    ['CODE_MODE_OUTPUT', 'observe.text(1)', 'output '.repeat(2_000)],
    ['TOOL_CALL_INPUT', 'source '.repeat(2_000), 'ok']
  ] as const)(
    'does not expand the other side of a legacy cell when reclaiming %s',
    (expected, code, content) => {
      const fixture = records();
      fixture.add('execution.header', { modelId: 'coding', contextWindowTokens: 10_000 });
      const callId = 'asymmetric-cell';
      modelContext(fixture.add, {
        role: 'tool_call',
        name: 'run_code',
        callId,
        content: '',
        arguments: { code }
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId,
        truncated: false,
        data: { cellId: 'cell', status: 'completed' }
      });
      modelContext(fixture.add, { role: 'tool', callId, content });
      for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) successfulRollout(fixture.add);
      const selected = plan(fixture.values)!;
      expect(selected.draft.replacements.map(({ kind }) => kind)).toEqual([expected]);
      const checkpoint = fixture.add('context.gc.completed', {
        ...selected.draft,
        checkpointId: 'asymmetric-cell',
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
    }
  );
  it('protects a complete terminal exec lifecycle until the protection period ends', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    const command = `printf ${'x'.repeat(18_000)}`;
    const call = modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId: 'exec-1',
      name: 'run_command',
      arguments: { action: 'start', command, yieldMs: 10_000 }
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'exec-1',
      summary: 'completed',
      data: {
        status: 'completed',
        exitCode: 0,
        truncated: false,
        stdoutBytes: 18_000,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });
    const result = modelContext(fixture.add, {
      role: 'tool',
      callId: 'exec-1',
      content: JSON.stringify({
        status: 'completed',
        stdout: 'x'.repeat(18_000),
        stderr: '',
        exitCode: 0,
        truncated: false,
        stdoutBytes: 18_000,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      })
    });
    for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS - 1; index++)
      successfulRollout(fixture.add);
    expect(plan(fixture.values)).toBeUndefined();
    successfulRollout(fixture.add);
    const selected = plan(fixture.values);
    expect(selected?.stage).toBe('UNIFIED');
    expect(selected?.draft.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'TOOL_CALL_INPUT',
          toolName: 'run_command',
          target: expect.objectContaining({ sequence: call.sequence })
        }),
        expect.objectContaining({
          kind: 'EXEC_OUTPUT',
          target: expect.objectContaining({ sequence: result.sequence })
        })
      ])
    );
  });
  it.each(['web_search', 'web_fetch'] as const)(
    'collects a large successful %s output after the exec protection period',
    (toolName) => {
      const fixture = records();
      fixture.add('execution.header', {
        modelId: 'coding',
        contextWindowTokens: 10_000,
        mode: 'run'
      });
      const call = modelContext(fixture.add, {
        role: 'tool_call',
        content: '',
        callId: `${toolName}-1`,
        name: toolName,
        arguments:
          toolName === 'web_search'
            ? { query: 'current evidence', maxResults: 8 }
            : { url: 'https://example.test/evidence' }
      });
      fixture.add('tool.completed', {
        type: 'tool.completed',
        toolName,
        callId: `${toolName}-1`,
        summary: 'completed',
        truncated: false,
        data:
          toolName === 'web_search'
            ? { resultCount: 8 }
            : { url: 'https://example.test/evidence', status: 200 }
      });
      const content = `${toolName} evidence\n`.repeat(1_500);
      const result = modelContext(fixture.add, {
        role: 'tool',
        callId: `${toolName}-1`,
        content
      });
      for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS - 1; index++)
        successfulRollout(fixture.add);
      expect(
        plan(fixture.values, {
          inputTokens: 8_000,
          contextInputTokens: 8_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        })
      ).toBeUndefined();
      successfulRollout(fixture.add, {
        inputTokens: 8_000,
        contextInputTokens: 8_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });

      const selected = plan(fixture.values, {
        inputTokens: 8_000,
        contextInputTokens: 8_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });
      expect(selected?.stage).toBe('UNIFIED');
      expect(selected?.draft.replacements).toEqual([
        expect.objectContaining({
          kind: 'WEB_OUTPUT',
          toolName,
          callId: `${toolName}-1`,
          target: expect.objectContaining({ sequence: result.sequence }),
          evidenceSequence: result.sequence
        })
      ]);
      const replacement = selected?.draft.replacements[0];
      expect(replacement?.kind).toBe('WEB_OUTPUT');
      if (replacement?.kind === 'WEB_OUTPUT') {
        const visible = JSON.parse(replacement.replacementContent) as Record<string, unknown>;
        expect(visible).toMatchObject({
          toolName,
          originalBytes: Buffer.byteLength(content),
          truncated: false,
          previewComplete: false
        });
        expect(visible).not.toHaveProperty('sourceHash');
        expect(visible).not.toHaveProperty('evidenceSequence');
      }
      expect(
        selected?.draft.replacements.some((item) => item.target.sequence === call.sequence)
      ).toBe(false);

      const checkpoint = fixture.add('context.gc.completed', {
        ...selected!.draft,
        checkpointId: `checkpoint-${toolName}`,
        generation: 1
      });
      expect(validateContextGcCheckpoint(fixture.values, checkpoint)).toBeDefined();
      const projected = buildContextProjection(fixture.values);
      const projectedResult = projected.entries.find(
        ({ record }) => record.sequence === result.sequence
      )?.message;
      expect(projectedResult?.role).toBe('tool');
      expect(projectedResult!.content).toContain('...[middle omitted]...');
      expect(projectedResult!.content).toContain('tool="' + toolName + '"');
      expect(projectedResult!.content).not.toMatch(/previewComplete|originalBytes/u);
    }
  );
  it('rejects incomplete web tool evidence and preserves small web outputs', () => {
    for (const scenario of ['failed', 'missing-truncated', 'small'] as const) {
      const fixture = records();
      fixture.add('execution.header', {
        modelId: 'coding',
        contextWindowTokens: 10_000,
        mode: 'run'
      });
      modelContext(fixture.add, {
        role: 'tool_call',
        content: '',
        callId: 'web-1',
        name: 'web_fetch',
        arguments: { url: 'https://example.test/evidence' }
      });
      fixture.add(scenario === 'failed' ? 'tool.failed' : 'tool.completed', {
        type: scenario === 'failed' ? 'tool.failed' : 'tool.completed',
        toolName: 'web_fetch',
        callId: 'web-1',
        summary: scenario,
        ...(scenario === 'missing-truncated' ? {} : { truncated: false }),
        data: { url: 'https://example.test/evidence', status: 200 }
      });
      modelContext(fixture.add, {
        role: 'tool',
        callId: 'web-1',
        content: scenario === 'small' ? 'small result' : 'large result '.repeat(3_000)
      });
      for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS; index++)
        successfulRollout(fixture.add, {
          inputTokens: 8_000,
          contextInputTokens: 8_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        });
      expect(
        plan(fixture.values, {
          inputTokens: 8_000,
          contextInputTokens: 8_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        })
      ).toBeUndefined();
    }
  });
  it('combines deterministic and exec candidates when the deterministic candidates already pass', () => {
    const fixture = records();
    fixture.add('execution.header', {
      modelId: 'coding',
      contextWindowTokens: 10_000,
      mode: 'run'
    });
    const patch = addSuccessfulPatchScenario(fixture, { body: `1\t${'alpha '.repeat(2_000)}` });
    const output = 'verification '.repeat(2_000);
    const execCall = modelContext(fixture.add, {
      role: 'tool_call',
      content: '',
      callId: 'exec-after-stage-a',
      name: 'run_command',
      arguments: { action: 'start', command: 'run verification' }
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'exec-after-stage-a',
      summary: 'completed',
      truncated: false,
      data: {
        status: 'completed',
        exitCode: 0,
        truncated: false,
        stdoutBytes: Buffer.byteLength(output),
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });
    const execResult = modelContext(fixture.add, {
      role: 'tool',
      callId: 'exec-after-stage-a',
      content: JSON.stringify({
        status: 'completed',
        exitCode: 0,
        truncated: false,
        stdoutBytes: Buffer.byteLength(output),
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0,
        stdout: output,
        stderr: ''
      })
    });
    modelContext(fixture.add, {
      role: 'tool_call',
      callId: 'web-mixed',
      name: 'web_fetch',
      content: '',
      arguments: { url: 'https://example.test/mixed' }
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'web_fetch',
      callId: 'web-mixed',
      truncated: false
    });
    const webResult = modelContext(fixture.add, {
      role: 'tool',
      callId: 'web-mixed',
      content: 'web evidence '.repeat(3000)
    });
    modelContext(fixture.add, {
      role: 'tool_call',
      callId: 'cell-mixed',
      name: 'run_code',
      content: '',
      arguments: 'small'
    });
    fixture.add('tool.completed', {
      type: 'tool.completed',
      toolName: 'run_code',
      callId: 'cell-mixed',
      data: { cellId: 'cell', status: 'running' },
      truncated: false
    });
    const observations: CodeObservation[] = [
      { type: 'value', id: 'value-mixed', format: 'text', value: 'value evidence '.repeat(3000) }
    ];
    const valueResult = modelContext(fixture.add, {
      role: 'tool',
      callId: 'cell-mixed',
      content: renderObservations(observations),
      observations
    });
    for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS; index++)
      successfulRollout(fixture.add, {
        inputTokens: 8_000,
        contextInputTokens: 8_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      });

    const selected = plan(fixture.values, {
      inputTokens: 8_000,
      contextInputTokens: 8_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    });
    expect(selected?.stage).toBe('UNIFIED');
    expect(selected?.draft.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ sequence: patch.readResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: execCall.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: execResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: webResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({
            sequence: valueResult.sequence,
            observationId: 'value-mixed'
          })
        })
      ])
    );
    const cached = plan(fixture.values, {
      inputTokens: 8000,
      contextInputTokens: 8000,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0
    });

    expect(cached).toBeDefined();
    expect(cached!.metrics.reclaimedTokens).toBe(selected!.metrics.reclaimedTokens);
    expect(cached!.draft.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ sequence: patch.readResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: execResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ sequence: webResult.sequence })
        }),
        expect.objectContaining({
          target: expect.objectContaining({ observationId: 'value-mixed' })
        })
      ])
    );
  });
});
