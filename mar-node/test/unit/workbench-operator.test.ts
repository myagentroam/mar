import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createEnvelope, type OperatorRequest } from '@myagentroam/protocol';
import { expect, it } from 'vitest';
import { WorkbenchOperatorControl } from '../../src/service/workbench-operator.js';

it('resumes only fresh calls on the same grant, never replays or revives revoked Runs', async () => {
  const target = { nodeId: 'node', workspaceId: 'work', sessionId: 'a' };
  const route = randomUUID();
  const calls: OperatorRequest[] = [];
  const sent = Promise.withResolvers<void>();
  const control = new WorkbenchOperatorControl((frame) => {
    if (frame.type !== 'operator.call') return;
    const data = frame.payload as OperatorRequest;
    calls.push(data);
    sent.resolve();
    if (calls.length > 1)
      control.handle(
        createEnvelope('operator.result', {
          bindingId: data.bindingId,
          requestId: data.requestId,
          result: 'ok'
        })
      );
  });
  function bind(bindingId = route) {
    control.handle(createEnvelope('operator.bind', { bindingId, userId: 1, target }));
    return bindingId;
  }
  bind();
  const lease = await control.local(1, 'work', 'a', randomUUID(), tmpdir());
  expect(lease).toBeDefined();
  const run = (timeout = 3000) =>
    promisify(execFile)('mar-workbench', ['describe'], {
      env: { ...lease!.environment, PATH: lease!.environment.PATH + ':' + process.env['PATH'] },
      timeout
    });
  try {
    const interrupted = expect(run()).rejects.toThrow('OPERATOR_OUTCOME_UNKNOWN');
    await sent.promise;
    try {
      await expect(run(1500)).rejects.toThrow('OPERATOR_BUSY');
    } finally {
      control.disconnect();
      await interrupted;
    }
    bind(randomUUID());
    await expect(run()).rejects.toThrow('OPERATOR_UNAVAILABLE');
    control.disconnect();
    expect(calls).toHaveLength(1);
    const next = bind();
    expect((await run()).stdout.trim()).toBe('"ok"');
    expect(calls[1]?.bindingId).toBe(next);
    expect(next).toBe(route);
    control.handle(createEnvelope('operator.stop', { bindingId: next, reason: 'revoked' }));
    bind();
    await expect(run()).rejects.toThrow('revoked');
    expect(calls).toHaveLength(2);
  } finally {
    await lease?.close();
  }
});
