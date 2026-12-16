import { CONTEXT_GC_TEXT_PROTECTION_ROLLOUTS as TEXT_PROTECTION_ROLLOUTS } from '../../src/session/context-gc-protection.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { planContextGc } from '../../src/runtime/context/gc.js';
import { buildContextProjection } from '../../src/runtime/context/projection.js';
import { validateContextGcCheckpoint } from '../../src/session/context-gc-checkpoint.js';
import {
  codeObservationEvidence,
  retainedCodeInputs
} from '../../src/session/context-gc-observations.js';
import {
  renderObservations,
  type CodeObservation,
  type CodeToolCallRecord
} from '../../src/session/code-observation-projection.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

it.each(['structured', 'truncated', 'retained', 'retained without admission'] as const)(
  'commits and restores an exec that finished before its model call was recorded (%s)',
  async (mode) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-gc-early-exec-'));
    let store = await JsonlSessionStore.open(home);
    try {
      const workspace = '/workspace';
      const { id } = await store.createSession({ workspace, title: 'Early exec evidence' });
      const append = (type: string, payload: unknown) =>
        store.append(id, { type, payload, executionId: 'execution', turnId: 'turn' });
      const callId = 'early-exec';
      const command = `echo ${'command '.repeat(2000)}`;
      const stdout = 'stdout '.repeat(3000);
      const usage = { contextInputTokens: 6000 };
      const data = {
        processId: 'process',
        status: 'completed',
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0,
        truncated: false,
        exitCode: 0
      };
      await append('execution.header', { modelId: 'coding', contextWindowTokens: 10000 });
      const started = await append('tool.started', {
        type: 'tool.started',
        toolName: 'run_command',
        callId,
        input: { command }
      });
      const admitted = await append('tool.early_admitted', {
        callId: mode === 'retained without admission' ? 'unrelated' : callId
      });
      await append('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_command',
        callId,
        truncated: mode === 'truncated',
        data
      });
      const call = await append('model.context', {
        role: 'tool_call',
        name: 'run_command',
        callId,
        arguments: { command },
        content: ''
      });
      const result = await append('model.context', {
        role: 'tool',
        name: 'run_command',
        callId,
        content: mode !== 'truncated' ? JSON.stringify({ ...data, stdout }) : `${stdout}…`
      });
      const retained = mode.startsWith('retained');
      if (retained)
        await store.compact(id, {
          summary: 'Retained command',
          modelId: 'coding',
          contextWindowTokens: 10000,
          retainedModelContext: buildContextProjection(await store.read(id)).entries.map(
            (entry) => entry.message
          ),
          retainedGcSources: [call.sequence, result.sequence]
        });
      for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS; index++) {
        await append('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
        await append('usage.updated', { type: 'usage.updated', ...usage });
        await append('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
      }
      const { contextRecords: records } = await store.readExecutionState(id);
      const plan = (history: typeof records) => {
        const { entries } = buildContextProjection(history);
        return planContextGc({
          records: history,
          messages: entries.map(({ message }) => message),
          messageSources: entries.map(({ record }) => record),
          system: '',
          tools: [],
          modelId: 'coding',
          contextWindowTokens: 10000,
          usage,
          workspace,
          platform: 'linux',
          activeProcessIds: new Set()
        });
      };
      const draft = plan(records)?.draft;
      if (mode === 'retained without admission') {
        expect(draft).toBeUndefined();
        return;
      }
      const evidenceSequence = retained
        ? buildContextProjection(records).entries.find((e) => e.message.role === 'tool')!.record
            .sequence
        : result.sequence;
      expect(draft?.replacements).toMatchObject([
        { kind: 'TOOL_CALL_INPUT', callId, evidenceSequence },
        { kind: 'EXEC_OUTPUT', callId, evidenceSequence }
      ]);
      const checkpoint = await store.commitContextGc(id, draft!, records);
      if (!retained)
        for (const incompleteHistory of [
          records.filter((record) => record.sequence !== admitted.sequence),
          records.map((record) =>
            record.sequence === started.sequence ? { ...record, executionId: 'other' } : record
          ),
          records.map((record) =>
            record.sequence === admitted.sequence ? { ...record, turnId: 'other' } : record
          ),
          records.filter((record) => record.sequence !== result.sequence)
        ]) {
          expect(plan(incompleteHistory)).toBeUndefined();
          expect(validateContextGcCheckpoint(incompleteHistory, checkpoint)).toBeUndefined();
        }
      await store.close();
      store = await JsonlSessionStore.open(home);
      const restored = buildContextProjection((await store.readExecutionState(id)).contextRecords);
      expect(restored.checkpoint?.replacements).toEqual(draft!.replacements);
      const context = JSON.stringify(restored.entries.map(({ message }) => message));
      expect(context).not.toContain(command);
      expect(context).not.toContain(stdout);
    } finally {
      await store.close();
      await rm(home, { recursive: true, force: true });
    }
  }
);

it.each(['unrelated observation first', 'target observation first', 'only call ledger'] as const)(
  'commits a Direct exec paired with the exact nested wait: %s',
  async (mode) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-gc-exec-evidence-'));
    let store = await JsonlSessionStore.open(home);
    try {
      const workspace = '/workspace';
      const { id } = await store.createSession({ workspace, title: 'Exec evidence' });
      const append = (type: string, payload: unknown) =>
        store.append(id, { type, payload, executionId: 'execution', turnId: 'turn' });
      const usage = { inputTokens: 6000, contextInputTokens: 6000 };
      const command = `echo ${'command '.repeat(1000)}`;
      const output = (processId: string, status: 'running' | 'completed', stdout = '') => ({
        processId,
        status,
        stdout,
        stderr: '',
        exitCode: status === 'completed' ? 0 : null,
        truncated: false
      });
      await append('execution.header', { modelId: 'coding', contextWindowTokens: 10000 });
      await append('model.context', {
        role: 'tool_call',
        name: 'run_command',
        callId: 'start',
        arguments: { command },
        content: ''
      });
      const running = output('target', 'running', 'stdout '.repeat(1000));
      await append('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'start',
        truncated: false,
        data: running
      });
      await append('model.context', {
        role: 'tool',
        name: 'run_command',
        callId: 'start',
        content: JSON.stringify(running)
      });
      await append('model.context', {
        role: 'tool_call',
        name: 'run_code',
        callId: 'cell',
        arguments: { code: 'wait for both processes' },
        content: ''
      });
      const calls: CodeToolCallRecord[] = [];
      const observations: CodeObservation[] = [];
      for (const processId of ['unrelated', 'target']) {
        const callId = `${processId}-wait`;
        const toolName = 'run_command_wait';
        const input = { processId };
        const data = output(processId, 'completed');
        const result = { content: JSON.stringify(data) };
        await append('tool.started', {
          type: 'tool.started',
          toolName,
          callId,
          parentCallId: 'cell',
          input
        });
        await append('tool.completed', {
          type: 'tool.completed',
          toolName,
          callId,
          parentCallId: 'cell',
          truncated: false,
          data
        });
        calls.push({ callId, toolName, input, status: 'completed', result });
        if (mode !== 'only call ledger')
          observations.push({
            type: 'tool_result',
            id: `${callId}-observation`,
            source: { callId, toolName, input },
            outcome: 'completed',
            result
          });
      }
      if (mode === 'target observation first') observations.reverse();
      await append('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'cell',
        data: { cellId: 'cell', status: 'completed' }
      });
      await append('model.context', {
        role: 'tool',
        name: 'run_code',
        callId: 'cell',
        content: renderObservations(observations, ''),
        calls,
        observations
      });
      for (let index = 0; index < TEXT_PROTECTION_ROLLOUTS; index++) {
        await append('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
        await append('usage.updated', { type: 'usage.updated', ...usage });
        await append('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
      }
      const { contextRecords: records } = await store.readExecutionState(id);
      const { entries } = buildContextProjection(records);
      const plan = planContextGc({
        records,
        messages: entries.map(({ message }) => message),
        messageSources: entries.map(({ record }) => record),
        system: '',
        tools: [],
        modelId: 'coding',
        contextWindowTokens: 10000,
        usage,
        workspace,
        platform: 'linux',
        activeProcessIds: new Set()
      });
      expect(plan).toBeDefined();
      const draft = plan!.draft;
      expect(draft.replacements.filter(({ callId }) => callId === 'start')).toMatchObject([
        { kind: 'TOOL_CALL_INPUT', terminalCallId: 'target-wait' },
        { kind: 'EXEC_OUTPUT', terminalCallId: 'target-wait' }
      ]);
      for (const kind of ['TOOL_CALL_INPUT', 'EXEC_OUTPUT']) {
        const wrongEvidence = draft.replacements.map((replacement) =>
          replacement.kind === kind && replacement.callId === 'start'
            ? { ...replacement, terminalCallId: 'unrelated-wait' }
            : replacement
        );
        await expect(
          store.commitContextGc(id, { ...draft, replacements: wrongEvidence }, records)
        ).rejects.toThrow('Context GC checkpoint validation failed.');
      }
      await store.commitContextGc(id, draft, records);
      await store.close();
      store = await JsonlSessionStore.open(home);
      const restored = buildContextProjection((await store.readExecutionState(id)).contextRecords);
      expect(restored.checkpoint?.replacements.filter(({ callId }) => callId === 'start')).toEqual(
        draft.replacements.filter(({ callId }) => callId === 'start')
      );
      expect(JSON.stringify(restored.entries.map(({ message }) => message))).not.toContain(command);
    } finally {
      await store.close();
      await rm(home, { recursive: true, force: true });
    }
  }
);

it('keeps reused call IDs and their Responses aliases separate across executions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-gc-reused-exec-id-'));
  const store = await JsonlSessionStore.open(home);
  try {
    const workspace = '/workspace';
    const { id } = await store.createSession({ workspace, title: 'Reused call ID' });
    const append = (executionId: string, type: string, payload: unknown) =>
      store.append(id, { type, payload, executionId, turnId: executionId });
    const callId = 'reused';
    const usage = { contextInputTokens: 6000 };
    const addExec = async (executionId: string) => {
      const write = (type: string, payload: unknown) => append(executionId, type, payload);
      await write('execution.header', { modelId: 'coding', contextWindowTokens: 10000 });
      const args = { command: `echo ${`${executionId} `.repeat(2000)}` };
      const alias = await write('model.context', {
        role: 'provider',
        provider: 'OPENAI_RESPONSES',
        item: {
          type: 'function_call',
          id: `${executionId}-item`,
          name: 'run_command',
          call_id: callId,
          arguments: JSON.stringify(args)
        }
      });
      await write('model.context', {
        role: 'tool_call',
        name: 'run_command',
        callId,
        arguments: args,
        content: ''
      });
      const data = {
        processId: executionId,
        status: 'completed',
        stdout: `${executionId} `.repeat(1500)
      };
      const completed = await write('tool.completed', {
        type: 'tool.completed',
        callId,
        toolName: 'run_command',
        truncated: false,
        data
      });
      const result = await write('model.context', {
        role: 'tool',
        name: 'run_command',
        callId,
        content: JSON.stringify(data)
      });
      return { alias, completed, result };
    };
    const first = await addExec('first');
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
      await append('first', 'model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
      await append('first', 'usage.updated', { type: 'usage.updated', ...usage });
      await append('first', 'model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
    }
    const second = await addExec('second');
    const { contextRecords: records } = await store.readExecutionState(id);
    const { entries } = buildContextProjection(records);
    const draft = planContextGc({
      records,
      messages: entries.map(({ message }) => message),
      messageSources: entries.map(({ record }) => record),
      system: '',
      tools: [],
      modelId: 'coding',
      modelProtocol: 'OPENAI_RESPONSES',
      contextWindowTokens: 10000,
      usage,
      workspace,
      platform: 'linux',
      activeProcessIds: new Set()
    })?.draft;
    expect(draft?.replacements).toMatchObject([
      {
        kind: 'TOOL_CALL_INPUT',
        evidenceSequence: first.result.sequence,
        providerAliasTargets: [{ sequence: first.alias.sequence }]
      },
      { kind: 'EXEC_OUTPUT', evidenceSequence: first.result.sequence }
    ]);
    const checkpoint = await store.commitContextGc(id, draft!, records);
    const forged = draft!.replacements.map((replacement) =>
      replacement.kind === 'TOOL_CALL_INPUT'
        ? {
            ...replacement,
            providerAliasTargets: replacement.providerAliasTargets.map((alias) => ({
              ...alias,
              sequence: second.alias.sequence,
              recordId: second.alias.recordId
            }))
          }
        : replacement
    );
    expect(
      validateContextGcCheckpoint(records, {
        ...checkpoint,
        payload: { ...(checkpoint.payload as object), replacements: forged }
      })
    ).toBeUndefined();
    expect(
      validateContextGcCheckpoint(
        records.map((record) =>
          record.sequence === first.completed.sequence
            ? { ...record, executionId: 'second' }
            : record
        ),
        checkpoint
      )
    ).toBeUndefined();
    const projection = buildContextProjection((await store.readExecutionState(id)).contextRecords);
    const visible = projection.entries.map(({ record }) => record.sequence);
    expect(visible).not.toContain(first.alias.sequence);
    expect(visible).toContain(second.alias.sequence);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('reclaims a process after a later execution waits with the same call ID', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-gc-cross-execution-wait-'));
  const store = await JsonlSessionStore.open(home);
  try {
    const workspace = '/workspace';
    const { id } = await store.createSession({ workspace, title: 'Cross-execution wait' });
    const append = (executionId: string, type: string, payload: unknown) =>
      store.append(id, { type, payload, executionId, turnId: executionId });
    const callId = 'reused';
    const processId = 'process';
    const usage = { contextInputTokens: 6000 };
    const recordExec = async (
      executionId: string,
      name: 'run_command' | 'run_command_wait',
      args: object,
      status: 'running' | 'completed'
    ) => {
      const write = (type: string, payload: unknown) => append(executionId, type, payload);
      await write('execution.header', { modelId: 'coding', contextWindowTokens: 10000 });
      const call = await write('model.context', {
        role: 'tool_call',
        name,
        callId,
        arguments: args,
        content: ''
      });
      const data = { processId, status, stdout: 'output '.repeat(3000) };
      await write('tool.completed', {
        type: 'tool.completed',
        callId,
        toolName: name,
        truncated: false,
        data
      });
      const result = await write('model.context', {
        role: 'tool',
        name,
        callId,
        content: JSON.stringify(data)
      });
      return { call, result };
    };
    const start = await recordExec(
      'start',
      'run_command',
      { command: `echo ${'arg '.repeat(1000)}` },
      'running'
    );
    const wait = await recordExec('wait', 'run_command_wait', { processId }, 'completed');
    for (let i = 0; i < TEXT_PROTECTION_ROLLOUTS; i++) {
      await append('wait', 'model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
      await append('wait', 'usage.updated', { type: 'usage.updated', ...usage });
      await append('wait', 'model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
    }
    const { contextRecords: records } = await store.readExecutionState(id);
    const { entries } = buildContextProjection(records);
    const draft = planContextGc({
      records,
      messages: entries.map(({ message }) => message),
      messageSources: entries.map(({ record }) => record),
      system: '',
      tools: [],
      modelId: 'coding',
      contextWindowTokens: 10000,
      usage,
      workspace,
      platform: 'linux',
      activeProcessIds: new Set()
    })?.draft;
    expect(draft?.replacements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'TOOL_CALL_INPUT',
          target: expect.objectContaining({ sequence: start.call.sequence }),
          evidenceSequence: wait.result.sequence
        }),
        expect.objectContaining({
          kind: 'EXEC_OUTPUT',
          target: expect.objectContaining({ sequence: start.result.sequence }),
          evidenceSequence: wait.result.sequence
        }),
        expect.objectContaining({
          kind: 'EXEC_OUTPUT',
          target: expect.objectContaining({ sequence: wait.result.sequence }),
          evidenceSequence: wait.result.sequence
        })
      ])
    );
    await store.commitContextGc(id, draft!, records);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('retains only inputs from the Code Mode cell owning a reused parent call ID', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-gc-reused-cell-id-'));
  const store = await JsonlSessionStore.open(home);
  try {
    const { id } = await store.createSession({
      workspace: '/workspace',
      title: 'Repeated parent call ID'
    });
    const append = (executionId: string, type: string, payload: unknown) =>
      store.append(id, { type, payload, executionId, turnId: executionId });
    const parent = 'reused';
    for (const owner of ['first', 'second']) {
      await append(owner, 'model.context', {
        role: 'tool_call',
        name: 'run_code',
        callId: parent,
        content: '',
        arguments: { code: 'fixture' }
      });
      await append(owner, 'tool.started', {
        toolName: 'read',
        callId: `${owner}-read`,
        parentCallId: parent,
        input: { path: `${owner}-fallback` }
      });
      await append(owner, 'tool.completed', {
        toolName: 'run_code',
        callId: parent,
        data: { cellId: `${owner}-cell`, status: 'running' }
      });
      await append(owner, 'model.context', {
        role: 'tool',
        name: 'run_code',
        callId: parent,
        content: ''
      });
    }
    await append('first', 'tool.completed', {
      toolName: 'read',
      callId: 'first-read',
      parentCallId: parent
    });
    const poll = await append('poll', 'tool.completed', {
      toolName: 'run_code_wait',
      callId: parent,
      data: { cellId: 'first-cell', status: 'completed' }
    });
    const result = await append('poll', 'model.context', {
      role: 'tool',
      name: 'run_code_wait',
      callId: parent,
      content: '',
      calls: [
        {
          callId: 'first-read',
          toolName: 'read',
          status: 'completed',
          input: { path: 'first-actual' }
        }
      ]
    });
    const { contextRecords } = await store.readExecutionState(id);
    expect(retainedCodeInputs(contextRecords, { callId: parent, executionId: 'first' })).toEqual([
      { callId: 'first-read', toolName: 'read', input: { path: 'first-actual' } }
    ]);
    expect(retainedCodeInputs(contextRecords, { callId: parent, executionId: 'second' })).toEqual([
      { callId: 'second-read', toolName: 'read', input: { path: 'second-fallback' } }
    ]);
    const observation = {
      type: 'tool_result',
      id: 'observation',
      source: { callId: 'first-read', toolName: 'read', input: { path: 'first-actual' } },
      outcome: 'completed',
      result: { content: 'first result' }
    } as const;
    expect(codeObservationEvidence(contextRecords, result, observation)?.call.executionId).toBe(
      'first'
    );
    const wrongCell = contextRecords.map((record) =>
      record.sequence === poll.sequence
        ? { ...record, payload: { ...(poll.payload as object), data: { cellId: 'second-cell' } } }
        : record
    );
    expect(codeObservationEvidence(wrongCell, result, observation)).toBeUndefined();
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});
