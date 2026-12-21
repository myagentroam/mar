import { describe, expect, it } from 'vitest';
import {
  serializeComposerTag,
  preparedExecutionSchema,
  type PreparedExecution
} from '@myagentroam/protocol';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';

const connector = {
  packageId: 'imagegen',
  version: '1.2.0',
  configVersion: 1,
  instanceId: 'instance-1',
  bindingRevision: 3,
  config: { provider: 'OPENAI' },
  scenes: ['RUN', 'PLAN', 'HOSTED']
};

describe('prepared connector projection', () => {
  it('accepts a directory baseline only from the prepared chat message or template switch', () => {
    const baseline = { templateId: 'old', sourceVersion: 4 };
    const raw = { __conversationDirectoryBaseline: { ...baseline, sourceVersion: 99 } };
    const prepared = preparedExecutionSchema.parse({
      dispatchHints: { conversationDirectoryBaseline: { ...baseline, future: true } }
    });
    expect(prepared.dispatchHints?.conversationDirectoryBaseline).toEqual(baseline);
    for (const invalid of [
      { ...baseline, sourceVersion: 0 },
      { ...baseline, templateId: '' }
    ])
      expect(
        preparedExecutionSchema.safeParse({
          dispatchHints: { conversationDirectoryBaseline: invalid }
        }).success
      ).toBe(false);
    for (const op of ['conversation.runtime.message', 'conversation.runtime.template.switch']) {
      expect(projectPreparedExecution(op, raw, {}, undefined)).toEqual({});
      expect(projectPreparedExecution(op, raw, prepared, undefined)).toEqual({
        __conversationDirectoryBaseline: baseline
      });
    }
    expect(
      projectPreparedExecution('conversation.runtime.create', raw, prepared, undefined)
    ).toEqual({});
  });

  it('forwards only an authenticated consumed memory revision on hosted messages', () => {
    const operation = 'conversation.runtime.message';
    const raw = { __consumedMemoryVersion: 999 };
    expect(projectPreparedExecution(operation, raw, {}, undefined)).toEqual({});
    const prepared = preparedExecutionSchema.parse({
      dispatchHints: { consumedMemoryVersion: 0, other: 'future' }
    });
    expect(prepared.dispatchHints).toEqual({ consumedMemoryVersion: 0 });
    expect(
      preparedExecutionSchema.safeParse({ dispatchHints: { consumedMemoryVersion: -1 } }).success
    ).toBe(false);
    expect(projectPreparedExecution(operation, raw, prepared, undefined)).toEqual({
      __consumedMemoryVersion: 0
    });
  });
  it('projects only authenticated process resources to hosted messages', () => {
    const body = {
      secretEnvironment: { BAD: 'caller' },
      gitConfiguration: 'caller',
      __hostedProcess: 'caller'
    };
    const prepared = { environment: { DEMO: 'fixture' }, gitConfiguration: { credentials: [] } };
    expect(
      projectPreparedExecution('conversation.runtime.message', body, prepared, undefined)
    ).toEqual({ __hostedProcess: prepared });
    for (const operation of [
      'conversation.runtime.watch',
      'conversation.runtime.create',
      'conversation.runtime.get'
    ])
      expect(projectPreparedExecution(operation, body, prepared, undefined)).toEqual({});
  });

  it('projects only Server-prepared connector resources to eligible operation inputs', () => {
    const prepared = preparedExecutionSchema.parse({ connectors: [connector] });
    expect(
      projectPreparedExecution('session.message', { content: 'hello' }, prepared, undefined)
    ).toEqual({ content: 'hello', marAgentConnectors: [connector] });
    expect(
      projectPreparedExecution(
        'conversation.runtime.message',
        { prompt: 'hello' },
        prepared,
        undefined
      )
    ).toEqual({ prompt: 'hello', __marAgentConnectors: [connector] });
  });

  it('strips caller-supplied resources and never projects connectors to Watch or non-Goal commands', () => {
    const prepared = preparedExecutionSchema.parse({ connectors: [connector] });
    expect(
      projectPreparedExecution(
        'session.message',
        {
          content: 'hello',
          marAgentConnectors: [connector],
          __marAgentConnectors: [connector],
          connectors: [connector]
        },
        undefined,
        undefined
      )
    ).toEqual({ content: 'hello' });
    expect(
      projectPreparedExecution(
        'conversation.runtime.watch',
        { connectors: [connector] },
        prepared,
        undefined
      )
    ).toEqual({});
    expect(
      projectPreparedExecution(
        'session.command.execute',
        {
          connectors: [connector],
          marAgentConnectors: [connector],
          __marAgentConnectors: [connector]
        },
        prepared,
        undefined
      )
    ).toEqual({});
  });

  it('projects connectors to Goal commands only when Server prepared the execution', () => {
    const prepared = preparedExecutionSchema.parse({ connectors: [connector] });
    expect(
      projectPreparedExecution(
        'session.command.execute',
        { commandId: 'goal', connectors: [connector] },
        prepared,
        undefined
      )
    ).toMatchObject({ marAgentConnectors: [connector] });
    expect(
      projectPreparedExecution(
        'session.command.execute',
        { commandId: 'plan', connectors: [connector] },
        prepared,
        undefined
      )
    ).toEqual({ commandId: 'plan' });
  });

  it('passes only explicitly prepared resources to Agent Network execution', () => {
    const prepared = { connectors: [connector] } as PreparedExecution;
    const child = projectPreparedExecution('agent.network', { action: 'start' }, prepared, {
      type: 'execution'
    });
    expect(child.__marctlExecutionResources).toEqual({ marAgentConnectors: [connector] });
    const independentRoot = projectPreparedExecution(
      'agent.network',
      { action: 'start' },
      prepared,
      { type: 'terminal' }
    );
    expect(independentRoot.marAgentConnectors).toEqual([connector]);
  });

  it('does not carry connectors into an Agent Network action without prepared resources', () => {
    const prepared = preparedExecutionSchema.parse({});
    expect(
      projectPreparedExecution('agent.network', { action: 'start' }, prepared, {
        type: 'execution'
      })
    ).toEqual({ action: 'start' });
    expect(
      projectPreparedExecution('agent.network', { action: 'list' }, prepared, { type: 'execution' })
    ).toEqual({ action: 'list' });
  });
});

import { executionEnvironment } from '../../src/mcp/secret-environment.js';
it('admits temporary secrets only from prepared inputs and drops expired leases at dispatch', () => {
  const temporarySecrets = [
    {
      temporaryId: 'be421354-0754-4024-889b-42a3b8044db2',
      name: 'API_TOKEN',
      value: 'fixture',
      expiresAt: 100
    }
  ];
  const body = { __temporarySecrets: temporarySecrets };
  for (const operation of ['session.start', 'session.message', 'conversation.runtime.message']) {
    expect(projectPreparedExecution(operation, body, undefined, undefined)).toEqual({});
    const result = projectPreparedExecution(
      operation,
      {},
      preparedExecutionSchema.parse({ temporarySecrets }),
      undefined
    );
    expect(
      operation === 'conversation.runtime.message'
        ? (result.__hostedProcess as PreparedExecution).temporarySecrets
        : result.__temporarySecrets
    ).toEqual(temporarySecrets);
  }
  const prompt = serializeComposerTag('mar_references', {
    references: [
      { type: 'secret', name: 'API_TOKEN', temporaryId: temporarySecrets[0]!.temporaryId }
    ]
  });
  expect(executionEnvironment({}, temporarySecrets, 'edited', 99)).toEqual({});
  expect(
    executionEnvironment({}, temporarySecrets, prompt.replace('be421354', 'be421355'), 99)
  ).toEqual({});
  expect(executionEnvironment({ BASE: 'ok' }, temporarySecrets, prompt, 99)).toEqual({
    BASE: 'ok',
    API_TOKEN: 'fixture'
  });
  expect(executionEnvironment({ BASE: 'ok' }, temporarySecrets, prompt, 100)).toEqual({
    BASE: 'ok'
  });
});
