import { expect, it } from 'vitest';
import { goalModelResult, scheduleModelResult } from '../../src/service/builtin-tool-results.js';
import { mcpResult } from '../../src/mcp/builtin-endpoint.js';
import { NODE_MCP } from '../../src/mcp/naming.js';
import { browserTool } from '../../src/browser/browser-agent-access.js';

it('reviews every built-in MCP output family including fixed receipts and dedicated text renderers', () => {
  expect(
    Object.values(NODE_MCP)
      .flatMap((server) => Object.values(server.tools))
      .sort()
  ).toEqual(
    [
      'get_goal',
      'update_goal',
      'load_guide',
      'list_automations',
      'get_automation',
      'create_automation',
      'update_automation',
      'list_automation_runs',
      'deliver',
      'send_notification',
      'exec',
      'wait'
    ].sort()
  );
});
it('keeps retry bookkeeping out of Goal tools', () => {
  const state = { status: 'active', turns: 5, lastBlockedTurn: 4, consecutiveBlockedTurns: 3 };
  expect(goalModelResult(state)).toEqual({ status: 'active' });
  for (const status of ['completed', 'blocked']) {
    expect(goalModelResult({ ...state, status, elapsedWallMs: 345 })).toEqual({
      status,
      elapsedWallMs: 345,
      instruction: expect.any(String)
    });
  }
});
it('delivers identical approved facts to MCP text and structured callers', () => {
  const goal = { status: 'completed', objective: 'task', elapsedWallMs: 344, internalProbe: 12 };
  const result = mcpResult(goalModelResult(goal));
  expect(result.structuredContent).toEqual(JSON.parse(result.content[0]!.text));
  expect(JSON.parse(result.content[0]!.text)).toEqual({
    status: 'completed',
    objective: 'task',
    elapsedWallMs: 344,
    instruction: expect.stringContaining('elapsedWallMs')
  });
  const summary = { name: 'daily', revision: 1, taskId: 'abc', nextRunAt: null, state: 'PAUSED' };
  const data = { ...summary, internalProbe: 42 };
  expect(scheduleModelResult('list', { items: [data], nextCursor: 'next' })).toEqual({
    items: [summary],
    nextCursor: 'next'
  });
  expect(
    scheduleModelResult('get', {
      ...data,
      triggers: [{ kind: 'WEEKLY', weekdays: [1, 3], time: '15:00', internalProbe: 1 }]
    })
  ).toEqual({ ...summary, triggers: [{ kind: 'WEEKLY', weekdays: [1, 3], time: '15:00' }] });
  for (const action of ['create', 'update'])
    expect(scheduleModelResult(action, data)).toEqual({
      taskId: 'abc',
      revision: 1,
      nextRunAt: null
    });
  const nextBefore = { dueAt: 44, occurrenceId: 'abc' };
  expect(
    scheduleModelResult('runs', {
      items: [{ reason: 'failed', runId: 'r', internalProbe: 1 }],
      nextBefore
    })
  ).toEqual({ items: [{ reason: 'failed', runId: 'r' }], nextBefore });
});
it('keeps connection identity and actionable tab metadata but not arbitrary browser internals', async () => {
  const value = {
    browserId: 'b',
    resourceId: 'r',
    endpointFile: 'path',
    activeTabId: 'a',
    tabs: [{ id: 'a', pageIndex: 0, pageMode: 'desktop', title: 'test', url: 'about:blank' }]
  };
  const tool = browserTool(
    async () => ({ ...value, internalProbe: 1, tabs: [{ ...value.tabs[0], internalProbe: 1 }] }),
    () => {}
  );
  const response = await tool({ action: 'describe' }, new AbortController().signal);
  expect(JSON.parse(response.content)).toEqual(value);
  expect(response.data).toEqual(value);
});

it('does not present a pending automation proposal as an applied change', () => {
  const proposal = { proposalId: 'proposal', baseRevision: 4, status: 'PENDING' };
  expect(scheduleModelResult('update', { ...proposal, internalProbe: true })).toEqual(proposal);
});
